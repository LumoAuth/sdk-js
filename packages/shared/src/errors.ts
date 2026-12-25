// ─── Custom Error Types ───────────────────────────────────────────────
//
// The shared LumoAuth error taxonomy — mirrored 1:1 (names and codes) by the
// Python SDK:
//
//   LumoAuthError
//   ├── LumoAuthApiError                      (any 4xx/5xx response)
//   │   ├── LumoAuthAuthenticationError      (401, AUTHENTICATION_ERROR)
//   │   ├── LumoAuthPermissionDeniedError    (403, PERMISSION_DENIED, requiredScopes)
//   │   ├── LumoAuthNotFoundError            (404, NOT_FOUND)
//   │   └── LumoAuthRateLimitError           (429, RATE_LIMITED)
//   │       └── LumoAuthBudgetExceededError  (429, BUDGET_EXCEEDED: body code `budget_exceeded`)
//   ├── LumoAuthValidationError               (VALIDATION_ERROR)
//   ├── LumoAuthConfigError                   (CONFIG_ERROR)
//   ├── LumoAuthNetworkError                  (NETWORK_ERROR)
//   ├── LumoAuthApprovalDeniedError           (APPROVAL_DENIED)
//   ├── LumoAuthApprovalTimeoutError          (APPROVAL_TIMEOUT)
//   └── LumoAuthApprovalNotDeliveredError     (APPROVAL_NOT_DELIVERED, reason)

/**
 * Base error for all LumoAuth SDK errors.
 */
export class LumoAuthError extends Error {
    constructor(
        message: string,
        public readonly code: string,
        public readonly statusCode?: number,
        public readonly cause?: unknown
    ) {
        super(message);
        this.name = 'LumoAuthError';
    }
}

/**
 * Thrown when the server returns a 4xx or 5xx response.
 */
export class LumoAuthApiError extends LumoAuthError {
    /**
     * Seconds to wait before the next request, from the `Retry-After` header
     * of a 429 or 5xx answer. `undefined` when LumoAuth sent none.
     */
    public readonly retryAfter?: number;

    constructor(
        message: string,
        code: string,
        statusCode: number,
        public readonly body?: unknown,
        retryAfter?: number
    ) {
        super(message, code, statusCode);
        this.name = 'LumoAuthApiError';
        if (retryAfter !== undefined) this.retryAfter = retryAfter;
    }
}

/**
 * Thrown when the access token is missing, invalid, or expired (HTTP 401).
 */
export class LumoAuthAuthenticationError extends LumoAuthApiError {
    /**
     * `statusCode` is 401 unless the answer had another status: the body
     * code `invalid_client` raises this class on any status (the contract's
     * `body_code_map`).
     */
    constructor(
        message = 'Authentication failed — check your access token.',
        body?: unknown,
        statusCode = 401,
    ) {
        super(message, 'AUTHENTICATION_ERROR', statusCode, body);
        this.name = 'LumoAuthAuthenticationError';
    }
}

/**
 * @deprecated Use {@link LumoAuthAuthenticationError}. This alias will be
 * removed before 2.0.
 */
export const LumoAuthAuthError = LumoAuthAuthenticationError;
/** @deprecated Use {@link LumoAuthAuthenticationError}. */
export type LumoAuthAuthError = LumoAuthAuthenticationError;

/**
 * Thrown when the caller is authenticated but not allowed (HTTP 403).
 *
 * When a route needs a user-delegated OAuth scope the credential lacks (for
 * example `authz:read` on `permissions.list()`), the server answers
 * `{"error":"forbidden","message":"Insufficient scope: …","status":403,
 * "details":{"required_scopes":["authz:read"],"granted_scopes":[…]}}`.
 * {@link requiredScopes} lists the scopes it named; it is empty for a plain
 * permission denial.
 */
export class LumoAuthPermissionDeniedError extends LumoAuthApiError {
    /** Scopes named in `details.required_scopes` of a 403 scope refusal; `[]` otherwise. */
    public readonly requiredScopes: string[];

    /**
     * `statusCode` is 403 unless the answer had another status: the body
     * codes `unauthorized_client` and `access_denied` raise this class on any
     * status (the contract's `body_code_map`; OAuth endpoints answer them
     * with 400).
     */
    constructor(message = 'Permission denied.', body?: unknown, statusCode = 403) {
        super(message, 'PERMISSION_DENIED', statusCode, body);
        this.name = 'LumoAuthPermissionDeniedError';
        this.requiredScopes = extractRequiredScopes(body);
    }
}

function extractRequiredScopes(body: unknown): string[] {
    if (typeof body !== 'object' || body === null) return [];
    const details = (body as Record<string, unknown>).details;
    if (typeof details !== 'object' || details === null) return [];
    const raw = (details as Record<string, unknown>).required_scopes;
    if (!Array.isArray(raw)) return [];
    return raw.filter((s): s is string => typeof s === 'string' && s !== '');
}

/**
 * Thrown when the requested resource does not exist (HTTP 404).
 */
export class LumoAuthNotFoundError extends LumoAuthApiError {
    constructor(message = 'Resource not found.', body?: unknown) {
        super(message, 'NOT_FOUND', 404, body);
        this.name = 'LumoAuthNotFoundError';
    }
}

/**
 * Thrown when the server rate-limits the caller (HTTP 429).
 */
export class LumoAuthRateLimitError extends LumoAuthApiError {
    /** Seconds to wait before retrying, from the `Retry-After` header (if sent). */
    public readonly retryAfter?: number;

    /** `code` is for subclasses (`LumoAuthBudgetExceededError`). */
    constructor(message = 'Rate limited.', retryAfter?: number, body?: unknown, code = 'RATE_LIMITED') {
        super(message, code, 429, body);
        this.name = 'LumoAuthRateLimitError';
        this.retryAfter = retryAfter;
    }
}

/**
 * Thrown when Zod validation of a response fails.
 */
export class LumoAuthValidationError extends LumoAuthError {
    constructor(
        message: string,
        public readonly issues: unknown[]
    ) {
        super(message, 'VALIDATION_ERROR');
        this.name = 'LumoAuthValidationError';
    }
}

/**
 * Thrown when a required config option is missing.
 */
export class LumoAuthConfigError extends LumoAuthError {
    constructor(message: string) {
        super(message, 'CONFIG_ERROR');
        this.name = 'LumoAuthConfigError';
    }
}

/**
 * Thrown when a network request fails (timeout, DNS, etc.).
 */
export class LumoAuthNetworkError extends LumoAuthError {
    constructor(message: string, cause?: unknown) {
        super(message, 'NETWORK_ERROR', undefined, cause);
        this.name = 'LumoAuthNetworkError';
    }
}

/**
 * Thrown when a human explicitly denied an agent's approval request.
 * Carries the final approval payload for audit.
 */
export class LumoAuthApprovalDeniedError extends LumoAuthError {
    constructor(
        message = 'Approval was denied.',
        public readonly approval?: unknown
    ) {
        super(message, 'APPROVAL_DENIED');
        this.name = 'LumoAuthApprovalDeniedError';
    }
}

/**
 * Thrown when an approval request expired or was still pending when the
 * caller's deadline passed.
 */
export class LumoAuthApprovalTimeoutError extends LumoAuthError {
    constructor(
        message = 'Approval timed out before the user responded.',
        public readonly approval?: unknown
    ) {
        super(message, 'APPROVAL_TIMEOUT');
        this.name = 'LumoAuthApprovalTimeoutError';
    }
}

/** Why an approval request reached no device. */
export type ApprovalNotDeliveredReason = 'email_fallback_sent' | 'no_enrolled_device';

/**
 * Thrown when an approval request could not reach the user's phone, so
 * nobody can approve it in this call. It never means "approved".
 *
 * - `reason: 'email_fallback_sent'`: the server answered 202. The user has
 *   no enrolled push device, so the server emailed them a notice instead
 *   (the email holds no approval link). The server gives the same answer
 *   for an unknown user. There is no approval token to poll.
 * - `reason: 'no_enrolled_device'`: the server answered 428. The user has
 *   no enrolled push device, and the notice email could not be sent.
 */
export class LumoAuthApprovalNotDeliveredError extends LumoAuthError {
    constructor(
        message = 'The approval request did not reach a device.',
        public readonly reason: ApprovalNotDeliveredReason = 'no_enrolled_device',
        public readonly taskId: string | null = null,
        public readonly body?: unknown
    ) {
        super(message, 'APPROVAL_NOT_DELIVERED');
        this.name = 'LumoAuthApprovalNotDeliveredError';
    }
}

/**
 * Thrown when an agent's budget policy blocks the requested action: the
 * server answers 429 with the body code `budget_exceeded`. `retryAfter` is
 * the number of seconds until the spent window ends (the `Retry-After`
 * header).
 *
 * It extends {@link LumoAuthRateLimitError}, so code that catches the
 * rate-limit error keeps working.
 */
export class LumoAuthBudgetExceededError extends LumoAuthRateLimitError {
    constructor(
        message = 'Agent budget exceeded.',
        public readonly budget?: unknown,
        retryAfter?: number,
        body?: unknown
    ) {
        super(message, retryAfter, body, 'BUDGET_EXCEEDED');
        this.name = 'LumoAuthBudgetExceededError';
    }
}

/**
 * Thrown when a limit rule of the organization refused the use: the server
 * answers 429 with the body code `limit_exceeded`. The message is the
 * server's text, which names the rule and what is used.
 *
 * `limit` is the limit object of the answer, unchanged. `retryAfter` is the
 * number of seconds until the window of the rule ends; it is absent for a
 * rule that counts per task. The SDK never repeats the request by itself.
 *
 * It extends {@link LumoAuthRateLimitError}, so code that catches the
 * rate-limit error keeps working.
 */
export class LumoAuthLimitExceededError extends LumoAuthRateLimitError {
    constructor(
        message = 'A limit rule refused this use.',
        public readonly limit?: Record<string, unknown>,
        retryAfter?: number,
        body?: unknown,
        code = 'LIMIT_EXCEEDED',
    ) {
        super(message, retryAfter, body, code);
        this.name = 'LumoAuthLimitExceededError';
    }
}

/**
 * Thrown when too many approval requests already wait for a person: the
 * server answers 429 with the body code `too_many_pending_approvals`. The
 * message is the server's text.
 *
 * `scope` says what was counted (`agent`, for example), `maxPending` is the
 * most that may wait and `pending` is how many wait now. Ask again after a
 * person answered a waiting request. The SDK never repeats the request by
 * itself.
 *
 * It extends {@link LumoAuthRateLimitError}, so code that catches the
 * rate-limit error keeps working.
 */
export class LumoAuthTooManyPendingApprovalsError extends LumoAuthRateLimitError {
    constructor(
        message = 'Too many approval requests already wait for a person.',
        public readonly scope?: string,
        public readonly maxPending?: number,
        public readonly pending?: number,
        retryAfter?: number,
        body?: unknown,
        code = 'TOO_MANY_PENDING_APPROVALS',
    ) {
        super(message, retryAfter, body, code);
        this.name = 'LumoAuthTooManyPendingApprovalsError';
    }
}

/**
 * The body code of an error answer: `code`, else `error` (the contract's
 * `api_error_body_fields.code`). `undefined` when the body has neither.
 */
export function errorBodyCode(body: unknown): string | undefined {
    if (typeof body !== 'object' || body === null) return undefined;
    const b = body as Record<string, unknown>;
    if (typeof b.code === 'string' && b.code !== '') return b.code;
    if (typeof b.error === 'string' && b.error !== '') return b.error;
    return undefined;
}

/**
 * `Retry-After` in whole seconds (RFC 9110 §10.2.3): the header holds either
 * a number of seconds or an HTTP date, which becomes the seconds from now
 * (0 for a date in the past). `undefined` when the header is missing or
 * holds neither. The SDK never waits or retries by itself.
 */
export function retryAfterSeconds(headers: { get(name: string): string | null } | undefined): number | undefined {
    const raw = headers?.get?.('Retry-After')?.trim();
    if (!raw) return undefined;
    if (/^\d+$/.test(raw)) return Number(raw);
    // IMF-fixdate, RFC 850 and asctime all start with the day name.
    if (/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*,? /i.test(raw)) {
        // asctime carries no zone; HTTP dates are always GMT.
        const at = Date.parse(/(gmt|utc)$/i.test(raw) ? raw : `${raw} GMT`);
        if (!Number.isNaN(at)) return Math.max(0, Math.ceil((at - Date.now()) / 1000));
    }
    return undefined;
}

/**
 * The error that the contract's `body_code_map` names for an error answer,
 * or `undefined` when the status mapping applies. The body code decides the
 * class whatever the status, because OAuth endpoints answer
 * `invalid_client` with 401 and `unauthorized_client` / `access_denied` with
 * 400 (RFC 6749 §5.2), and the class must not change with the status:
 *
 * - `budget_exceeded` → {@link LumoAuthBudgetExceededError} (an agent's spent budget);
 * - `limit_exceeded` → {@link LumoAuthLimitExceededError} (a limit of the agent, in `limit`);
 * - `too_many_pending_approvals` → {@link LumoAuthTooManyPendingApprovalsError};
 * - `invalid_client` → {@link LumoAuthAuthenticationError} (the client authentication failed);
 * - `unauthorized_client`, `access_denied` → {@link LumoAuthPermissionDeniedError}.
 *
 * The error keeps the real status in `statusCode` and the answer in `body`.
 * Every SDK path that reads an error answer asks this first. The device and
 * CIBA polling loops handle `access_denied` themselves
 * (`LumoAuthApprovalDeniedError`).
 */
export function errorFromBodyCode(
    status: number,
    body: unknown,
    message: string,
    retryAfter?: number,
): LumoAuthError | undefined {
    const answer = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    // The two limit errors carry the server's own sentence, and the body's
    // retry_after wins over the header (the two agree when both are sent).
    const described = (): string =>
        typeof answer.error_description === 'string' && answer.error_description !== '' ? answer.error_description : message;
    const seconds = (): number | undefined =>
        typeof answer.retry_after === 'number' && Number.isFinite(answer.retry_after) && answer.retry_after >= 0
            ? answer.retry_after
            : retryAfter;
    const whole = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
    switch (errorBodyCode(body)) {
        case 'limit_exceeded':
            return new LumoAuthLimitExceededError(
                described(),
                typeof answer.limit === 'object' && answer.limit !== null && !Array.isArray(answer.limit)
                    ? (answer.limit as Record<string, unknown>)
                    : undefined,
                seconds(),
                body,
            );
        case 'too_many_pending_approvals':
            return new LumoAuthTooManyPendingApprovalsError(
                described(),
                typeof answer.scope === 'string' ? answer.scope : undefined,
                whole(answer.max_pending),
                whole(answer.pending),
                seconds(),
                body,
            );
        case 'budget_exceeded':
            return new LumoAuthBudgetExceededError(message, undefined, retryAfter, body);
        case 'invalid_client':
            return new LumoAuthAuthenticationError(message, body, status);
        case 'unauthorized_client':
        case 'access_denied':
            return new LumoAuthPermissionDeniedError(message, body, status);
        default:
            return undefined;
    }
}
