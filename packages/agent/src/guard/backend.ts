// What the Guard needs from LumoAuth, as one small interface.
//
// `LumoAuthBackend` implements it with the public parts of the SDK's agent
// client (`LumoAgent`): the client owns the token, the DPoP proofs and the
// approval calls. Tests use `FakeBackend` of `@lumoauth/agent/guard/testing`.

import {
    LumoAuthApiError,
    LumoAuthApprovalNotDeliveredError,
    LumoAuthLimitExceededError,
    LumoAuthTooManyPendingApprovalsError,
    LumoAuthValidationError,
    authorizedFetch,
    isValidTraceparent,
    traceFetch,
    type DpopProofProvider,
    type LumoAuthAddress,
    type ToolCallReceipt,
} from '@lumoauth/shared';

const REFUSED = Symbol.for('lumoauth.guard.backend-refused');
const UNAVAILABLE = Symbol.for('lumoauth.guard.backend-unavailable');

/**
 * LumoAuth answered that this agent may not ask (401, 403, `invalid_client`).
 *
 * The Guard clears its copy of the agent's permissions at once: an agent that
 * LumoAuth no longer accepts runs nothing.
 */
export class BackendRefused extends Error {
    readonly [REFUSED] = true;
    constructor(message: string) {
        super(message);
        this.name = 'BackendRefused';
    }
    static [Symbol.hasInstance](value: unknown): boolean {
        return typeof value === 'object' && value !== null && (value as { [REFUSED]?: unknown })[REFUSED] === true;
    }
}

/**
 * LumoAuth could not be reached or failed (network error, 429, 5xx).
 *
 * The last copy of the agent's permissions stays usable for `offlineGraceSeconds`.
 */
export class BackendUnavailable extends Error {
    readonly [UNAVAILABLE] = true;
    constructor(message: string) {
        super(message);
        this.name = 'BackendUnavailable';
    }
    static [Symbol.hasInstance](value: unknown): boolean {
        return typeof value === 'object' && value !== null && (value as { [UNAVAILABLE]?: unknown })[UNAVAILABLE] === true;
    }
}

/** The agent's status and capabilities in LumoAuth right now (SPEC §7.2), and its budget policy. */
export interface Snapshot {
    status: string;
    capabilities: readonly string[];
    /** The `budget_policy` of the agent, exactly as LumoAuth sent it. */
    budgetPolicy?: unknown;
    agentId?: string;
}

/** LumoAuth's answer to an approval request (SPEC §7.5, §11.7). */
export interface ApprovalCreated {
    /** `pending` when a person can answer; otherwise the reason that nobody can. */
    status: string;
    token?: string | null;
    /** Where the request went: `inbox`, `push`, `slack`, `discord`. */
    delivery?: readonly string[];
    /** The page where the owner answers. It carries no credential. */
    approvalUrl?: string | null;
    detail?: string;
    body?: Readonly<Record<string, unknown>>;
    /** The id of LumoAuth's record of this request (the `Lumo-Action-Id` header), when it sent one. */
    actionId?: string;
}

/** One receipt of the Guard: the form that `LumoAgent.reportToolCalls` takes. */
export type GuardReceipt = ToolCallReceipt;

/** The interface. Every method may throw `BackendRefused` or `BackendUnavailable`. */
export interface Backend {
    snapshot(): Promise<Snapshot> | Snapshot;
    /** `traceparent` is the trace of the call: LumoAuth's records of the request carry its id. */
    createApproval(body: Readonly<Record<string, unknown>>, traceparent?: string | null): Promise<ApprovalCreated> | ApprovalCreated;
    approvalStatus(token: string, traceparent?: string | null): Promise<Readonly<Record<string, unknown>>> | Readonly<Record<string, unknown>>;
    /**
     * Use an approval for one exact call.
     *
     * Returns the members of the JSON answer and `http_status`. Only status
     * 200 with `"redeemed": true` means that the call may run.
     */
    redeemApproval(
        token: string,
        callSha256: string,
        traceparent?: string | null,
    ): Promise<Readonly<Record<string, unknown>>> | Readonly<Record<string, unknown>>;
    sendReceipts(receipts: readonly GuardReceipt[]): Promise<number> | number;
    sendUsage(tokens: number): Promise<void> | void;
    /** The portal page that lists this agent's audit entries, when it is known. */
    auditUrl(): string | null;
}

/** The approval calls of the SDK's client (`LumoAgent.approvals`) that the Guard uses. */
export interface GuardAgentApprovals {
    create(request: {
        taskId: string;
        reason: string;
        impact?: 'low' | 'medium' | 'high' | 'critical';
        onBehalfOf?: string | null;
        meta?: Record<string, unknown>;
        authorizationDetails?: Record<string, unknown>;
        expiresIn?: number;
    }): Promise<{ status: string; token: string | null; delivery?: readonly string[]; approvalUrl?: string; message?: string | null }>;
    getStatus(approvalToken: string): Promise<{ status: string }>;
    /** Returns only after LumoAuth answered 200 with `redeemed: true`; throws for every other answer. */
    redeem?(approvalToken: string, request: { callSha256: string }): Promise<unknown>;
}

/** The public parts of `LumoAgent` that the Guard uses. */
export interface GuardAgent {
    getAccessToken(): Promise<string>;
    /**
     * `LumoAgent` has these two: the readiness check and one request to
     * LumoAuth with the agent's own credential. With them the Guard never
     * holds the credential, so an agent with an API key works too
     * (`getAccessToken()` throws for it). A client without them is asked
     * for its access token.
     */
    ensureAuthenticated?(): Promise<void>;
    /** `LumoAgent` has these two: a new access token, and the scopes of the current one. */
    authenticate?(scopes?: string[]): Promise<string>;
    readonly tokenScopes?: readonly string[];
    lumoAuthFetch?(url: string, init?: RequestInit): Promise<Response>;
    readonly tokenType: string | null;
    readonly dpopSigner?: DpopProofProvider;
    readonly address: LumoAuthAddress;
    getCurrentAgent(): Promise<unknown>;
    readonly approvals: GuardAgentApprovals;
    reportToolCalls(receipts: readonly ToolCallReceipt[]): Promise<number>;
    reportUsage(report: { tokens?: number; costUsd?: number }): Promise<unknown>;
    /** The stored enrollment of the agent: where its files are, and its page in LumoAuth. */
    readonly enrollment?: Readonly<{
        base_url?: string;
        org_id?: string | null;
        custom_domain?: string | null;
        profile?: string;
        agent_url?: string | null;
    }> | null;
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Sort an SDK error into "refused" (clear the snapshot) or "unavailable" (keep it for the grace). */
function sorted(error: unknown): Error {
    if (error instanceof BackendRefused || error instanceof BackendUnavailable) return error as Error;
    if (error instanceof LumoAuthApiError && [400, 401, 403].includes(error.statusCode as number)) {
        return new BackendRefused(message(error));
    }
    return new BackendUnavailable(message(error));
}

/** The identity request was answered 401: the access token is refused. */
class TokenRefused extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The error code of an answer: the `error` member of the body, else its `status` member. */
function bodyCode(body: unknown): string {
    if (!isRecord(body)) return '';
    return String(body.error || body.status || '');
}

/** Why a request reached no person, by the code of LumoAuth's answer. */
const NOT_TAKEN: Readonly<Record<string, string>> = {
    email_fallback_sent: 'the person has no LumoAuth app enrolled (LumoAuth sent an e-mail instead)',
    no_enrolled_device: 'the person has no LumoAuth app enrolled',
    delegation_not_permitted: 'this agent may not ask a named user',
    on_behalf_of_required: 'this agent has no owner in LumoAuth',
    owner_unavailable: "the owner's account cannot answer",
    plan_limit_reached: "the organization used up this month's agent approvals",
    limit_exceeded: 'a limit rule of the organization refuses this action',
    too_many_pending_approvals: 'too many approval requests of this agent are still open',
    feature_not_available: "the organization's plan has no agent approvals",
};

function notTaken(code: string, fallback: string): ApprovalCreated {
    const known = Object.prototype.hasOwnProperty.call(NOT_TAKEN, code) ? NOT_TAKEN[code] : undefined;
    return { status: code || fallback, token: null, delivery: [], approvalUrl: null, detail: known ?? (code || fallback) };
}

const REQUEST_TIMEOUT_MS = 15000;

const ACTION_ID = /^act_[0-9a-f]{24}$/;

/** The id of LumoAuth's record of a request, when the answer names one. Several ids: the last one. */
function actionIdOf(response: Response): string {
    let value = '';
    try {
        value = response.headers.get('Lumo-Action-Id') ?? '';
    } catch {
        return '';
    }
    value = value.split(',').pop()?.trim() ?? '';
    return ACTION_ID.test(value) ? value : '';
}

interface Answer {
    status: number;
    data: Record<string, unknown>;
    actionId: string;
}

/**
 * The backend of a real agent. It uses only public parts of the SDK's client.
 *
 * The agent's budget policy is read with one request of the Guard's own,
 * with the agent's token: `LumoAgent.budget()` returns `{}` for a policy
 * that is not an object, and the Guard must tell "no policy" from "a policy
 * that cannot be read".
 *
 * The three approval requests (ask, read the status, use the approval) go
 * through `LumoAgent.lumoAuthFetch`, so that each one carries the trace of
 * the tool call and the Guard reads the id of LumoAuth's record from the
 * answer. A client without that function is asked through its `approvals`
 * calls, and LumoAuth then records those requests under traces of their own.
 */
export class LumoAuthBackend implements Backend {
    readonly agent: GuardAgent;
    private readonly fetchFn: typeof globalThis.fetch;

    /**
     * @param agent The agent, usually a `LumoAgent`.
     * @param options.fetch The `fetch` for the request that reads the budget
     *   policy. Give the same function that you gave to the agent.
     */
    constructor(agent: GuardAgent, options: { fetch?: typeof globalThis.fetch } = {}) {
        this.agent = agent;
        this.fetchFn = traceFetch(options.fetch);
    }

    /** One GET with the agent's token (and a DPoP proof when the token is bound). */
    private async read(url: string): Promise<{ status: number; data: Record<string, unknown> }> {
        let response: Response;
        try {
            const init: RequestInit = { method: 'GET', headers: { Accept: 'application/json' } };
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
            }
            if (typeof this.agent.lumoAuthFetch === 'function') {
                // The client adds its own credential, for LumoAuth's origin only.
                response = await this.agent.lumoAuthFetch(url, init);
            } else {
                const send = authorizedFetch({
                    accessToken: await this.agent.getAccessToken(),
                    tokenType: this.agent.tokenType,
                    dpop: this.agent.dpopSigner,
                    fetch: this.fetchFn,
                });
                response = await send(url, init);
            }
        } catch (error) {
            throw sorted(error);
        }
        let data: unknown;
        try {
            data = await response.json();
        } catch {
            data = {};
        }
        return { status: response.status, data: isRecord(data) ? data : {} };
    }

    private async readIdentity(): Promise<{ identity: unknown; info: { status: number; data: Record<string, unknown> } }> {
        // No token: LumoAuth refused the agent's credential (suspended, revoked, deleted).
        await (typeof this.agent.ensureAuthenticated === 'function' ? this.agent.ensureAuthenticated() : this.agent.getAccessToken());
        const identity = await this.agent.getCurrentAgent();
        const info = await this.read(this.agent.address.url('oauth.userinfo'));
        if (info.status === 401) throw new TokenRefused();
        return { identity, info };
    }

    /** Ask LumoAuth for a new access token with the scopes of the last one. False when none came. */
    private async newToken(): Promise<boolean> {
        if (typeof this.agent.authenticate !== 'function') return false;
        try {
            const scopes = this.agent.tokenScopes ?? [];
            await this.agent.authenticate(scopes.length > 0 ? [...scopes] : undefined);
            return true;
        } catch {
            return false;
        }
    }

    async snapshot(): Promise<Snapshot> {
        let identity: unknown;
        let info: { status: number; data: Record<string, unknown> };
        try {
            let got;
            try {
                got = await this.readIdentity();
            } catch (error) {
                // LumoAuth refuses the access tokens of a suspended agent, and the client still
                // holds the refused token as unexpired after the agent is active again. Ask once
                // for a new token. A suspended, revoked or deleted agent gets none, and the
                // refusal stands.
                const refused = error instanceof TokenRefused || (error instanceof LumoAuthApiError && error.statusCode === 401);
                if (!refused || !(await this.newToken())) throw error;
                got = await this.readIdentity();
            }
            identity = got.identity;
            info = got.info;
        } catch (error) {
            if (error instanceof TokenRefused) throw new BackendRefused('LumoAuth answered 401');
            throw sorted(error);
        }
        if (info.status === 400 || info.status === 401 || info.status === 403) {
            throw new BackendRefused(`LumoAuth answered ${info.status}`);
        }
        // A refresh counts only when the identity and the budget policy were both read.
        if (info.status !== 200) throw new BackendUnavailable(`LumoAuth answered ${info.status}`);
        if (!isRecord(identity)) throw new BackendUnavailable("LumoAuth's answer is not an object");
        const who = identity.identity;
        const capabilities = identity.capabilities;
        if (!isRecord(who) || !Array.isArray(capabilities)) {
            throw new BackendUnavailable("LumoAuth's answer has no identity or no capability list");
        }
        const status = who.status;
        return {
            status: typeof status === 'string' ? status : 'unknown',
            capabilities: capabilities.filter((c): c is string => typeof c === 'string'),
            budgetPolicy: info.data.budget_policy,
            agentId: String(who.agent_id || who.id || ''),
        };
    }

    /**
     * One JSON request to LumoAuth with the agent's own credential and the
     * trace of the call. Null when the client has no request of this kind.
     */
    private async send(method: string, url: string, body: unknown, traceparent: string | null | undefined): Promise<Answer | null> {
        if (typeof this.agent.lumoAuthFetch !== 'function') return null;
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        // Every request of one tool call carries one trace id (sdk-contract/vectors/trace-context.json).
        if (isValidTraceparent(traceparent)) headers.traceparent = traceparent;
        const init: RequestInit = { method, headers };
        if (body !== undefined) init.body = JSON.stringify(body);
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
            init.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        }
        let response: Response;
        try {
            response = await this.agent.lumoAuthFetch(url, init);
        } catch (error) {
            throw sorted(error);
        }
        let data: unknown;
        try {
            data = await response.json();
        } catch {
            data = {};
        }
        return { status: response.status, data: isRecord(data) ? data : {}, actionId: actionIdOf(response) };
    }

    async createApproval(body: Readonly<Record<string, unknown>>, traceparent?: string | null): Promise<ApprovalCreated> {
        const answer = await this.send('POST', this.agent.address.url('approvals.create'), body, traceparent);
        if (answer !== null) {
            const { status: code, data } = answer;
            const reason = bodyCode(data);
            if (code === 201 && typeof data.approval_token === 'string' && data.approval_token) {
                return {
                    status: 'pending',
                    token: data.approval_token,
                    delivery: Array.isArray(data.delivery) ? data.delivery.filter((d): d is string => typeof d === 'string') : [],
                    approvalUrl: typeof data.approval_url === 'string' && data.approval_url ? data.approval_url : null,
                    detail: '',
                    body: data,
                    actionId: answer.actionId,
                };
            }
            if (code === 401) throw new BackendRefused(reason || "LumoAuth refused the agent's token");
            if (code >= 500 || (code === 429 && (reason === '' || reason === 'rate_limited'))) {
                throw new BackendUnavailable(reason || `LumoAuth answered ${code}`);
            }
            // LumoAuth did not take the request: no person can answer on this channel.
            const pending = reason === 'pending' || code === 201;
            const refusal = notTaken(pending ? '' : reason, pending ? 'invalid_answer' : `http_${code}`);
            return reason && !pending ? refusal : { ...refusal, detail: pending ? 'LumoAuth named no approval token' : `LumoAuth answered ${code}` };
        }
        const request: Parameters<GuardAgentApprovals['create']>[0] = {
            taskId: String(body.task_id ?? ''),
            reason: String(body.reason ?? ''),
            impact: body.impact as 'low' | 'medium' | 'high' | 'critical',
        };
        if (isRecord(body.meta)) request.meta = body.meta;
        if (isRecord(body.authorization_details)) request.authorizationDetails = body.authorization_details;
        if (typeof body.expires_in === 'number') request.expiresIn = body.expires_in;
        // Not set: LumoAuth asks the agent's own owner.
        if (typeof body.on_behalf_of === 'string' && body.on_behalf_of) request.onBehalfOf = body.on_behalf_of;
        let created: Awaited<ReturnType<GuardAgentApprovals['create']>>;
        try {
            created = await this.agent.approvals.create(request);
        } catch (error) {
            if (error instanceof LumoAuthApprovalNotDeliveredError) return notTaken(String(error.reason || 'no_enrolled_device'), 'not_delivered');
            // LumoAuth refused the request by a limit: a refusal with the reason for the model, never a crash.
            if (error instanceof LumoAuthTooManyPendingApprovalsError) return notTaken('too_many_pending_approvals', 'http_429');
            if (error instanceof LumoAuthLimitExceededError) return notTaken('limit_exceeded', 'http_429');
            if (error instanceof LumoAuthApiError) {
                const code = error.statusCode ?? 0;
                const reason = bodyCode(error.body);
                if (code === 401) throw new BackendRefused(reason || "LumoAuth refused the agent's token");
                if (code >= 500 || (code === 429 && (reason === '' || reason === 'rate_limited'))) {
                    throw new BackendUnavailable(reason || `LumoAuth answered ${code}`);
                }
                // LumoAuth did not take the request: no person can answer on this channel.
                const refusal = notTaken(reason, `http_${code}`);
                return reason ? refusal : { ...refusal, detail: `LumoAuth answered ${code}` };
            }
            // An answer that names no approval token is not a request that a person can answer.
            if (error instanceof LumoAuthValidationError) return { ...notTaken('', 'invalid_answer'), detail: message(error) };
            throw new BackendUnavailable(message(error));
        }
        if (!isRecord(created)) return { ...notTaken('', 'invalid_answer'), detail: 'LumoAuth gave no answer that can be read' };
        if (created.status === 'pending' && typeof created.token === 'string' && created.token) {
            return {
                status: 'pending',
                token: created.token,
                delivery: Array.isArray(created.delivery) ? created.delivery.filter((d): d is string => typeof d === 'string') : [],
                approvalUrl: typeof created.approvalUrl === 'string' && created.approvalUrl ? created.approvalUrl : null,
                detail: '',
            };
        }
        return notTaken(typeof created.status === 'string' && created.status !== 'pending' ? created.status : '', 'not_delivered');
    }

    async approvalStatus(token: string, traceparent?: string | null): Promise<Readonly<Record<string, unknown>>> {
        const answer = await this.send('GET', this.agent.address.url('approvals.status', { token }), undefined, traceparent);
        if (answer !== null) {
            if (answer.status === 401 || answer.status === 403) throw new BackendRefused("LumoAuth refused the agent's token");
            if (answer.status !== 200) throw new BackendUnavailable(`LumoAuth answered ${answer.status}`);
            return { status: answer.data.status };
        }
        try {
            const result = await this.agent.approvals.getStatus(token);
            return { status: isRecord(result) ? result.status : undefined };
        } catch (error) {
            if (error instanceof LumoAuthApiError) {
                const code = error.statusCode ?? 0;
                if (code === 401 || code === 403) throw new BackendRefused("LumoAuth refused the agent's token");
                throw new BackendUnavailable(`LumoAuth answered ${code}`);
            }
            throw new BackendUnavailable(message(error));
        }
    }

    async redeemApproval(token: string, callSha256: string, traceparent?: string | null): Promise<Readonly<Record<string, unknown>>> {
        const sent = await this.send(
            'POST',
            this.agent.address.url('approvals.redeem', { token }),
            { call_sha256: callSha256 },
            traceparent,
        );
        if (sent !== null) {
            // The caller releases the call only for status 200 with "redeemed": true.
            const result: Record<string, unknown> = { ...sent.data, http_status: sent.status };
            if (sent.actionId) result.action_id = sent.actionId;
            return result;
        }
        const redeem = this.agent.approvals.redeem;
        if (typeof redeem !== 'function') {
            // A client without the redemption call cannot use the approval: the call does not run.
            return { redeemed: false, http_status: 0, error: 'the installed @lumoauth/shared has no approvals.redeem' };
        }
        let answer: unknown;
        try {
            answer = await redeem.call(this.agent.approvals, token, { callSha256 });
        } catch (error) {
            if (error instanceof LumoAuthApiError) {
                // A refusal: call_mismatch, grant_used, not_approved, grant_not_active, limit_exceeded ...
                const reason = bodyCode(error.body) || (typeof error.code === 'string' ? error.code : '');
                return { redeemed: false, error: reason, http_status: error.statusCode ?? 0 };
            }
            // The use may or may not be recorded. The call does not run.
            throw new BackendUnavailable(message(error));
        }
        // The caller releases the call only for status 200 with "redeemed": true.
        if (isRecord(answer) && answer.redeemed === true) return { ...answer, http_status: 200 };
        return { redeemed: false, http_status: 200 };
    }

    async sendReceipts(receipts: readonly GuardReceipt[]): Promise<number> {
        try {
            return Number(await this.agent.reportToolCalls([...receipts]));
        } catch (error) {
            throw sorted(error);
        }
    }

    async sendUsage(tokens: number): Promise<void> {
        try {
            await this.agent.reportUsage({ tokens });
        } catch (error) {
            throw sorted(error);
        }
    }

    auditUrl(): string | null {
        const url = this.agent.enrollment?.agent_url;
        return typeof url === 'string' && url ? url : null;
    }
}
