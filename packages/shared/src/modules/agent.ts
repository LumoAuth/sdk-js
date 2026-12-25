import type { HttpClient } from '../utils/http';
import {
    LumoAuthApiError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthConfigError,
    LumoAuthValidationError,
} from '../errors';
import { TOOL_CALL_RECEIPTS_PER_REQUEST, toolCallReceiptBody, type ToolCallReceipt } from '../utils/tool-calls';
import {
    assertMcpName,
    assertMcpTool,
    mcpDecision,
    mcpResource,
    type AgentMcpToolDecision,
} from './mcp';
import {
    ApprovalsModule,
    type RequireApprovalRequest,
    type ApprovedResult,
} from './approvals';

// Approval types historically lived in this file; they moved to
// ./approvals with the module but stay re-exported here for compatibility.
export type {
    RequireApprovalRequest,
    ApprovalResult,
    ApprovalImpact,
} from './approvals';

/**
 * Agents module — the agent identity namespace.
 *
 * Preflight capability checks (`ask` / `isAllowed`), self-inspection
 * (`me`, `capabilities`, `budget`), and registration. Approvals live in
 * the sibling `approvals` namespace.
 */

/** Per-call options of `ask()`, `isAllowed()` and `authorizeMcpTool()`. */
export interface AgentCallOptions {
    /**
     * W3C `traceparent` header of the caller's current span, for example
     * `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01`. LumoAuth
     * writes its trace ID into the audit entries of the call, so they line up
     * with the agent's own trace. A value that is not a valid `traceparent`
     * is not sent: the client then uses its provider function, the current
     * OpenTelemetry span or a new trace. Browser code sends no `traceparent`.
     */
    traceparent?: string;
    /** Abort the request. */
    signal?: AbortSignal;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── Enrollment by code ────────────────────────────────────────────────

/** How much an enrollment capability can do, as the approver sees it. The server can raise the level. */
export type EnrollmentCapabilityRisk = 'read' | 'write' | 'external' | 'destructive' | (string & {});

/** One capability that an enrollment asks for. */
export interface EnrollmentCapability {
    /** The capability, written `<resource>:<action>`, for example `invoices:read`. */
    scope: string;
    /** Default `read`. LumoAuth grades the scope itself and can only raise the level. */
    risk?: EnrollmentCapabilityRisk;
    /** What the approver reads next to the tick box. Default: the scope. */
    label?: string;
    /** Whether the box is ticked when the page opens. Default `true`; LumoAuth ticks only a plain read in advance. */
    checked?: boolean;
}

/** The input of {@link AgentsModule.startEnrollment}. */
export interface StartEnrollmentRequest {
    /** The agent's name, at most 100 characters. */
    name: string;
    /** `other` unless the agent runs in `openclaw` or `hermes`. */
    host?: 'other' | 'openclaw' | 'hermes';
    /** The machine that the agent runs on, as the approver sees it. */
    hostLabel?: string;
    /**
     * The public key of the agent's new P-256 key pair, as a JWK with `kty`,
     * `crv`, `x`, `y` and `kid` (the RFC 7638 thumbprint). A private member
     * (`d`) is refused before any request.
     */
    publicJwk: Record<string, unknown>;
    /** What the agent asks for: scopes, or objects with a risk, a label and the tick. 1 to 200 entries. */
    capabilities: ReadonlyArray<string | EnrollmentCapability>;
    /** Ask that the agent may act on behalf of users. Default `false`. */
    delegation?: boolean;
    /** Abort the request. */
    signal?: AbortSignal;
}

/**
 * The answer of {@link AgentsModule.startEnrollment}.
 *
 * `enrollmentCode` is a secret of the flow: pass it to
 * `pollEnrollment()` and to nothing else. Never show, log or store it.
 * Node's `console.log` shows it as `[redacted]`, and `JSON.stringify` leaves
 * it out.
 */
export interface EnrollmentStart {
    /** The secret that the poll request carries. */
    enrollmentCode: string;
    /** The code that the person types or checks on the page. */
    userCode: string;
    /** The page where a signed-in person approves. */
    verificationUri: string;
    /** The same page with the code filled in. */
    verificationUriComplete: string;
    /** The fingerprint of the key that LumoAuth registered. Compare it with the fingerprint of your key. */
    keyFingerprint: string;
    /** How many capabilities are ticked in advance. */
    preTicked: number | null;
    /** Seconds until the code expires. */
    expiresIn: number;
    /** Seconds to wait between two polls. */
    interval: number;
}

/** What a person sees to approve an enrollment: every value is public. */
export type EnrollmentCodeInfo = Pick<
    EnrollmentStart,
    'userCode' | 'verificationUri' | 'verificationUriComplete' | 'keyFingerprint' | 'expiresIn'
>;

/** The enrolled agent, from the one answer that LumoAuth gives after the approval. */
export interface EnrolledAgent {
    agentId: string;
    clientId: string;
    issuer: string;
    tokenEndpoint: string;
    keyId: string | null;
    /** What the approver granted. */
    capabilities: string[];
    canActOnBehalfOfUsers: boolean;
    ownerUserId: string | null;
    agentUrl: string | null;
}

/** The answer of one {@link AgentsModule.pollEnrollment} call. */
export type EnrollmentPoll =
    | { status: 'pending'; slowDown: boolean; agent?: undefined }
    | { status: 'approved'; slowDown: false; agent: EnrolledAgent };

const ENROLLMENT_SCOPE = /^[^\s:]+:[^\s]+$/;

function enrollmentCapabilities(input: unknown): Array<Required<EnrollmentCapability>> {
    if (!Array.isArray(input) || input.length === 0) {
        throw new LumoAuthValidationError('capabilities must name at least one capability, for example "invoices:read".', [
            { field: 'capabilities' },
        ]);
    }
    if (input.length > 200) {
        throw new LumoAuthValidationError('capabilities must have at most 200 entries.', [{ field: 'capabilities' }]);
    }
    const seen = new Set<string>();
    return input.map((entry, index) => {
        const capability: EnrollmentCapability = typeof entry === 'string' ? { scope: entry } : (entry ?? {});
        const scope = capability.scope;
        const field = `capabilities[${index}]`;
        if (typeof scope !== 'string' || scope === '') {
            throw new LumoAuthValidationError('A capability needs a scope, written <resource>:<action>.', [{ field }]);
        }
        if (!ENROLLMENT_SCOPE.test(scope)) {
            throw new LumoAuthValidationError(
                `The capability "${scope}" is not written <resource>:<action>` +
                    (scope.includes('.') && !scope.includes(':') ? ': use a colon in place of the dot.' : '.'),
                [{ field, value: scope }],
            );
        }
        if (seen.has(scope)) {
            throw new LumoAuthValidationError(`The capability "${scope}" is listed twice.`, [{ field, value: scope }]);
        }
        seen.add(scope);
        return {
            scope,
            risk: typeof capability.risk === 'string' && capability.risk !== '' ? capability.risk : 'read',
            label: typeof capability.label === 'string' && capability.label !== '' ? capability.label : scope,
            checked: capability.checked === undefined ? true : capability.checked === true,
        };
    });
}

function text(value: unknown): string | null {
    return typeof value === 'string' && value !== '' ? value : null;
}

/** Decision returned by the Ask API (`POST /agents/ask`). */
export interface AgentAskResult {
    /**
     * `true` only when LumoAuth answered the JSON boolean `true`. A missing
     * member and a value of another type (`"true"`, `1`) are `false`.
     */
    allowed: boolean;
    action: string;
    reason?: string | null;
    audit_id?: string | null;
    context?: Record<string, unknown> | null;
    [key: string]: unknown;
}

/** The agent's own identity, capabilities and workspace (`GET /agents/me`). */
export interface AgentIdentity {
    identity?: Record<string, unknown>;
    /**
     * For an agent credential, the agent's capability roles. A user access
     * token without the `authz:read` scope gets an empty list.
     */
    capabilities?: string[];
    workspace?: Record<string, unknown>;
    [key: string]: unknown;
}

export interface RegisterAgentRequest {
    /** Human-readable agent name (e.g. `"Document Analyser"`). */
    name: string;
    /** OAuth client_id identifying the agent. */
    clientId?: string;
    /** Optional description of the agent's purpose. */
    description?: string;
    /** Capability slugs the agent declares, as `<resource>:<action>` (e.g. `["documents:read"]`). */
    capabilities?: string[];
    /** HTTPS URL to the agent's public JWKS (required for AAuth flows). */
    jwksUri?: string;
}

/**
 * Budget policy attached to the agent, from the UserInfo endpoint: the limits
 * that are set, the usage in the current UTC windows, and `exhausted`.
 */
export interface AgentBudget {
    max_api_calls_per_hour?: number;
    max_api_calls_per_day?: number;
    max_tokens_per_hour?: number;
    max_tokens_per_day?: number;
    max_cost_per_day_usd?: number;
    max_cost_per_month_usd?: number;
    api_calls_this_hour?: number;
    api_calls_today?: number;
    tokens_used_this_hour?: number;
    tokens_used_today?: number;
    cost_today_usd?: number;
    cost_this_month_usd?: number;
    /** True when any limit is reached, so the next metered call would get 429. */
    exhausted?: boolean;
    [key: string]: unknown;
}

/** A usage report: model tokens and cost since the last report. */
export interface UsageReport {
    tokens?: number;
    costUsd?: number;
}

/** The answer to {@link AgentsModule.reportUsage}. */
export interface UsageReportResult {
    recorded: { tokens: number; cost_usd: number };
    /** The budget after the report; `exhausted` means that the next metered call gets 429. */
    budget: AgentBudget;
    [key: string]: unknown;
}

export class AgentsModule {
    private approvalsDelegate: ApprovalsModule | null = null;

    constructor(
        private readonly http: HttpClient,
        private readonly orgId: string,
    ) {}

    // ── Ask API — preflight capability checks ─────────────────────────

    /**
     * Check whether the agent is authorised to perform `action`. Optimised
     * for LLM tool-calling patterns — use it as a preflight check before
     * executing a tool.
     *
     * `ip`, `userAgent`, `requestMethod` and `requestPath` in `context` always
     * describe the request LumoAuth received. A value you pass under one of
     * those names is kept under `pep` instead (the same rule as ABAC).
     *
     * `options.traceparent` sends the W3C header, so the audit entries of the
     * decision carry the caller's trace ID.
     */
    async ask(
        action: string,
        context?: Record<string, unknown>,
        options?: AgentCallOptions,
    ): Promise<AgentAskResult> {
        const body: Record<string, unknown> = { action };
        if (context) body.context = context;
        const http = options?.traceparent === undefined ? this.http : this.http.traced(options.traceparent);
        const answer = await http.post<unknown>(
            http.path('agents.ask', { orgId: this.requireOrgId() }),
            body,
            options?.signal,
        );
        // An answer of another shape is a denial, never a permission.
        const decision = isObject(answer) ? answer : {};
        return { ...decision, allowed: decision.allowed === true, action: typeof decision.action === 'string' ? decision.action : action };
    }

    /**
     * `true` only when LumoAuth allowed `action`: the answer's `allowed` is
     * the JSON boolean `true`. A denial is `false`. A failed call throws the
     * usual error (for a spent budget `LumoAuthBudgetExceededError`); it
     * never returns `true`.
     */
    async isAllowed(
        action: string,
        context?: Record<string, unknown>,
        options?: AgentCallOptions,
    ): Promise<boolean> {
        const result = await this.ask(action, context, options);
        return result.allowed === true;
    }

    // ── Usage ─────────────────────────────────────────────────────────

    /**
     * Report the model tokens and cost that the agent used.
     *
     * LumoAuth does not see the agent's model calls, so token and cost
     * limits (`max_tokens_per_day`, `max_cost_per_month_usd`, …) count only
     * the usage reported here. Report after each model call, or batch a few.
     * The report is not a metered call and is accepted when the budget is
     * spent; `budget.exhausted` says whether it is. Agent credentials only.
     */
    async reportUsage(report: UsageReport): Promise<UsageReportResult> {
        const tokens = report.tokens ?? 0;
        const costUsd = report.costUsd ?? 0;
        if (!Number.isInteger(tokens) || tokens < 0) {
            throw new LumoAuthValidationError('tokens must be a non-negative integer', [{ field: 'tokens', value: tokens }]);
        }
        if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) {
            throw new LumoAuthValidationError('costUsd must be a non-negative number', [{ field: 'costUsd', value: costUsd }]);
        }
        if (tokens === 0 && costUsd === 0) {
            throw new LumoAuthValidationError('report tokens or costUsd greater than zero', [{ field: 'tokens', value: tokens }, { field: 'costUsd', value: costUsd }]);
        }
        return this.http.post<UsageReportResult>(
            this.http.path('agents.reportUsage', { orgId: this.requireOrgId() }),
            { tokens, cost_usd: costUsd },
        );
    }

    // ── Tool-call receipts ────────────────────────────────────────────

    /**
     * Tell LumoAuth which tool calls the agent made and how each was
     * decided, so that the audit trail holds one entry for each call. A
     * receipt holds no arguments and no results, only the digest of the
     * arguments (`argumentsSha256(args)`). Nothing is reported unless you
     * call this. Agent credentials only.
     *
     * A list of more than 50 receipts is sent in requests of 50, in order.
     * The call does not retry and does not queue: when a request fails, the
     * error is thrown and the receipts of that request are not recorded.
     *
     * ```ts
     * await agent.reportToolCalls([
     *   { tool: 'github__create_issue', decision: 'allowed', outcome: 'succeeded', durationMs: 840, argumentsSha256: argumentsSha256(args) },
     * ]);
     * ```
     *
     * @returns The number of receipts that LumoAuth recorded. An empty list makes no request and returns 0.
     * @throws LumoAuthValidationError before any request for a receipt that breaks a rule.
     */
    async reportToolCalls(receipts: readonly ToolCallReceipt[], options: { signal?: AbortSignal } = {}): Promise<number> {
        if (!Array.isArray(receipts)) {
            throw new LumoAuthValidationError('receipts must be a list of tool-call receipts.', [{ field: 'receipts' }]);
        }
        if (receipts.length === 0) return 0;
        const now = new Date();
        // Every receipt is checked before the first request.
        const calls = receipts.map((receipt, index) => toolCallReceiptBody(receipt, index, () => now));
        const path = this.http.path('agents.reportToolCalls', { orgId: this.requireOrgId() });
        // One trace ID for the requests of one report.
        const http = this.http.traced();
        let recorded = 0;
        for (let start = 0; start < calls.length; start += TOOL_CALL_RECEIPTS_PER_REQUEST) {
            const answer = await http.post<unknown>(
                path,
                { calls: calls.slice(start, start + TOOL_CALL_RECEIPTS_PER_REQUEST) },
                options?.signal,
            );
            const count = isObject(answer) ? answer.recorded : undefined;
            if (typeof count === 'number' && Number.isInteger(count) && count >= 0) recorded += count;
        }
        return recorded;
    }

    // ── Enrollment by code ────────────────────────────────────────────

    /**
     * Start an enrollment: send the agent's public key and what it asks
     * for, and get the code that a signed-in person approves on the portal
     * page. The request carries no credential. Most code calls
     * `LumoAgent.enroll()` of `@lumoauth/agent`, which creates the key,
     * shows the code, polls and stores the result; this call is for a tool
     * that shows the code in its own interface.
     *
     * @throws LumoAuthValidationError before any request for a name that is
     *   empty, a key with a private member, or a capability list that is
     *   empty, has more than 200 entries, repeats a scope or holds a scope
     *   that is not written `<resource>:<action>`.
     */
    async startEnrollment(request: StartEnrollmentRequest): Promise<EnrollmentStart> {
        const name = typeof request?.name === 'string' ? request.name.trim().slice(0, 100) : '';
        if (name === '') throw new LumoAuthValidationError('name is required: the name of the agent.', [{ field: 'name' }]);
        const host = request.host ?? 'other';
        if (host !== 'other' && host !== 'openclaw' && host !== 'hermes') {
            throw new LumoAuthValidationError('host must be other, openclaw or hermes.', [{ field: 'host' }]);
        }
        const jwk = request.publicJwk;
        if (!isObject(jwk) || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !text(jwk.x) || !text(jwk.y) || !text(jwk.kid)) {
            throw new LumoAuthValidationError('publicJwk must be a P-256 public key with kty, crv, x, y and kid.', [
                { field: 'publicJwk' },
            ]);
        }
        if ('d' in jwk) {
            // Never sent: the private key stays on this machine.
            throw new LumoAuthValidationError('publicJwk holds a private member. Pass the public key only.', [
                { field: 'publicJwk' },
            ]);
        }
        const capabilities = enrollmentCapabilities(request.capabilities);
        const body: Record<string, unknown> = {
            name,
            host,
            jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid: jwk.kid, use: 'sig', alg: 'ES256' }] },
            capabilities,
            delegation: request.delegation === true,
        };
        const hostLabel = typeof request.hostLabel === 'string' ? request.hostLabel.trim().slice(0, 100) : '';
        if (hostLabel !== '') body.host_label = hostLabel;

        const answer = await this.http.post<unknown>(
            this.http.path('agents.startEnrollment', { orgId: this.requireOrgId() }),
            body,
            request.signal,
            undefined,
            { anonymous: true },
        );
        const data = isObject(answer) ? answer : {};
        const enrollmentCode = text(data.enrollment_code);
        const userCode = text(data.user_code);
        const verificationUri = text(data.verification_uri);
        const keyFingerprint = text(data.key_fingerprint);
        if (!enrollmentCode || !userCode || !verificationUri || !keyFingerprint) {
            // The answer may hold the code: it is not put in the error.
            throw new LumoAuthValidationError('The answer to the enrollment request is not complete.', [
                { field: !enrollmentCode ? 'enrollment_code' : !userCode ? 'user_code' : !verificationUri ? 'verification_uri' : 'key_fingerprint' },
            ]);
        }
        const result: EnrollmentStart = {
            enrollmentCode,
            userCode,
            verificationUri,
            verificationUriComplete: text(data.verification_uri_complete) ?? verificationUri,
            keyFingerprint,
            preTicked: typeof data.pre_ticked === 'number' ? data.pre_ticked : null,
            expiresIn: typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 900,
            interval: typeof data.interval === 'number' && data.interval > 0 ? data.interval : 5,
        };
        // The code is a secret of the flow: no debug line and no JSON text shows it.
        Object.defineProperty(result, 'enrollmentCode', { value: enrollmentCode, enumerable: false });
        Object.defineProperty(result, Symbol.for('nodejs.util.inspect.custom'), {
            value: () => ({ ...result, enrollmentCode: '[redacted]' }),
            enumerable: false,
        });
        return result;
    }

    /**
     * One poll of an enrollment. Returns `status: 'pending'` while nobody
     * answered (`slowDown: true` when LumoAuth asks for a longer interval:
     * add 5 seconds), and `status: 'approved'` with the agent once. The
     * request carries no credential. LumoAuth gives the approved answer one
     * time, so store what you need before you do anything else.
     *
     * @throws LumoAuthApprovalDeniedError when the person refused (`access_denied`).
     * @throws LumoAuthApprovalTimeoutError when the code expired (`expired_token`).
     * @throws LumoAuthValidationError for an approved answer without `agent_id`, `issuer` or `token_endpoint`.
     */
    async pollEnrollment(enrollmentCode: string, options: { signal?: AbortSignal } = {}): Promise<EnrollmentPoll> {
        if (typeof enrollmentCode !== 'string' || enrollmentCode === '') {
            throw new LumoAuthValidationError('enrollmentCode is required: the code of the start answer.', [
                { field: 'enrollmentCode' },
            ]);
        }
        let answer: unknown;
        try {
            answer = await this.http.post<unknown>(
                this.http.path('agents.pollEnrollment', { orgId: this.requireOrgId() }),
                { enrollment_code: enrollmentCode },
                options?.signal,
                undefined,
                { anonymous: true },
            );
        } catch (error) {
            const code = error instanceof LumoAuthApiError && isObject(error.body) ? error.body.error : undefined;
            if (code === 'authorization_pending') return { status: 'pending', slowDown: false };
            if (code === 'slow_down') return { status: 'pending', slowDown: true };
            if (code === 'access_denied') throw new LumoAuthApprovalDeniedError('The enrollment was refused on the approval page.');
            if (code === 'expired_token') {
                throw new LumoAuthApprovalTimeoutError('The enrollment code expired before a person approved it.');
            }
            throw error;
        }
        const data = isObject(answer) ? answer : {};
        const agentId = text(data.agent_id);
        const issuer = text(data.issuer);
        const tokenEndpoint = text(data.token_endpoint);
        if (!agentId || !issuer || !tokenEndpoint) {
            throw new LumoAuthValidationError('The answer to the enrollment poll names no agent.', [
                { field: !agentId ? 'agent_id' : !issuer ? 'issuer' : 'token_endpoint' },
            ]);
        }
        return {
            status: 'approved',
            slowDown: false,
            agent: {
                agentId,
                clientId: text(data.client_id) ?? agentId,
                issuer,
                tokenEndpoint,
                keyId: text(data.key_id),
                capabilities: Array.isArray(data.capabilities) ? data.capabilities.filter((c): c is string => typeof c === 'string') : [],
                canActOnBehalfOfUsers: data.can_act_on_behalf_of_users === true,
                ownerUserId: text(data.owner_user_id),
                agentUrl: text(data.agent_url),
            },
        };
    }

    // ── Self-inspection ───────────────────────────────────────────────

    /**
     * The agent's own identity, capabilities, and workspace (`GET /agents/me`).
     * A user access token without `authz:read` gets an empty `capabilities` list.
     */
    async me(): Promise<AgentIdentity> {
        return this.http.get<AgentIdentity>(
            this.http.path('agents.me', { orgId: this.requireOrgId() }),
        );
    }

    /**
     * Ask whether this agent may run one tool on a registered MCP server.
     * The request uses the agent's own credential.
     *
     * A deny comes back as `{ allowed: false }` and does not throw. An
     * unknown or inactive server throws `LumoAuthNotFoundError`. Other errors
     * throw the usual `LumoAuth*Error` classes.
     *
     * @param serverId The registered MCP server id (e.g.
     *                 `mcp_0123456789abcdef01234567`), not the Resource URI.
     * @param tool     The tool name.
     * @throws LumoAuthValidationError before any request when `serverId` or
     *         `tool` is not valid.
     */
    async authorizeMcpTool(serverId: string, tool: string, options?: AgentCallOptions): Promise<AgentMcpToolDecision> {
        assertMcpName('serverId', serverId);
        assertMcpTool(tool);
        const http = options?.traceparent === undefined ? this.http : this.http.traced(options.traceparent);
        const path = http.path('agents.authorizeMcpTool', {
            orgId: this.requireOrgId(),
        });
        const body = await mcpDecision(() =>
            http.post<Record<string, unknown>>(path, { server_id: serverId, tool }, options?.signal),
        );
        return {
            allowed: body.allowed === true,
            agentId: typeof body.agent_id === 'string' ? body.agent_id : '',
            resource: mcpResource(body.resource, serverId, tool),
        };
    }

    /** Alias for {@link me} (Python parity: `get_current_agent`). */
    async getCurrentAgent(): Promise<AgentIdentity> {
        return this.me();
    }

    /** The agent's declared capability slugs. */
    async capabilities(): Promise<string[]> {
        const info = await this.me();
        return isObject(info) && Array.isArray(info.capabilities)
            ? info.capabilities.filter((c): c is string => typeof c === 'string')
            : [];
    }

    /**
     * The agent's budget policy (may be empty when no policy is set).
     * Read from the OIDC UserInfo endpoint, which carries `budget_policy`
     * for agent principals.
     */
    async budget(): Promise<AgentBudget> {
        const info = await this.http.get<unknown>(
            this.http.path('oauth.userinfo', { orgId: this.requireOrgId() }),
        );
        const budget = isObject(info) ? info.budget_policy : undefined;
        return (isObject(budget) ? budget : {}) as AgentBudget;
    }

    // ── Registration ──────────────────────────────────────────────────

    /**
     * Register (create or update) this agent in the organization directory.
     * Returns the registration response, including `agent_id`.
     */
    async register(req: RegisterAgentRequest): Promise<Record<string, unknown>> {
        const body: Record<string, unknown> = { name: req.name };
        if (req.clientId) body.client_id = req.clientId;
        if (req.description) body.description = req.description;
        if (req.capabilities) body.capabilities = req.capabilities;
        if (req.jwksUri) body.jwks_uri = req.jwksUri;
        return this.http.post<Record<string, unknown>>(
            this.http.path('agents.register', { orgId: this.requireOrgId() }),
            body,
        );
    }

    // ── Deprecated ────────────────────────────────────────────────────

    /**
     * @deprecated Moved to the `approvals` namespace: use
     * `approvals.require()`. Like it, this call returns only an approved
     * result and throws for every other outcome. Like it, it redeems one
     * use of the approval before it returns, unless `redeem: false` is set.
     */
    async requireApproval(req: RequireApprovalRequest): Promise<ApprovedResult> {
        this.approvalsDelegate ??= new ApprovalsModule(this.http, this.orgId);
        return this.approvalsDelegate.require(req);
    }

    // ── Internal ──────────────────────────────────────────────────────

    private requireOrgId(): string {
        if (!this.orgId && !this.http.isCustomDomain) {
            throw new LumoAuthConfigError(
                'agents requires `orgId` — pass it to the constructor: new LumoAuth({ baseUrl, orgId, token })',
            );
        }
        return this.orgId;
    }
}

/**
 * @deprecated Renamed to {@link AgentsModule}. This alias will be removed
 * before 2.0.
 */
export const AgentModule = AgentsModule;
/** @deprecated Renamed to {@link AgentsModule}. */
export type AgentModule = AgentsModule;
