// ─── What the caller gets when LumoAuth gave no decision ──────────────
//
// The rules are in sdk-contract/vectors/upstream-failure.json. An outage or
// a refused API key at LumoAuth is not the caller's 401 or 403: the caller
// gets 503 (try again) or 502 (the application is at fault). The request
// never passes, and the answer never holds LumoAuth's message or status.

/** Whose credential the failed request to LumoAuth carried. */
export type LumoAuthCredentialOwner = 'application' | 'caller';

export interface LumoAuthFailureOptions {
    /**
     * `'application'` (default): the request to LumoAuth carried an API key,
     * a client secret or an agent credential. A 401 or 403 from LumoAuth is
     * then the application's fault, and the caller gets 502.
     *
     * `'caller'`: the request carried the caller's own access token. A 401
     * then means that this token is not usable (the caller gets 401), and a
     * 403 is a denial (403).
     */
    credential?: LumoAuthCredentialOwner;
}

/** The answer to the caller for one failure of a request to LumoAuth. */
export interface LumoAuthFailureAnswer {
    /** The status for the caller. Never the status that LumoAuth sent, except for the caller's own token. */
    status: 401 | 403 | 502 | 503;
    /** The body for the caller: one error code, and nothing from LumoAuth's answer. */
    body: { error: 'unauthenticated' | 'forbidden' | 'server_error' | 'temporarily_unavailable' };
    /** `Cache-Control: no-store`, and `Retry-After` when LumoAuth sent a whole number of seconds. */
    headers: Record<string, string>;
    /**
     * One line for the application's log: the class of the error, its code,
     * LumoAuth's status and message. Control characters are removed, and
     * what looks like a credential is replaced by `[redacted]`.
     */
    reason: string;
}

const CONFIG_CODE = 'CONFIG_ERROR';

interface ErrorLike {
    name: string;
    message: string;
    code?: unknown;
    statusCode?: unknown;
    retryAfter?: unknown;
}

/**
 * Is this an error of a LumoAuth SDK? The check reads the name of the
 * class, so it also holds for an error of a second copy of the SDK in the
 * same process (an ESM and a CommonJS build, or two versions).
 */
function sdkError(error: unknown): ErrorLike | null {
    if (typeof error !== 'object' || error === null) return null;
    const { name, message } = error as { name?: unknown; message?: unknown };
    if (typeof name !== 'string') return null;
    if (!/^LumoAuth[A-Za-z]*Error$/.test(name) && name !== 'AccessTokenError') return null;
    return { ...(error as ErrorLike), name, message: typeof message === 'string' ? message : '' };
}

/** The members of a request or an answer whose value is a credential. */
const SECRET_NAMES =
    'access_token|refresh_token|id_token|client_secret|client_assertion|code|code_verifier|password|api_key|token|subject_token|actor_token|assertion|device_code|auth_req_id';
/** `name=value`, as in a form or a query string. */
const SECRET_IN_FORM = new RegExp(`\\b(${SECRET_NAMES})=\\\\*["']?[^&\\s"'\\\\]+`, 'gi');
/** `"name": "value"` of JSON, also inside a JSON string (`\"name\":\"value\"`) and when the text ends before the value does. */
const SECRET_IN_JSON = new RegExp(`(\\\\*["'])(${SECRET_NAMES})\\1(\\s*:\\s*)(\\\\*["'])(?:\\\\{2,}["']|(?!\\4)(?:\\\\.|[^\\\\]))*(?:\\4|$)?`, 'gi');

/** Text for a log line: one line, bounded, without anything that looks like a credential. */
export function withoutCredentials(text: string, max = 300): string {
    // A credential that this cut divides is still replaced below.
    const cleaned = text
        .slice(0, Math.max(8192, max))
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
        .replace(/\b(Bearer|DPoP|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
        .replace(/\beyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*){1,4}/g, '[redacted]')
        .replace(/\b(?:lmk|agk|lat|lrt|lmo|sk|rk)_[A-Za-z0-9._~+/=-]{4,}/g, '[redacted]')
        .replace(SECRET_IN_JSON, '$1$2$1$3$4[redacted]$4')
        .replace(SECRET_IN_FORM, '$1=[redacted]');
    return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

/**
 * The answer that an application's caller gets when a request to LumoAuth
 * failed. Use it where a guard, a middleware or a handler asked LumoAuth
 * and caught an error.
 *
 * | LumoAuth | The caller gets |
 * |---|---|
 * | no connection, timeout, 5xx, 429, a key set that cannot be read | 503 `temporarily_unavailable`, with `Retry-After` when LumoAuth sent whole seconds |
 * | 401 or 403 for the application's credential, another 4xx, an answer that cannot be read | 502 `server_error` |
 * | 401 for the caller's own access token | 401 `unauthenticated` |
 * | 403 for the caller's own access token, 404 (an unknown subject), a refused approval | 403 `forbidden` |
 *
 * @returns `null` for an error that is not a LumoAuth error, and for a
 *   `LumoAuthConfigError`: throw those again. The framework then answers
 *   500. In no case does the request pass.
 */
export function lumoAuthFailureAnswer(error: unknown, options: LumoAuthFailureOptions = {}): LumoAuthFailureAnswer | null {
    const known = sdkError(error);
    if (known === null) return null;
    if (known.name === 'LumoAuthConfigError' || known.code === CONFIG_CODE) return null;

    const upstream = typeof known.statusCode === 'number' && Number.isFinite(known.statusCode) ? known.statusCode : undefined;
    const code = typeof known.code === 'string' ? known.code : '';
    // An error of the access-token verifier is always about the caller's token.
    const caller = options.credential === 'caller' || known.name === 'AccessTokenError';
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };

    let status: LumoAuthFailureAnswer['status'];
    if (known.name === 'LumoAuthNetworkError' || code === 'NETWORK_ERROR' || code === 'jwks_fetch_failed') {
        status = 503;
    } else if (/^LumoAuthApproval(Denied|Timeout|NotDelivered)Error$/.test(known.name)) {
        // No approval is a decision: the action is not allowed.
        status = 403;
    } else if (upstream === undefined) {
        // A 2xx answer that the SDK could not read, or a request that the SDK refused to send.
        status = 502;
    } else if (upstream === 429 || upstream >= 500) {
        status = 503;
        const retryAfter = known.retryAfter;
        if (typeof retryAfter === 'number' && Number.isInteger(retryAfter) && retryAfter >= 0 && retryAfter <= 86_400) {
            headers['Retry-After'] = String(retryAfter);
        }
    } else if (upstream === 401) {
        status = caller ? 401 : 502;
    } else if (upstream === 403) {
        status = caller ? 403 : 502;
    } else if (upstream === 404) {
        // LumoAuth does not know the subject of the check: a denial.
        status = 403;
    } else {
        status = 502;
    }

    const body: LumoAuthFailureAnswer['body'] = {
        error: status === 503 ? 'temporarily_unavailable' : status === 502 ? 'server_error' : status === 401 ? 'unauthenticated' : 'forbidden',
    };
    const reason = withoutCredentials(
        `${known.name}${code ? ` ${code}` : ''}${upstream !== undefined ? ` (LumoAuth status ${upstream})` : ''}: ${known.message}`,
    );
    return { status, body, headers, reason };
}

/**
 * The answer for a failed token request: a step of the sign-in, or the
 * renewal of a session's tokens. Such a request names no subject and always
 * carries the application's credential, so the answer is 503 or 502 and
 * never a denial. An error that is not LumoAuth's, or a configuration
 * error, is 502 here too. Ask {@link refusedByInvalidGrant} first: a refused
 * code or refresh token is the caller's matter.
 */
export function tokenRequestFailureAnswer(error: unknown): LumoAuthFailureAnswer {
    const answer = lumoAuthFailureAnswer(error);
    if (answer !== null && (answer.status === 503 || answer.status === 502)) return answer;
    return {
        status: 502,
        body: { error: 'server_error' },
        headers: { 'Cache-Control': 'no-store' },
        reason:
            answer?.reason ??
            (error instanceof Error
                ? withoutCredentials(error.name === 'LumoAuthConfigError' ? `${error.name}: ${error.message}` : `${error.name}: the token request failed`)
                : 'the token request failed'),
    };
}

/** Did the token endpoint refuse the code or the refresh token itself (`invalid_grant`)? */
export function refusedByInvalidGrant(error: unknown): boolean {
    const known = sdkError(error) as (ErrorLike & { body?: unknown }) | null;
    if (known === null || typeof known.statusCode !== 'number') return false;
    const body = known.body as { error?: unknown } | null | undefined;
    return known.code === 'invalid_grant' || (typeof body === 'object' && body !== null && body.error === 'invalid_grant');
}

/** Where the reason of a failure is written. Default: `console.warn`. Pass `false` when the caller of this function writes it. */
export type LumoAuthFailureLogger = ((line: string) => void) | false;

/**
 * Write the reason of a failure to the application's log, once. A logger
 * that throws does not change the answer to the caller.
 */
export function logLumoAuthFailure(answer: LumoAuthFailureAnswer, where: string, logger?: LumoAuthFailureLogger): void {
    if (logger === false) return;
    const line = `[lumoauth] ${where}: answered ${answer.status} ${answer.body.error}. ${answer.reason}`;
    try {
        if (typeof logger === 'function') logger(line);
        else console.warn(line);
    } catch {
        // The log is not part of the decision.
    }
}
