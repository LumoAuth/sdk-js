import {
    HttpClient,
    AgentsModule,
    ApprovalsModule,
    DelegationModule,
    JitModule,
    McpModule,
    LumoAuthApiError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthAddress,
    errorFromBodyCode,
    retryAfterSeconds,
    fetchWithDpop,
    type DpopProofProvider,
    type DelegationApplication,
    type AgentAskResult,
    type AgentCallOptions,
    type AgentIdentity,
    type AgentBudget,
    type AgentMcpToolDecision,
    type UsageReport,
    type UsageReportResult,
} from '@lumoauth/shared';
import { CLIENT_ASSERTION_TYPE, ClientAssertionSigner } from './client-assertion';
import { anyCapabilityCovers } from './capabilities';
import { TokenVault, type ConnectionToken, type ConnectionTokenOptions, type VaultConnection } from './vault';

// ─── Types ────────────────────────────────────────────────────────────

export interface LumoAgentOptions {
    /**
     * LumoAuth instance URL. Defaults to `process.env.LUMOAUTH_URL` or
     * `https://app.lumoauth.dev`.
     */
    baseUrl?: string;
    /**
     * The organization's custom domain: a host name or an `https://` origin,
     * for example `auth.acme.com`. Defaults to
     * `process.env.LUMOAUTH_CUSTOM_DOMAIN`. When set, every request goes to
     * it, `baseUrl` is not used, no path carries the `/orgs/{orgId}`
     * segment, and `orgId` is not needed.
     */
    customDomain?: string;
    /** Organization slug. Defaults to `process.env.LUMOAUTH_ORG_ID`. Not needed with `customDomain`. */
    orgId?: string;
    /** OAuth client ID. Defaults to `process.env.AGENT_CLIENT_ID`. */
    clientId?: string;
    /** OAuth client secret. Defaults to `process.env.AGENT_CLIENT_SECRET`. */
    clientSecret?: string;
    /**
     * For an agent registered with the **Private key JWT** identity type: a
     * `ClientAssertionSigner`, or the PEM private key. The agent then signs a
     * client assertion (RFC 7523) for every token request and needs no
     * `clientSecret`. Defaults to `process.env.AGENT_PRIVATE_KEY` (PEM).
     */
    privateKey?: ClientAssertionSigner | string;
    /** `kid` of the registered public key, used with a PEM `privateKey`. Defaults to `process.env.AGENT_KEY_ID`. */
    keyId?: string;
    /**
     * The organization's issuer identifier, the assertion's `aud`. Defaults to
     * `{baseUrl}/orgs/{orgId}/api/v1`, or to the bare domain with
     * `customDomain`.
     */
    issuer?: string;
    /** Scopes to request. When omitted the server grants the agent's defaults. */
    scopes?: string[];
    /**
     * The application that a person consents to before the agent acts for
     * them (`delegation.buildConsentUrl()` / `handleConsentCallback()`): its
     * client ID, its secret when confidential, and a registered redirect URI.
     * Never the agent's own ID. Also needed by `delegation.revoke()` to end
     * the grant at LumoAuth.
     */
    application?: DelegationApplication;
    /** A registered redirect URI of `application`, when `application.redirectUri` is not set. */
    redirectUri?: string;
    /** Custom fetch implementation. */
    fetch?: typeof globalThis.fetch;
    /** Request timeout in milliseconds. Default: 30 000 ms. */
    timeout?: number;
    /**
     * DPoP proof signer (RFC 9449), e.g. `DpopProofSigner.generate()`. When
     * set, the client-credentials token and every exchanged token (MCP,
     * delegation) are sender-constrained to its key, and every request
     * carries `Authorization: DPoP <token>` plus a proof. Needed for MCP
     * servers registered with "Require DPoP".
     */
    dpop?: DpopProofProvider;
}

interface TokenState {
    accessToken: string;
    /** `DPoP` or `Bearer`, as the token endpoint reported it. */
    tokenType: string;
    /** Epoch ms after which we refresh (real expiry minus the safety buffer). */
    refreshAt: number;
    scopes: string[];
}

function envVar(name: string): string | undefined {
    return typeof process !== 'undefined' && process.env ? process.env[name] : undefined;
}

/** Safety margin (ms) subtracted from `expires_in` so we refresh early. */
const TOKEN_REFRESH_BUFFER_MS = 60_000;

// ─── LumoAgent ────────────────────────────────────────────────────────

/**
 * High-level agent client — the Node.js counterpart of the Python SDK's
 * `LumoAuthAgent`.
 *
 * Handles the full agent lifecycle:
 * - OAuth 2.0 client-credentials authentication with transparent refresh
 *   (60 s safety buffer)
 * - Preflight capability checks (`ask` / `isAllowed`)
 * - Self-inspection (`getCurrentAgent`, `capabilities`, `budget`)
 * - `jit`, `delegation`, `approvals`, and `mcp` namespaces
 *
 * For the AAuth protocol (cryptographic agent identity, RFC 9421 message
 * signing) use {@link AAuthClient} from this same package.
 *
 * @example
 * ```ts
 * import { LumoAgent } from '@lumoauth/agent';
 *
 * const agent = new LumoAgent(); // reads env vars by default
 * if (await agent.isAllowed('document:read', { id: 'doc_99' })) {
 *   // ... do the thing
 * }
 *
 * const approval = await agent.approvals.require({
 *   taskId: 'wire-001',
 *   reason: 'Wire $4,500 to vendor INV-7741',
 *   impact: 'high',
 *   onBehalfOf: 'ada@acme.com',
 * });
 * ```
 */
export class LumoAgent {
    /** The origin of every request: the custom domain when one is set, otherwise the LumoAuth host. */
    readonly baseUrl: string;
    readonly orgId: string;
    /** Where the organization is served: the platform host, or its custom domain. */
    readonly address: LumoAuthAddress;
    readonly clientId: string;

    /** Agent identity — ask/isAllowed, self-inspection, registration. */
    readonly agents: AgentsModule;
    /** Just-in-Time permissions — ephemeral tasks and scoped tokens. */
    readonly jit: JitModule;
    /** Chain of Agency — RFC 8693 delegation and nested agent chains. */
    readonly delegation: DelegationModule;
    /** Push-approval-for-agent-actions. */
    readonly approvals: ApprovalsModule;
    /** MCP servers: token exchange and per-tool checks (`authorizeTool`). */
    readonly mcp: McpModule;

    private readonly clientSecret: string;
    private readonly assertionSigner: ClientAssertionSigner | undefined;
    private readonly issuer: string | undefined;
    private readonly scopes: string[] | undefined;
    private readonly fetchFn: typeof globalThis.fetch;
    private readonly dpop: DpopProofProvider | undefined;
    private token: TokenState | null = null;
    private refreshPromise: Promise<string> | null = null;
    /** The token vault, on the agent's own token. */
    private readonly vault: TokenVault;

    constructor(options: LumoAgentOptions = {}) {
        // Checks the custom domain now. A custom domain wins over the base URL.
        this.address = new LumoAuthAddress({
            baseUrl: options.baseUrl ?? envVar('LUMOAUTH_URL') ?? 'https://app.lumoauth.dev',
            orgId: options.orgId ?? envVar('LUMOAUTH_ORG_ID') ?? '',
            customDomain: options.customDomain ?? envVar('LUMOAUTH_CUSTOM_DOMAIN'),
        });
        this.baseUrl = this.address.baseUrl;
        this.orgId = this.address.orgId;
        const customDomain = this.address.customDomain;
        this.clientId = options.clientId ?? envVar('AGENT_CLIENT_ID') ?? '';
        const privateKey = options.privateKey ?? envVar('AGENT_PRIVATE_KEY');
        const keyId = options.keyId ?? envVar('AGENT_KEY_ID');
        this.assertionSigner =
            privateKey === undefined || privateKey === ''
                ? undefined
                : privateKey instanceof ClientAssertionSigner
                  ? privateKey
                  : ClientAssertionSigner.fromPem(privateKey, { keyId });
        // A private key JWT agent has no secret; an AGENT_CLIENT_SECRET left
        // in the environment must not become a second method.
        this.clientSecret = options.clientSecret ?? (this.assertionSigner ? '' : envVar('AGENT_CLIENT_SECRET') ?? '');
        this.issuer = options.issuer;
        this.scopes = options.scopes;
        this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
        this.dpop = options.dpop;

        if (!this.clientId || (!this.clientSecret && !this.assertionSigner)) {
            throw new LumoAuthConfigError(
                'Agent credentials required. Set AGENT_CLIENT_ID and AGENT_CLIENT_SECRET ' +
                    '(or AGENT_PRIVATE_KEY for a private key JWT agent), or pass clientId with ' +
                    'clientSecret or privateKey to the constructor.',
            );
        }
        if (this.clientSecret && this.assertionSigner) {
            throw new LumoAuthConfigError(
                'Pass clientSecret or privateKey, not both: an agent authenticates with one method.',
            );
        }

        const tokenProvider = () => this.getAccessToken();
        const http = new HttpClient({
            baseUrl: this.baseUrl,
            customDomain,
            orgId: this.orgId,
            token: tokenProvider,
            timeout: options.timeout,
            fetch: options.fetch,
            dpop: this.dpop,
        });

        this.agents = new AgentsModule(http, this.orgId);
        this.vault = new TokenVault(http);
        this.jit = new JitModule(http, this.orgId);
        this.approvals = new ApprovalsModule(http, this.orgId);
        this.mcp = new McpModule({
            baseUrl: this.baseUrl,
            customDomain,
            orgId: this.orgId,
            token: tokenProvider,
            fetch: options.fetch,
            http,
            dpop: this.dpop,
        });
        this.delegation = new DelegationModule({
            baseUrl: this.baseUrl,
            customDomain,
            orgId: this.orgId,
            clientId: this.clientId,
            clientSecret: this.clientSecret,
            redirectUri: options.redirectUri,
            application: options.application,
            agentToken: tokenProvider,
            fetch: options.fetch,
            dpop: this.dpop,
        });
    }

    // ── Authentication ────────────────────────────────────────────────

    /**
     * Authenticate with the client-credentials flow. Called automatically
     * by every API method — invoke it directly only to fail fast at
     * startup or to request non-default scopes.
     */
    async authenticate(scopes?: string[]): Promise<string> {
        const requested = scopes ?? this.scopes;
        this.requireOrgId();
        const url = this.address.url('oauth.token');
        // Built for every attempt: a retry after `use_dpop_nonce` signs a new
        // client assertion, because the server used up the first one's jti.
        const init = (): RequestInit => {
            const form: Record<string, string> = {
                grant_type: 'client_credentials',
                client_id: this.clientId,
            };
            if (this.assertionSigner) {
                form.client_assertion_type = CLIENT_ASSERTION_TYPE;
                form.client_assertion = this.createClientAssertion();
            } else {
                form.client_secret = this.clientSecret;
            }
            if (requested?.length) form.scope = requested.join(' ');
            return {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams(form),
            };
        };
        let res: Response;
        try {
            // With a DPoP signer the proof binds the new token to our key; a
            // `use_dpop_nonce` answer is retried once with the server's nonce.
            res = this.dpop
                ? await fetchWithDpop(this.fetchFn, url, init, this.dpop)
                : await this.fetchFn(url, init());
        } catch (error) {
            throw new LumoAuthNetworkError(
                `Agent authentication failed: ${error instanceof Error ? error.message : String(error)}`,
                error,
            );
        }

        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok || typeof body.access_token !== 'string') {
            const message =
                typeof body.error_description === 'string'
                    ? body.error_description
                    : `Agent authentication failed (HTTP ${res.status})`;
            // The grant consumes the agent budget: a spent one is a 429
            // `budget_exceeded`, raised as LumoAuthBudgetExceededError. A
            // refused credential (`invalid_client`) is the authentication error.
            throw (
                errorFromBodyCode(res.status, body, message, retryAfterSeconds(res.headers)) ??
                new LumoAuthApiError(
                    message,
                    typeof body.error === 'string' ? body.error : 'AUTHENTICATION_ERROR',
                    res.status,
                    body,
                )
            );
        }

        const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3600;
        this.token = {
            accessToken: body.access_token,
            tokenType: typeof body.token_type === 'string' ? body.token_type : 'Bearer',
            refreshAt: Date.now() + expiresIn * 1000 - TOKEN_REFRESH_BUFFER_MS,
            scopes: typeof body.scope === 'string' ? body.scope.split(' ').filter(Boolean) : [],
        };
        return this.token.accessToken;
    }

    /**
     * `token_type` of the last successful authentication: `DPoP` when the
     * token is sender-constrained, otherwise `Bearer`; `null` before the
     * first sign-in. Present the token with that `Authorization` scheme.
     */
    get tokenType(): string | null {
        return this.token?.tokenType ?? null;
    }

    /**
     * A new `private_key_jwt` client assertion for this agent (single-use),
     * addressed to `issuer`, or to the organization's issuer:
     * `{baseUrl}/orgs/{orgId}/api/v1`, or the bare custom domain.
     */
    createClientAssertion(): string {
        if (!this.assertionSigner) {
            throw new LumoAuthConfigError('This agent signs no client assertions: create it with privateKey.');
        }
        if (!this.issuer) this.requireOrgId();
        const audience = this.issuer ?? this.address.issuer;
        return this.assertionSigner.create(this.clientId, audience);
    }

    /** The client assertion signer this agent was configured with, if any. */
    get clientAssertionSigner(): ClientAssertionSigner | undefined {
        return this.assertionSigner;
    }

    /** The DPoP proof signer this agent was configured with, if any. */
    get dpopSigner(): DpopProofProvider | undefined {
        return this.dpop;
    }

    /**
     * The current access token, re-authenticating transparently when it is
     * missing or within 60 s of expiry. Concurrent callers share one
     * in-flight token request.
     */
    async getAccessToken(): Promise<string> {
        if (this.token && Date.now() < this.token.refreshAt) {
            return this.token.accessToken;
        }
        this.refreshPromise ??= this.authenticate(
            this.token?.scopes.length ? this.token.scopes : undefined,
        ).finally(() => {
            this.refreshPromise = null;
        });
        return this.refreshPromise;
    }

    /** Scopes granted by the last successful authentication. */
    get tokenScopes(): string[] {
        return this.token ? [...this.token.scopes] : [];
    }

    // ── Ask API & self-inspection (delegates to `agents`) ─────────────

    /**
     * Preflight check: is the agent authorised to perform `action`?
     * `options.traceparent` (a W3C trace context header) puts the caller's
     * trace ID on the audit entries of the decision.
     */
    async ask(action: string, context?: Record<string, unknown>, options?: AgentCallOptions): Promise<AgentAskResult> {
        return this.agents.ask(action, context, options);
    }

    /** Convenience wrapper: `true` when `action` is allowed. */
    async isAllowed(action: string, context?: Record<string, unknown>, options?: AgentCallOptions): Promise<boolean> {
        return this.agents.isAllowed(action, context, options);
    }

    /**
     * May this agent run `tool` on the registered MCP server `serverId`?
     * A deny returns `{ allowed: false }` and does not throw.
     */
    async authorizeMcpTool(serverId: string, tool: string, options?: AgentCallOptions): Promise<AgentMcpToolDecision> {
        return this.agents.authorizeMcpTool(serverId, tool, options);
    }

    /** The agent's own identity, capabilities, and workspace. */
    async getCurrentAgent(): Promise<AgentIdentity> {
        return this.agents.me();
    }

    /** The agent's declared capability slugs. */
    async capabilities(): Promise<string[]> {
        return this.agents.capabilities();
    }

    /**
     * Whether the agent holds a capability. Names match as on the server:
     * `'Web.Search'` matches the held `web:search`, and a held `web:*`
     * covers it (see `capabilityCovers()`). It reads `agents/me` on each
     * call and checks only the agent's registered capabilities; the Ask API
     * (`ask()` / `isAllowed()`) also applies your policies and the token's
     * scope.
     */
    async hasCapability(capability: string): Promise<boolean> {
        return anyCapabilityCovers(await this.capabilities(), capability);
    }

    /** The agent's budget policy (empty object when no policy is set). */
    async budget(): Promise<AgentBudget> {
        return this.agents.budget();
    }

    /**
     * Report the model tokens and cost that the agent just used, for example
     * the `usage` that the model provider returned. LumoAuth does not see
     * model calls, so token and cost limits count only reported usage. The
     * result's `budget.exhausted` says whether the next metered call (Ask,
     * token or JIT request) will get 429.
     *
     * ```ts
     * const resp = await llm.chat(...);
     * const { budget } = await agent.reportUsage({ tokens: resp.usage.total_tokens, costUsd: 0.0042 });
     * if (budget.exhausted) throw new Error('budget spent');
     * ```
     */
    async reportUsage(report: UsageReport): Promise<UsageReportResult> {
        return this.agents.reportUsage(report);
    }

    // ── Token vault ───────────────────────────────────────────────────

    /**
     * The outbound connections (token vault) that this agent may use, with
     * their grant status. No secret is in the answer.
     */
    async listConnections(): Promise<VaultConnection[]> {
        this.requireOrgId();
        return this.vault.listConnections();
    }

    /**
     * A live third-party access token of a vault connection, for one call to
     * the provider. Pass `userId` (ID or email) for a user-delegated
     * connection; the user must have allowed this agent on their grant.
     * Never log the token. The server's reason for a refusal is in
     * `err.body.error`, for example `grant_not_found` (404) or
     * `agent_not_allowed` (403).
     *
     * ```ts
     * const { accessToken } = await agent.getConnectionToken('conn_1f3a…', { userId: 'ada@acme.com' });
     * await fetch('https://www.googleapis.com/drive/v3/files', { headers: { Authorization: `Bearer ${accessToken}` } });
     * ```
     */
    async getConnectionToken(connectionId: string, options: ConnectionTokenOptions = {}): Promise<ConnectionToken> {
        this.requireOrgId();
        return this.vault.getConnectionToken(connectionId, options);
    }

    // ── Internal ──────────────────────────────────────────────────────

    /** Org-scoped routes need the slug, or a custom domain. */
    private requireOrgId(): void {
        if (!this.address.hasOrganization) {
            throw new LumoAuthConfigError(
                'orgId is required — pass it to the LumoAgent constructor or set LUMOAUTH_ORG_ID.',
            );
        }
    }
}
