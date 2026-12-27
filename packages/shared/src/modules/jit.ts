import type { HttpClient } from '../utils/http';
import { LumoAuthApprovalDeniedError, LumoAuthConfigError, LumoAuthValidationError } from '../errors';
import { type CallToApprove, digestOfCall, isCallDigest, isObject, redemptionError } from './redemption';

/**
 * JIT module — Just-in-Time permissions.
 *
 * Ephemeral tasks, RFC 9396 permission requests with human-in-the-loop
 * (HITL) approval polling, and short-lived scoped tokens. Mirrors the
 * Python SDK's `JITContext`:
 *
 * 1. **Create a task** — isolated sub-identity (`createTask`).
 * 2. **Request permissions** — RFC 9396 `authorization_details`
 *    (`requestPermission`), with automatic polling when HITL approval is
 *    required.
 * 3. **Exchange for a JIT token** — short-lived, narrowly scoped
 *    (`getToken`).
 * 4. **Complete the task** — revoke all associated tokens
 *    (`completeTask`).
 */

/** Maximum TTL the server will honour (15 min). */
export const JIT_MAX_TTL = 900;

export interface CreateTaskOptions {
    /** Human-readable task label. */
    name?: string;
    /** Category (e.g. `"research"`, `"analysis"`). */
    type?: string;
    /** User email when acting on their behalf. */
    onBehalfOf?: string;
    /**
     * The task that this task belongs to, for an agent that starts a task
     * as one step of another task. LumoAuth records the link, so the audit
     * trail shows the chain of tasks.
     */
    parentTaskId?: string;
}

export interface JitTask {
    taskId: string;
    /** The parent task, as LumoAuth recorded it; `null` for a task without one. */
    parentTaskId: string | null;
    caepSessionId: string | null;
    expiresAt: string | null;
    [key: string]: unknown;
}

export interface RequestPermissionOptions {
    /** Human-readable reason for the request. */
    justification?: string;
    /** Requested token lifetime in seconds (capped at 900). Default: 300. */
    ttl?: number;
    /** Block on HITL approval. Default: `true`. */
    waitForApproval?: boolean;
    /** Milliseconds between status polls. Default: 5000. */
    pollIntervalMs?: number;
    /** Maximum milliseconds to wait for approval. Default: 300000. */
    pollTimeoutMs?: number;
    /** Task to attach the request to. Defaults to the current task. */
    taskId?: string;
}

export interface JitPermissionResult {
    request_id: string;
    status: 'approved' | 'pending' | 'denied' | string;
    risk_level?: string;
    token_url?: string;
    status_url?: string;
    [key: string]: unknown;
}

export interface EvaluateTaskOptions {
    /** Has no effect: LumoAuth does not read it. */
    result?: 'completed' | 'failed' | 'cancelled';
    /** Has no effect: LumoAuth does not read it. */
    notes?: string;
}

/**
 * What the caller states at {@link JitModule.redeem}. Give `token` or
 * `grantId`, and never both. Only the members that are given are sent.
 */
export interface RedeemJitGrantRequest {
    /**
     * The JIT token of the grant, as your API received it with the call. It
     * is the credential of this one request: the client's own credential is
     * not sent with it.
     */
    token?: string;
    /**
     * The `grant_id` of the token answer, for a call with the agent's own
     * credential. Required when you give no `token`.
     */
    grantId?: string;
    /** The digest of the call that is about to run: 64 lower-case hex characters (`callDigest(name, args)`). */
    callSha256?: string;
    /** The name and the arguments of the call that is about to run. The SDK computes `callSha256` from them. */
    call?: CallToApprove;
    /** The amount of this use as a decimal string, for example `'50.00'`. A number is refused. */
    amount?: string;
    /** The ISO 4217 code of the amount in upper case, for example `'USD'`. Required with `amount`. */
    currency?: string;
    /** Stops the call. The promise rejects with the signal's reason. */
    signal?: AbortSignal;
}

/** One redeemed use of a JIT grant. Members that LumoAuth did not answer are absent. */
export interface JitRedemption {
    redeemed: true;
    grantId?: string;
    agentId?: string;
    taskId?: string;
    authorizationDetails?: Record<string, unknown>;
    callSha256?: string;
    amount?: string;
    currency?: string;
    /** The number of this use, starting at 1. */
    use?: number;
    maxUses?: number;
    usesRemaining?: number;
    expiresAt?: string;
}

export class JitModule {
    /** The current ephemeral task id, set by {@link createTask}. */
    taskId: string | null = null;
    /** CAEP session id for the current task, when the server issued one. */
    caepSessionId: string | null = null;

    constructor(
        private readonly http: HttpClient,
        private readonly orgId: string,
    ) {}

    // ── Task lifecycle ────────────────────────────────────────────────

    /**
     * Create an ephemeral task (isolated sub-identity). The returned
     * `taskId` also becomes the module's current task.
     */
    async createTask(options: CreateTaskOptions = {}): Promise<JitTask> {
        const body: Record<string, unknown> = {};
        if (options.name) body.name = options.name;
        if (options.type) body.type = options.type;
        if (options.onBehalfOf) body.on_behalf_of = options.onBehalfOf;
        if (options.parentTaskId !== undefined && options.parentTaskId !== null) {
            if (typeof options.parentTaskId !== 'string' || options.parentTaskId === '') {
                throw new LumoAuthValidationError('parentTaskId must be the ID of a task.', [{ field: 'parentTaskId' }]);
            }
            body.parent_task_id = options.parentTaskId;
        }

        const answer = await this.http.post<unknown>(
            this.http.path('jit.createTask', { orgId: this.requireOrgId() }),
            body,
        );
        const data = (typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? answer : {}) as Record<string, unknown>;
        this.taskId = String(data.task_id);
        this.caepSessionId =
            typeof data.caep_session_id === 'string' ? data.caep_session_id : null;
        return {
            ...data,
            taskId: this.taskId,
            parentTaskId: typeof data.parent_task_id === 'string' && data.parent_task_id !== '' ? data.parent_task_id : null,
            caepSessionId: this.caepSessionId,
            expiresAt: typeof data.expires_at === 'string' ? data.expires_at : null,
        };
    }

    /**
     * Complete a task and revoke all associated JIT tokens. Defaults to the
     * current task; safe to call when no task exists.
     */
    async completeTask(taskId?: string): Promise<boolean> {
        const tid = taskId ?? this.taskId;
        if (!tid) return true;
        try {
            await this.http.post(
                this.http.path('jit.completeTask', {
                    orgId: this.requireOrgId(),
                    taskId: tid,
                }),
            );
            return true;
        } finally {
            if (tid === this.taskId) {
                this.taskId = null;
                this.caepSessionId = null;
            }
        }
    }

    /**
     * Run the risk evaluation of a task now. This is a reviewer call, as
     * {@link listPendingRequests} is: it needs a user access token with the
     * `jit:approve` scope, never an agent or JIT token.
     *
     * LumoAuth suspends the task and revokes its tokens when a risk rule
     * applies, and answers `action`: `continue`, `suspended` or `none`. The
     * call does not close the task: an agent ends its own task with
     * {@link completeTask}.
     */
    async evaluateTask(
        taskId?: string,
        options: EvaluateTaskOptions = {},
    ): Promise<Record<string, unknown>> {
        const tid = taskId ?? this.taskId;
        if (!tid) {
            throw new LumoAuthConfigError('No active task — call createTask() first.');
        }
        const body: Record<string, unknown> = { result: options.result ?? 'completed' };
        if (options.notes) body.notes = options.notes;
        return this.http.post<Record<string, unknown>>(
            this.http.path('jit.evaluateTask', {
                orgId: this.requireOrgId(),
                taskId: tid,
            }),
            body,
        );
    }

    // ── Permission requests (RFC 9396) ────────────────────────────────

    /**
     * Request a JIT permission using RFC 9396 authorization details.
     *
     * Low-risk requests are auto-approved. High-risk requests enter a
     * human-in-the-loop flow; with `waitForApproval` (the default) this
     * polls until the request resolves or `pollTimeoutMs` passes. The last
     * observed state is returned either way, so check that `status` is
     * exactly `'approved'` before you ask for the token. A failed status
     * call throws; it never counts as an answer.
     */
    async requestPermission(
        authorizationDetails: Record<string, unknown>,
        options: RequestPermissionOptions = {},
    ): Promise<JitPermissionResult> {
        const tid = options.taskId ?? this.taskId;
        if (!tid) {
            throw new LumoAuthConfigError('No active task — call createTask() first.');
        }

        const body: Record<string, unknown> = {
            task_id: tid,
            authorization_details: authorizationDetails,
            requested_ttl: Math.min(options.ttl ?? 300, JIT_MAX_TTL),
        };
        if (options.justification) body.justification = options.justification;

        // One trace id for the request and every status call.
        const http = this.http.traced();
        let result = permissionResult(
            await http.post<unknown>(http.path('jit.request', { orgId: this.requireOrgId() }), body),
        );

        if (result.status === 'pending' && (options.waitForApproval ?? true)) {
            result = await this.pollStatus(
                result,
                options.pollIntervalMs ?? 5_000,
                options.pollTimeoutMs ?? 300_000,
                http,
            );
        }
        return result;
    }

    /** Fetch the current status of a permission request. */
    async getRequestStatus(requestId: string): Promise<JitPermissionResult> {
        return this.readStatus(requestId, this.http);
    }

    /**
     * Exchange an approved permission request for a short-lived JIT token.
     * LumoAuth issues a token only for an approved request and refuses
     * every other one with an error, which this call throws.
     *
     * @throws LumoAuthValidationError when the answer holds no token.
     */
    async getToken(requestId: string): Promise<string> {
        const data = await this.http.post<unknown>(
            this.http.path('jit.token', {
                orgId: this.requireOrgId(),
                requestId,
            }),
        );
        const token = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).access_token : undefined;
        if (typeof token !== 'string' || token === '') {
            // Never returned as a token: `undefined` would be sent as "Bearer undefined".
            throw new LumoAuthValidationError('The answer to the JIT token request holds no access token.', [
                { field: 'access_token' },
            ]);
        }
        return token;
    }

    // ── Redemption ────────────────────────────────────────────────────

    /**
     * Count one use of a JIT grant, right before the action. A valid JIT
     * token shows that the action was approved; it does not show whether the
     * action already ran. LumoAuth counts the use, and it answers yes once
     * for a grant with one use.
     *
     * In an API that received the token with the call:
     *
     * ```ts
     * await lumo.jit.redeem({ token: jitToken, call: { name: 'create_refund', arguments: args } });
     * await createRefund(args); // runs only after LumoAuth counted the use
     * ```
     *
     * In code that runs beside the agent, with the agent's own credential:
     *
     * ```ts
     * await agent.jit.redeem({ grantId, amount: '50.00', currency: 'USD' });
     * ```
     *
     * It returns only when LumoAuth answered 200 with `redeemed: true`. The
     * SDK makes one request and never repeats it, also not after a 429 or a
     * failed connection, because a second request could spend a second use.
     * When the call throws, do not run the action.
     *
     * @throws LumoAuthValidationError before any request: no `token` and no
     *   `grantId`, or both; a `callSha256` that is not 64 lower-case hex
     *   characters, or that is not the digest of `call`; an `amount` that is
     *   not a decimal string; an `amount` without a `currency`.
     * @throws LumoAuthApiError with the server's reason as `code`:
     *   `call_required`, `amount_required`, `call_mismatch`,
     *   `amount_mismatch`, `grant_used`, `grant_not_active`.
     * @throws LumoAuthLimitExceededError (a LumoAuthRateLimitError) when a
     *   limit rule refused the use.
     * @throws LumoAuthApprovalDeniedError for a 2xx answer without
     *   `redeemed: true`.
     * @throws LumoAuthNetworkError when the request failed. The use may or
     *   may not be counted.
     */
    async redeem(request: RedeemJitGrantRequest): Promise<JitRedemption> {
        const given = (isObject(request) ? request : {}) as RedeemJitGrantRequest;
        const refuse = (field: string, message: string): never => {
            throw new LumoAuthValidationError(message, [{ field }]);
        };
        const present = (value: unknown): boolean => value !== undefined && value !== null;

        const body: Record<string, string> = {};
        let bearer: string | undefined;
        if (present(given.token)) {
            if (typeof given.token !== 'string' || given.token === '') refuse('token', 'token must be the JIT token of the grant.');
            if (present(given.grantId)) {
                refuse('grantId', 'Give the JIT token or the grant ID, not both: the token names its own grant.');
            }
            bearer = given.token;
        } else {
            if (typeof given.grantId !== 'string' || given.grantId === '') {
                refuse('grantId', 'grantId is required when no JIT token is given: the grant_id of the token answer.');
            }
            body.grant_id = given.grantId as string;
        }

        let digest: string | undefined;
        if (present(given.callSha256)) {
            if (!isCallDigest(given.callSha256)) {
                refuse('callSha256', 'callSha256 must be 64 lower-case hexadecimal characters: the value of callDigest(name, args).');
            }
            digest = given.callSha256;
        }
        if (present(given.call)) {
            const computed = digestOfCall(given.call);
            if (digest !== undefined && digest !== computed) {
                refuse('callSha256', 'callSha256 is not the digest of `call`. Give one of the two.');
            }
            digest = computed;
        }
        if (digest !== undefined) body.call_sha256 = digest;

        if (present(given.amount)) {
            // A binary number can change the amount (0.1 + 0.2), and it has more than one spelling.
            if (typeof given.amount !== 'string' || !/^[0-9]+(\.[0-9]+)?$/.test(given.amount)) {
                refuse('amount', "amount must be a decimal string, for example '50.00': a number is not accepted.");
            }
            if (!present(given.currency)) refuse('currency', 'currency is required with amount: an ISO 4217 code such as USD.');
            body.amount = given.amount as string;
        }
        if (present(given.currency)) {
            if (typeof given.currency !== 'string' || !/^[A-Z]{3}$/.test(given.currency)) {
                refuse('currency', 'currency must be an ISO 4217 code in upper case, for example USD.');
            }
            body.currency = given.currency as string;
        }

        let status: number;
        let answer: unknown;
        try {
            // One request. Nothing here repeats it. With a JIT token, the
            // token is the only credential of the request.
            const sent = await this.http.postWithStatus<unknown>(
                this.http.path('jit.redeem', { orgId: this.requireOrgId() }),
                body,
                given.signal,
                undefined,
                bearer !== undefined ? { bearer } : undefined,
            );
            status = sent.status;
            answer = sent.data;
        } catch (error) {
            if (given.signal?.aborted) throw given.signal.reason;
            throw redemptionError(error);
        }
        if (status !== 200 || !isObject(answer) || answer.redeemed !== true) {
            throw new LumoAuthApprovalDeniedError(
                'LumoAuth did not confirm the redemption: the answer holds no `redeemed: true`. Do not run the action.',
            );
        }
        const number = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
        const string = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
        const result: JitRedemption = { redeemed: true };
        const set = <K extends keyof JitRedemption>(key: K, value: JitRedemption[K] | undefined): void => {
            if (value !== undefined) result[key] = value;
        };
        set('grantId', string(answer.grant_id));
        set('agentId', string(answer.agent_id));
        set('taskId', string(answer.task_id));
        set('authorizationDetails', isObject(answer.authorization_details) ? answer.authorization_details : undefined);
        set('callSha256', string(answer.call_sha256));
        set('amount', string(answer.amount));
        set('currency', string(answer.currency));
        set('use', number(answer.use));
        set('maxUses', number(answer.max_uses));
        set('usesRemaining', number(answer.uses_remaining));
        set('expiresAt', string(answer.expires_at));
        return result;
    }

    // ── Oversight ─────────────────────────────────────────────────────

    /**
     * List pending HITL approval requests. This is the human reviewer's view:
     * it needs a browser session or a user access token with the
     * `jit:approve` scope, never an agent or JIT token.
     */
    async listPendingRequests(): Promise<Array<Record<string, unknown>>> {
        const data = await this.http.get<unknown>(
            this.http.path('jit.pending', { orgId: this.requireOrgId() }),
        );
        // The server answers `{ pending_requests, count, data, pagination }`;
        // `data` and `pending_requests` hold the same list.
        if (Array.isArray(data)) return data as Array<Record<string, unknown>>;
        if (data && typeof data === 'object') {
            const body = data as Record<string, unknown>;
            for (const key of ['data', 'pending_requests', 'requests']) {
                if (Array.isArray(body[key])) return body[key] as Array<Record<string, unknown>>;
            }
        }
        return [];
    }

    // ── Internal ──────────────────────────────────────────────────────

    private async readStatus(requestId: string, http: HttpClient): Promise<JitPermissionResult> {
        return permissionResult(
            await http.get<unknown>(http.path('jit.requestStatus', { orgId: this.requireOrgId(), requestId })),
            requestId,
        );
    }

    private async pollStatus(
        initial: JitPermissionResult,
        intervalMs: number,
        timeoutMs: number,
        http: HttpClient,
    ): Promise<JitPermissionResult> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            await sleep(intervalMs);
            const result = await this.readStatus(initial.request_id, http);
            if (result.status !== 'pending') return result;
        }
        return initial; // still pending
    }

    private requireOrgId(): string {
        if (!this.orgId && !this.http.isCustomDomain) {
            throw new LumoAuthConfigError(
                'jit requires `orgId` — pass it to the constructor config.',
            );
        }
        return this.orgId;
    }
}

/**
 * A permission answer with a string `status`. An answer without one gets the
 * status `unknown`, so that no caller reads a missing status as an approval.
 */
function permissionResult(answer: unknown, requestId?: string): JitPermissionResult {
    const data = (typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? answer : {}) as Record<string, unknown>;
    return {
        ...data,
        request_id: typeof data.request_id === 'string' ? data.request_id : requestId ?? '',
        status: typeof data.status === 'string' ? data.status : 'unknown',
    } as JitPermissionResult;
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}
