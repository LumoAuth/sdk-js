import {
    assertCredential,
    assertCredentialGiven,
    boundedFetch,
    HttpClient,
    AgentsModule,
    ApprovalsModule,
    AuthModule,
    DelegationModule,
    TOKEN_TYPES,
    JitModule,
    McpModule,
    LumoAuthApiError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthValidationError,
    LumoAuthAddress,
    DPOP_SCHEME,
    errorFromBodyCode,
    retryAfterSeconds,
    fetchWithDpop,
    authorizedFetch,
    traceFetch,
    pinTrace,
    readEnv,
    envFlag,
    pollTokenEndpoint,
    oauthErrorFromResponse,
    readJsonBody,
    UsageTracker,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    type TraceparentProvider,
    type ToolCallReceipt,
    type TransactionToken,
    type RequestTransactionTokenOptions,
    type ClientAuthentication,
    type AuthorizationDetail,
    type EnrollmentCapability,
    type EnrollmentCodeInfo,
    type DpopProofProvider,
    type RedeemWorkloadGrantOptions,
    type RequestWorkloadGrantOptions,
    type TokenResponse,
    type WorkloadGrant,
    type DelegationApplication,
    type AgentAskResult,
    type AgentCallOptions,
    type AgentIdentity,
    type AgentBudget,
    type AgentMcpToolDecision,
    type UsageReport,
    type UsageReportResult,
    INSPECT,
    debugText,
} from '@lumoauth/shared';
import { CLIENT_ASSERTION_TYPE, ClientAssertionSigner } from './client-assertion';
import { anyCapabilityCovers } from './capabilities';
import { TokenVault, type ConnectionToken, type ConnectionTokenOptions, type VaultConnection } from './vault';
import { DpopProofSigner } from './dpop';
import {
    enrollmentHome,
    enrollmentPaths,
    enrollmentProfile,
    findStoredEnrollments,
    keyFingerprint,
    newEnrollmentKey,
    readStoredEnrollment,
    writeStoredEnrollment,
    type LoadedEnrollment,
    type StoredEnrollment,
} from './enrollment';
import { hostname } from 'node:os';
import { basename } from 'node:path';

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
    /** OAuth client ID. Defaults to `process.env.LUMOAUTH_AGENT_CLIENT_ID`. An enrolled agent needs none. */
    clientId?: string;
    /** OAuth client secret. Defaults to `process.env.LUMOAUTH_AGENT_CLIENT_SECRET`. */
    clientSecret?: string;
    /**
     * For an agent registered with the **Private key JWT** identity type: a
     * `ClientAssertionSigner`, or the PEM private key. The agent then signs a
     * client assertion (RFC 7523) for every token request and needs no
     * `clientSecret`. Defaults to `process.env.LUMOAUTH_AGENT_PRIVATE_KEY` (PEM).
     */
    privateKey?: ClientAssertionSigner | string;
    /** `kid` of the registered public key, used with a PEM `privateKey`. Defaults to `process.env.LUMOAUTH_AGENT_KEY_ID`. */
    keyId?: string;
    /**
     * For an agent of the **API key** identity type: its key (`agk_…`). It
     * is the credential of every request, so the agent makes no token
     * request. Defaults to `process.env.LUMOAUTH_AGENT_API_KEY`.
     */
    apiKey?: string;
    /**
     * The name of the stored enrollment to load when no credential is set
     * (see `LumoAgent.enroll()`). Defaults to
     * `process.env.LUMOAUTH_AGENT_PROFILE`, else `default`.
     */
    profile?: string;
    /**
     * The directory of LumoAuth's files on this machine, where enrollments
     * are stored. Defaults to `process.env.LUMOAUTH_HOME`, else `.lumoauth`
     * in the user's home directory.
     */
    home?: string;
    /**
     * Returns the W3C `traceparent` of the caller's current work, for
     * example from your own tracing library. Every request to LumoAuth
     * carries a `traceparent` header: the value of this function, else the
     * current OpenTelemetry span, else a new trace. LumoAuth writes the
     * trace ID into its audit entries.
     */
    traceparentProvider?: TraceparentProvider;
    /**
     * Switch on usage tracking: `trackUsage()` then adds up model tokens
     * and cost, and the agent reports the total to LumoAuth from time to
     * time. Off by default; `LUMOAUTH_REPORT_USAGE=1` switches it on too.
     */
    reportUsage?: boolean;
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

/** Carries the enrollment that `LumoAgent.enroll()` has just loaded or stored to the constructor. */
const ENROLLMENT = Symbol('lumoauth.enrollment');

/** A JWT in compact form: three base64url parts, joined by dots. */
const COMPACT_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** The options of {@link LumoAgent.tokenForUser}. */
export interface TokenForUserOptions {
    /** The JWT that your identity provider issued for the signed-in user. */
    subjectToken: string;
    /** The scopes for the token: one space-separated string, or a list. Without it LumoAuth decides. */
    scope?: string | readonly string[];
    /** The one API that the token is for (RFC 8707), for example the address of an MCP server. */
    resource?: string;
}

/** The options of {@link LumoAgent.enroll}. */
export interface EnrollOptions
    extends Omit<LumoAgentOptions, 'clientId' | 'clientSecret' | 'privateKey' | 'keyId' | 'apiKey' | 'issuer'> {
    /**
     * What the agent asks for, written `<resource>:<action>`: scopes, or
     * objects with a risk, a label and the tick. The approver sees the list
     * and can take entries out.
     */
    capabilities: ReadonlyArray<string | EnrollmentCapability>;
    /** The agent's name on the approval page. Default: `<program name> on <machine name>`. */
    name?: string;
    /** `other` (default), or the product that the agent runs in. */
    host?: 'other' | 'openclaw' | 'hermes';
    /** The machine's name on the approval page. Default: the machine name. */
    hostLabel?: string;
    /** Ask that the agent may act on behalf of users. Default `false`. */
    delegation?: boolean;
    /** Enroll again and replace the stored enrollment. Without it, a stored enrollment is loaded and nothing is asked. */
    replace?: boolean;
    /**
     * Called once with what the person needs: the link, the code and the
     * fingerprint of this machine's key. Without it, the three lines are
     * written to standard error.
     */
    onCode?: (info: EnrollmentCodeInfo) => void | Promise<void>;
    /** Abort the wait for the approval. */
    signal?: AbortSignal;
    /** @internal The clock of the wait. For tests. */
    clock?: { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> };
}

/** The input of {@link LumoAgent.startUserAuthorization}. */
export interface UserAuthorizationRequest {
    /** The user: their email address or username. Give this or `idTokenHint`, not both. */
    loginHint?: string;
    /** The user: an ID token that LumoAuth issued for them. */
    idTokenHint?: string;
    /** What the agent asks for: one RFC 9396 object with a `type`. */
    authorizationDetails: AuthorizationDetail | readonly AuthorizationDetail[];
    /** A short text that the user sees on the prompt, at most 255 characters. */
    bindingMessage?: string;
    /** Seconds that the request may wait for an answer. */
    requestedExpiry?: number;
    /** Seconds that the issued token should live. */
    requestedTtl?: number;
    /** Abort the request. */
    signal?: AbortSignal;
}

/** A started request: poll with `authReqId`. */
export interface UserAuthorization {
    /** The ID of the request. It works for one token answer. */
    authReqId: string;
    /** Seconds until the request expires (300 when LumoAuth names none). */
    expiresIn: number;
    /** Seconds to wait between two polls (5 when LumoAuth names none). */
    interval: number;
}

/**
 * The token that LumoAuth issued after the user approved. `accessToken` is
 * a short-lived JIT token for the approved details. There is no refresh
 * token. Node's `console.log` shows the token as `[redacted]`.
 */
export interface UserAuthorizationToken {
    accessToken: string;
    tokenType: string;
    expiresIn: number | null;
    /** The details that were approved. */
    authorizationDetails: AuthorizationDetail[];
    jitRequestId: string | null;
    taskId: string | null;
}

/** The answer of one {@link LumoAgent.pollUserAuthorization} call. */
export type UserAuthorizationPoll =
    | { status: 'pending'; slowDown: boolean; description: string | null; token?: undefined }
    | { status: 'approved'; slowDown: false; description: null; token: UserAuthorizationToken };

/** Options of {@link LumoAgent.requireUserAuthorization}. */
export interface RequireUserAuthorizationOptions {
    /** Called after each "not yet" answer, with LumoAuth's text: whether the request waits for the user or for a reviewer. */
    onPending?: (state: { slowDown: boolean; description?: string }) => void;
    /** @internal For tests. */
    now?: () => number;
    /** @internal For tests. */
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const CIBA_GRANT = 'urn:openid:params:grant-type:ciba';

function userAuthorizationToken(body: Record<string, unknown>): UserAuthorizationToken {
    const token: UserAuthorizationToken = {
        accessToken: body.access_token as string,
        tokenType: typeof body.token_type === 'string' ? body.token_type : 'Bearer',
        expiresIn: typeof body.expires_in === 'number' ? body.expires_in : null,
        authorizationDetails: Array.isArray(body.authorization_details) ? (body.authorization_details as AuthorizationDetail[]) : [],
        jitRequestId: typeof body.jit_request_id === 'string' ? body.jit_request_id : null,
        taskId: typeof body.task_id === 'string' ? body.task_id : null,
    };
    Object.defineProperty(token, Symbol.for('nodejs.util.inspect.custom'), {
        value: () => ({ ...token, accessToken: '[redacted]' }),
        enumerable: false,
    });
    return token;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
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
 * const agent = new LumoAgent(); // reads the environment, or the stored enrollment
 * if (await agent.isAllowed('document:read', { id: 'doc_99' })) {
 *   // ... do the thing
 * }
 *
 * // Returns only for an approval. A denial and a timeout throw.
 * await agent.approvals.require({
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
    /** The key of an API-key agent (`agk_…`), or an empty string. */
    private readonly apiKey: string;
    /** Why no token can be requested: no credential and no stored enrollment. Thrown by the first call that needs a token. */
    private readonly missingCredential: string | undefined;
    private readonly issuer: string | undefined;
    private readonly scopes: string[] | undefined;
    private readonly fetchFn: typeof globalThis.fetch;
    /** `fetchFn` for the requests to LumoAuth whose answer the SDK reads: with limits of size and time. */
    private readonly readFetch: typeof globalThis.fetch;
    private readonly dpop: DpopProofProvider | undefined;
    private token: TokenState | null = null;
    private refreshPromise: Promise<string> | null = null;
    /** The token vault, on the agent's own token. */
    private readonly vault: TokenVault;
    /** The token endpoint calls of grants and transaction tokens. It holds no credential of its own. */
    private readonly grants: AuthModule;
    /** Model usage that `trackUsage()` adds up. */
    private readonly usage: UsageTracker<UsageReportResult>;
    private readonly stored: StoredEnrollment | undefined;

    constructor(options: LumoAgentOptions = {}) {
        // One credential. An explicit option wins over the environment, and
        // a private key or a secret wins over an API key of the environment.
        const fromEnroll = (options as { [ENROLLMENT]?: LoadedEnrollment })[ENROLLMENT];
        // An option that is there and empty is an error: the environment or a
        // stored enrollment would sign in as another agent.
        assertCredentialGiven(options.clientSecret, 'clientSecret');
        assertCredentialGiven(options.privateKey, 'privateKey');
        assertCredentialGiven(options.apiKey, 'apiKey');
        const privateKey = fromEnroll ? undefined : options.privateKey ?? readEnv('LUMOAUTH_AGENT_PRIVATE_KEY', 'AGENT_PRIVATE_KEY');
        const keyId = options.keyId ?? readEnv('LUMOAUTH_AGENT_KEY_ID', 'AGENT_KEY_ID');
        let signer: ClientAssertionSigner | undefined;
        if (privateKey instanceof ClientAssertionSigner) {
            signer = privateKey;
        } else if (privateKey !== undefined && privateKey !== '') {
            try {
                signer = ClientAssertionSigner.fromPem(privateKey, { keyId });
            } catch {
                // A parser's message can quote its input: the key is not put in the error.
                throw new LumoAuthConfigError('The agent private key is not a PEM private key (privateKey or LUMOAUTH_AGENT_PRIVATE_KEY).');
            }
        }
        // A private key JWT agent has no secret; a secret left in the
        // environment must not become a second method.
        const clientSecret = fromEnroll
            ? ''
            : options.clientSecret ?? (signer || options.apiKey ? '' : readEnv('LUMOAUTH_AGENT_CLIENT_SECRET', 'AGENT_CLIENT_SECRET') ?? '');
        const apiKey = fromEnroll ? '' : options.apiKey ?? (signer || clientSecret ? '' : readEnv('LUMOAUTH_AGENT_API_KEY') ?? '');
        if ([Boolean(clientSecret), Boolean(signer), Boolean(apiKey)].filter(Boolean).length > 1) {
            throw new LumoAuthConfigError(
                'Pass one of clientSecret, privateKey and apiKey: an agent authenticates with one method.',
            );
        }
        assertCredential(clientSecret, 'clientSecret (LUMOAUTH_AGENT_CLIENT_SECRET)');
        // The value is in neither message: a key of another kind is a secret too.
        if (apiKey !== '' && (typeof apiKey !== 'string' || !/^agk_[\x21-\x7e]+$/.test(apiKey))) {
            throw new LumoAuthConfigError(
                'apiKey (LUMOAUTH_AGENT_API_KEY) must be an agent API key, which starts with agk_. ' +
                    'An organization API key (lmk_) belongs in new LumoAuthBackend({ secretKey }).',
            );
        }
        if (apiKey && options.dpop) {
            throw new LumoAuthConfigError(
                'An agent with an API key cannot use DPoP: the key is the credential of every request, and no proof goes with it. ' +
                    'Remove dpop, or give the agent a private key or an enrollment.',
            );
        }

        const configuredBaseUrl = options.baseUrl ?? readEnv('LUMOAUTH_URL');
        let baseUrl = configuredBaseUrl ?? 'https://app.lumoauth.dev';
        let orgId = options.orgId ?? readEnv('LUMOAUTH_ORG_ID', 'LUMO_ORG_ID') ?? '';
        let customDomain = options.customDomain ?? readEnv('LUMOAUTH_CUSTOM_DOMAIN');
        // enroll() returns the enrolled agent: a client ID left in the
        // environment for another agent is not compared with it.
        let clientId = options.clientId ?? (fromEnroll ? '' : readEnv('LUMOAUTH_AGENT_CLIENT_ID', 'AGENT_CLIENT_ID') ?? '');
        let dpop = options.dpop;
        let issuer = options.issuer;

        // No credential: the stored enrollment of this machine, when there is one.
        let enrollment: LoadedEnrollment | null = fromEnroll ?? null;
        let missing: string | undefined;
        if (!enrollment && !clientSecret && !signer && !apiKey) {
            const store = { profile: options.profile, home: options.home };
            const profile = enrollmentProfile(options.profile);
            if (orgId || (customDomain !== undefined && customDomain !== '')) {
                enrollment = readStoredEnrollment(enrollmentPaths({ baseUrl, orgId, customDomain }, store));
            } else {
                const found = findStoredEnrollments({ ...store, baseUrl: configuredBaseUrl });
                if (found.length > 1) {
                    throw new LumoAuthConfigError(
                        `More than one enrollment is stored for the profile "${profile}": ${found.map((f) => f.json).join(', ')}. ` +
                            'Set LUMOAUTH_ORG_ID (or pass orgId) to choose the organization.',
                    );
                }
                enrollment = found.length === 1 ? readStoredEnrollment(found[0]) : null;
                if (enrollment) {
                    baseUrl = enrollment.record.base_url;
                    orgId = enrollment.record.org_id ?? '';
                    customDomain = enrollment.record.custom_domain ?? undefined;
                }
            }
            if (!enrollment) {
                missing =
                    'This agent has no credential. Looked for: clientSecret (LUMOAUTH_AGENT_CLIENT_SECRET), ' +
                    'privateKey (LUMOAUTH_AGENT_PRIVATE_KEY), apiKey (LUMOAUTH_AGENT_API_KEY), and an enrollment ' +
                    `stored for the profile "${profile}" in ${enrollmentHome(options.home)}. ` +
                    'Enroll this machine once with `await LumoAgent.enroll({ capabilities: [...] })`: a person approves ' +
                    'a code in the portal, and no secret goes into an environment file.';
            }
        }
        if (enrollment) {
            const record = enrollment.record;
            if (clientId && clientId !== record.agent_id && clientId !== record.client_id) {
                throw new LumoAuthConfigError(
                    `The configured client ID is not the agent of the stored enrollment ${enrollment.paths.json}. ` +
                        'Remove clientId (LUMOAUTH_AGENT_CLIENT_ID), or choose another profile.',
                );
            }
            clientId = record.agent_id;
            signer = enrollment.signer;
            issuer ??= record.issuer;
            // LumoAuth issues DPoP-bound tokens only to an enrolled agent. The
            // proof key is made for this process and is never stored.
            dpop ??= DpopProofSigner.generate('ES256');
        }

        // Checks the custom domain now. A custom domain wins over the base URL.
        this.address = new LumoAuthAddress({ baseUrl, orgId, customDomain });
        this.baseUrl = this.address.baseUrl;
        this.orgId = this.address.orgId;
        const address = { baseUrl: this.baseUrl, customDomain: this.address.customDomain, orgId: this.orgId };
        this.clientId = clientId;
        this.assertionSigner = signer;
        this.clientSecret = clientSecret;
        this.apiKey = apiKey;
        // Not enumerable: a spread and `Object.entries()` of the client hold
        // no secret, no key and no token, like its JSON and debug forms.
        for (const name of ['clientSecret', 'apiKey', 'token', 'refreshPromise']) {
            const value = (this as unknown as Record<string, unknown>)[name];
            Object.defineProperty(this, name, { value, enumerable: false, writable: true, configurable: true });
        }
        this.missingCredential = missing;
        this.stored = enrollment?.record;
        this.issuer = issuer;
        this.scopes = options.scopes;
        // The one place where this client adds `traceparent`: every module
        // below sends its requests through this fetch. A request to another
        // server (the token endpoint of a workload grant) gets none.
        this.fetchFn = traceFetch(options.fetch, {
            traceparentProvider: options.traceparentProvider,
            origin: this.baseUrl,
        });
        this.readFetch = boundedFetch(this.fetchFn);
        this.dpop = dpop;

        if (!clientId && (clientSecret || signer)) {
            throw new LumoAuthConfigError(
                'The agent client ID is missing. Set LUMOAUTH_AGENT_CLIENT_ID, or pass clientId to the constructor.',
            );
        }

        // Two sources. The HTTP client sends its credential to LumoAuth's own
        // origin only, so it may carry an API key. A token that becomes a
        // subject or an actor token, or that the caller sends to another
        // server, is an access token and never the key.
        const credential = () => this.lumoAuthCredential();
        const mcpToken = () => this.accessTokenFor('an MCP token (mcp.getToken)');
        const actorToken = () => this.accessTokenFor('token exchange (delegation)');
        const http = new HttpClient({
            ...address,
            token: credential,
            timeout: options.timeout,
            fetch: this.fetchFn,
            dpop: this.dpop,
        });

        this.agents = new AgentsModule(http, this.orgId);
        this.vault = new TokenVault(http);
        this.grants = new AuthModule({ ...address, clientId: apiKey || this.clientId, fetch: this.fetchFn });
        this.jit = new JitModule(http, this.orgId);
        this.approvals = new ApprovalsModule(http, this.orgId);
        this.mcp = new McpModule({ ...address, token: mcpToken, fetch: this.fetchFn, http, dpop: this.dpop });
        this.delegation = new DelegationModule({
            ...address,
            clientId: this.clientId,
            clientSecret: this.clientSecret || undefined,
            redirectUri: options.redirectUri,
            application: options.application,
            agentToken: actorToken,
            fetch: this.fetchFn,
            dpop: this.dpop,
        });
        this.usage = new UsageTracker<UsageReportResult>({
            enabled: options.reportUsage ?? envFlag('LUMOAUTH_REPORT_USAGE'),
            report: (usage) => this.agents.reportUsage(usage),
        });
    }

    // ── Enrollment by code ────────────────────────────────────────────

    /**
     * What `console.log(agent)` and `JSON.stringify(agent)` show: where the
     * agent signs in and how, and never a secret, a key or a token.
     */
    toJSON(): Record<string, unknown> {
        return {
            baseUrl: this.baseUrl,
            orgId: this.orgId,
            clientId: this.clientId,
            authentication: this.apiKey
                ? 'api_key'
                : this.stored
                  ? 'enrollment'
                  : this.assertionSigner
                    ? 'private_key_jwt'
                    : this.clientSecret
                      ? 'client_secret'
                      : 'none',
            dpop: this.dpop !== undefined,
            signedIn: this.token !== null,
        };
    }

    /** @internal */
    [INSPECT](): string {
        return debugText('LumoAgent', this.toJSON());
    }

    /**
     * Give this machine an agent identity with no secret in an environment
     * file, and return the ready agent.
     *
     * The first run creates a key pair, sends the public key to LumoAuth
     * and shows a link, a code and the key's fingerprint. A signed-in person
     * opens the link, checks the fingerprint and approves. The private key
     * never leaves the machine. The result is stored in
     * `~/.lumoauth/agents/…` (`LUMOAUTH_HOME`), so every later run loads it
     * and asks nothing: `enroll()` then makes no request, and
     * `new LumoAgent()` loads the same enrollment.
     *
     * ```ts
     * const agent = await LumoAgent.enroll({ capabilities: ['invoices:read'] });
     * if (await agent.isAllowed('invoices:read')) { ... }
     * ```
     *
     * @throws LumoAuthValidationError before any request for a capability
     *   list that breaks a rule; and when LumoAuth registered another key
     *   than the one that this machine holds.
     * @throws LumoAuthApprovalDeniedError when the person refused.
     * @throws LumoAuthApprovalTimeoutError when nobody approved in time.
     */
    static async enroll(options: EnrollOptions): Promise<LumoAgent> {
        const { capabilities, name, host, hostLabel, delegation, replace, onCode, signal, clock, ...agentOptions } = options ?? ({} as EnrollOptions);
        const address = new LumoAuthAddress({
            baseUrl: agentOptions.baseUrl ?? readEnv('LUMOAUTH_URL') ?? 'https://app.lumoauth.dev',
            orgId: agentOptions.orgId ?? readEnv('LUMOAUTH_ORG_ID', 'LUMO_ORG_ID') ?? '',
            customDomain: agentOptions.customDomain ?? readEnv('LUMOAUTH_CUSTOM_DOMAIN'),
        });
        if (!address.hasOrganization) {
            throw new LumoAuthConfigError('An agent enrolls in one organization: set LUMOAUTH_ORG_ID, or pass orgId.');
        }
        const where = { baseUrl: address.baseUrl, orgId: address.orgId, customDomain: address.customDomain };
        const paths = enrollmentPaths(where, { profile: agentOptions.profile, home: agentOptions.home });
        const ready = (enrollment: LoadedEnrollment): LumoAgent =>
            new LumoAgent({ ...agentOptions, ...where, [ENROLLMENT]: enrollment } as LumoAgentOptions);

        // A stored enrollment is never replaced by itself, and loading it makes no request.
        if (!replace) {
            const stored = readStoredEnrollment(paths);
            if (stored) return ready(stored);
        }

        const key = newEnrollmentKey();
        const machine = hostname() || 'this machine';
        const program = basename(process.argv[1] ?? '').replace(/\.[cm]?[jt]s$/, '') || 'agent';
        // One trace ID for the start request and every poll.
        const http = new HttpClient({
            ...where,
            timeout: agentOptions.timeout,
            fetch: pinTrace(
                traceFetch(agentOptions.fetch, { traceparentProvider: agentOptions.traceparentProvider, origin: address.baseUrl }),
            ),
        });
        const agents = new AgentsModule(http, address.orgId);
        const start = await agents.startEnrollment({
            name: (name ?? `${program} on ${machine}`).slice(0, 100),
            host,
            hostLabel: (hostLabel ?? machine).slice(0, 100),
            publicJwk: key.publicJwk,
            capabilities,
            delegation,
            signal,
        });

        // The person compares this fingerprint with the page. When LumoAuth
        // registered another key, nobody must approve it.
        const fingerprint = keyFingerprint(key.thumbprint);
        if (start.keyFingerprint !== fingerprint) {
            throw new LumoAuthValidationError(
                'LumoAuth did not register the key that this machine holds: the key fingerprint of the answer is not the fingerprint of the new key. The enrollment was stopped.',
                [{ field: 'key_fingerprint' }],
            );
        }
        const info: EnrollmentCodeInfo = {
            userCode: start.userCode,
            verificationUri: start.verificationUri,
            verificationUriComplete: start.verificationUriComplete,
            keyFingerprint: start.keyFingerprint,
            expiresIn: start.expiresIn,
        };
        if (onCode) {
            await onCode(info);
        } else {
            process.stderr.write(
                `Open this link to approve the agent: ${info.verificationUriComplete}\n` +
                    `Code: ${info.userCode}\n` +
                    `Key fingerprint: ${info.keyFingerprint}. Approve only when the page shows the same fingerprint.\n`,
            );
        }

        const now = clock?.now ?? (() => Date.now());
        const sleep = clock?.sleep ?? abortableSleep;
        const deadline = now() + start.expiresIn * 1000;
        let interval = start.interval;
        for (;;) {
            if (signal?.aborted) throw signal.reason;
            if (now() + interval * 1000 > deadline) {
                throw new LumoAuthApprovalTimeoutError('Nobody approved the enrollment before the code expired.');
            }
            await sleep(interval * 1000, signal);
            let poll;
            try {
                poll = await agents.pollEnrollment(start.enrollmentCode, { signal });
            } catch (error) {
                if (signal?.aborted) throw signal.reason;
                // A refused connection changes nothing at LumoAuth: poll again.
                if (error instanceof LumoAuthNetworkError) continue;
                throw error;
            }
            if (poll.status === 'pending') {
                if (poll.slowDown) interval += 5;
                continue;
            }
            const agent = poll.agent;
            if (agent.keyId !== null && agent.keyId !== key.thumbprint) {
                throw new LumoAuthValidationError('LumoAuth named another key than the one that this machine holds. Nothing was stored.', [
                    { field: 'key_id' },
                ]);
            }
            const record: StoredEnrollment = {
                version: 1,
                base_url: address.baseUrl,
                org_id: address.isCustomDomain ? null : address.orgId,
                custom_domain: address.customDomain ?? null,
                profile: paths.profile,
                agent_id: agent.agentId,
                client_id: agent.clientId,
                issuer: agent.issuer,
                token_endpoint: agent.tokenEndpoint,
                key_id: key.thumbprint,
                key_alg: 'ES256',
                key_file: `${paths.profile}.key.pem`,
                capabilities: agent.capabilities,
                can_act_on_behalf_of_users: agent.canActOnBehalfOfUsers,
                owner_user_id: agent.ownerUserId,
                agent_url: agent.agentUrl,
                enrolled_at: new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
            };
            // LumoAuth gives this answer once: it is stored before anything else.
            writeStoredEnrollment(paths, key.signer.privateKeyPem, record, { replace: true });
            return ready({ record, signer: key.signer, paths });
        }
    }

    /**
     * The stored enrollment that this agent loaded: public values such as
     * `agent_id`, `issuer` and the capabilities that the approver granted.
     * `null` for an agent with another credential.
     */
    get enrollment(): Readonly<StoredEnrollment> | null {
        return this.stored ?? null;
    }

    // ── Authentication ────────────────────────────────────────────────

    /**
     * Authenticate with the client-credentials flow. Called automatically
     * by every API method — invoke it directly only to fail fast at
     * startup or to request non-default scopes.
     *
     * It returns the access token. An agent with an API key has no access
     * token, so this call throws a `LumoAuthConfigError` for it: the key
     * stays inside the client. To check such an agent at startup, call
     * {@link ensureAuthenticated}.
     */
    async authenticate(scopes?: string[]): Promise<string> {
        if (this.missingCredential) throw new LumoAuthConfigError(this.missingCredential);
        const requested = scopes ?? this.scopes;
        this.requireOrgId();
        if (this.apiKey) throw this.noAccessToken('authenticate()');
        const url = this.address.url('oauth.token');
        // Built for every attempt: a retry after `use_dpop_nonce` signs a new
        // client assertion, because the server used up the first one's jti.
        const init = (): RequestInit => {
            const form = this.credentialForm({ grant_type: 'client_credentials' });
            if (requested?.length) form.set('scope', requested.join(' '));
            return {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: form,
            };
        };
        let res: Response;
        try {
            // With a DPoP signer the proof binds the new token to our key; a
            // `use_dpop_nonce` answer is retried once with the server's nonce.
            res = this.dpop
                ? await fetchWithDpop(this.readFetch, url, init, this.dpop)
                : await this.readFetch(url, init());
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
        // An API key is a bearer credential from the start.
        if (this.apiKey) return 'Bearer';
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
     *
     * An agent with an API key has no access token, so this call throws a
     * `LumoAuthConfigError` for it. The key does not expire as an access
     * token does, and no call of the client returns it. The agent's own
     * calls (`ask()`, `approvals`, `reportToolCalls()` and the others) send
     * the key to LumoAuth by themselves. To call another API, get a token
     * for it with `requireUserAuthorization()` or `getConnectionToken()`.
     */
    async getAccessToken(): Promise<string> {
        if (this.missingCredential) throw new LumoAuthConfigError(this.missingCredential);
        if (this.apiKey) throw this.noAccessToken('getAccessToken()');
        return this.currentAccessToken();
    }

    /**
     * Make the agent ready for its calls, and return nothing. Call it at
     * startup to fail early on a wrong configuration.
     *
     * With a private key, an enrollment or a client secret, it gets an
     * access token when the agent holds none that is still valid. With an
     * API key it checks the configuration and makes no request, because the
     * key is the credential of every request.
     */
    async ensureAuthenticated(): Promise<void> {
        await this.lumoAuthCredential();
    }

    /**
     * One request to LumoAuth's own origin with the agent's credential, for
     * code of the SDK that reads the answer itself (the Guard runtime). The
     * credential is added here and is never handed to the caller. An address
     * of another origin is refused before the credential is read.
     *
     * @internal
     */
    async lumoAuthFetch(url: string, init: RequestInit = {}): Promise<Response> {
        const target = this.address.requestUrl(url);
        const credential = await this.lumoAuthCredential();
        // An API key travels as a bearer credential; an access token with its own scheme and proof.
        const send = authorizedFetch({
            accessToken: credential,
            tokenType: this.apiKey ? 'Bearer' : (this.token?.tokenType ?? null),
            dpop: this.apiKey ? undefined : this.dpop,
            fetch: this.readFetch,
        });
        return send(target, init);
    }

    /** The error of a call that returns an access token, for an agent that has only an API key. */
    private noAccessToken(call: string): LumoAuthConfigError {
        return new LumoAuthConfigError(
            `This agent has an API key and no access token, so ${call} has nothing to return. The key stays inside the client. ` +
                'These calls work with it: ask(), isAllowed(), getCurrentAgent(), budget(), approvals, reportToolCalls(), ' +
                'reportUsage(), the jit task calls and ensureAuthenticated(). To call another API, get a token for it with ' +
                'requireUserAuthorization() or getConnectionToken(), or give the agent a private key or an enrollment.',
        );
    }

    /**
     * The agent's access token for a use outside the agent routes: a subject
     * or actor token, or a request to another server. An API key is not an
     * access token. It does not expire within the hour, so it is never
     * handed out for such a use.
     */
    private async accessTokenFor(use: string): Promise<string> {
        if (this.missingCredential) throw new LumoAuthConfigError(this.missingCredential);
        if (this.apiKey) {
            throw new LumoAuthConfigError(
                `An agent with an API key cannot get ${use}: the call needs an access token of the agent, and a key is ` +
                    'never used in its place. Give the agent a private key or an enrollment for this call.',
            );
        }
        return this.currentAccessToken();
    }

    /**
     * The credential of a request to LumoAuth's own origin: the API key of
     * an API-key agent, otherwise the access token.
     */
    private async lumoAuthCredential(): Promise<string> {
        if (this.missingCredential) throw new LumoAuthConfigError(this.missingCredential);
        if (this.apiKey) {
            this.requireOrgId();
            return this.apiKey;
        }
        return this.currentAccessToken();
    }

    private async currentAccessToken(): Promise<string> {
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

    /**
     * Add model usage to a total that the agent reports to LumoAuth from
     * time to time, so that token and cost budgets count it. Pass a token
     * count, an object with `tokens` and `costUsd`, or the answer of a model
     * call (`tokensFromUsage()` reads its token count). `costUsd` as the
     * second argument adds a cost to a count or an answer.
     *
     * Tracking is off unless the agent was created with `reportUsage: true`
     * or `LUMOAUTH_REPORT_USAGE=1`: the call then does nothing. With
     * tracking on, the call returns at once. The total is reported 60
     * seconds after the first usage that is still pending, when 100 000
     * tokens are pending, and on `flushUsage()`. A failed report never
     * throws here and never stops the agent's work; the total is kept for
     * the next report.
     *
     * ```ts
     * const answer = await llm.chat(...);
     * agent.trackUsage(answer);          // or agent.trackUsage(1200, 0.004)
     * ```
     *
     * @throws LumoAuthValidationError for a negative count or cost, also with tracking off.
     */
    trackUsage(usage: unknown, costUsd?: number): void {
        this.usage.track(usage, costUsd);
    }

    /**
     * Report the tracked usage now, for example before the process ends.
     * Returns LumoAuth's answer (`budget.exhausted` says whether the budget
     * is spent), or `undefined` when nothing is pending or tracking is off.
     * Throws the usual errors; the total is then kept.
     */
    async flushUsage(): Promise<UsageReportResult | undefined> {
        return this.usage.flush();
    }

    /** The tracked usage that is not yet reported. */
    get pendingUsage(): { tokens: number; costUsd: number } {
        return this.usage.pending;
    }

    /** The budget state of the last usage report that LumoAuth accepted, or `null` before the first one. */
    get reportedBudget(): UsageReportResult['budget'] | null {
        return this.usage.lastResult?.budget ?? null;
    }

    // ── Tool-call receipts ────────────────────────────────────────────

    /**
     * Tell LumoAuth which tool calls the agent made and how each was
     * decided, so that the audit trail holds one entry for each call. A
     * receipt holds no arguments and no results, only the SHA-256 digest of
     * the arguments. Nothing is reported unless you call this.
     *
     * ```ts
     * import { toolCallReceipt } from '@lumoauth/agent';
     *
     * await agent.reportToolCalls([
     *   toolCallReceipt({ tool: 'github__create_issue', decision: 'allowed', outcome: 'succeeded', arguments: args }),
     * ]);
     * ```
     *
     * @returns The number of receipts that LumoAuth recorded.
     */
    async reportToolCalls(receipts: readonly ToolCallReceipt[], options: { signal?: AbortSignal } = {}): Promise<number> {
        return this.agents.reportToolCalls(receipts, options);
    }

    // ── Ask a user while they are somewhere else (CIBA) ───────────────

    /**
     * Ask a named user for authorization while the user is somewhere else.
     * LumoAuth sends the user a prompt; after the user approved (and, for
     * some requests, a reviewer), the agent collects a short-lived token
     * for the approved details. Returns the request to poll with
     * {@link pollUserAuthorization}. {@link requireUserAuthorization} does
     * both steps.
     *
     * @throws LumoAuthValidationError before any request when the input
     *   names no user or two, has no single `authorizationDetails` object
     *   with a `type`, or a `bindingMessage` of more than 255 characters.
     */
    async startUserAuthorization(request: UserAuthorizationRequest): Promise<UserAuthorization> {
        return this.startCiba(request, this.readFetch);
    }

    /**
     * One poll of a request from {@link startUserAuthorization}. Returns
     * `status: 'pending'` while nobody answered (`slowDown: true` when
     * LumoAuth asks for a longer interval: add 5 seconds), or
     * `status: 'approved'` with the token. Do not poll again after a token:
     * the request works once.
     *
     * @throws LumoAuthApprovalDeniedError when the request was denied.
     * @throws LumoAuthApprovalTimeoutError when it expired.
     * @throws LumoAuthValidationError for an answer without an access token.
     */
    async pollUserAuthorization(authReqId: string, options: { signal?: AbortSignal } = {}): Promise<UserAuthorizationPoll> {
        if (typeof authReqId !== 'string' || authReqId === '') {
            throw new LumoAuthValidationError('authReqId is required: the ID of startUserAuthorization().', [{ field: 'authReqId' }]);
        }
        const what = 'User authorization token request';
        const res = await this.sendCibaPoll(authReqId, this.readFetch, options?.signal);
        const body = await readJsonBody(res);
        if (res.ok) {
            if (typeof body.access_token !== 'string' || body.access_token === '') {
                throw new LumoAuthValidationError(`${what}: the answer holds no access token.`, [{ field: 'access_token' }]);
            }
            return { status: 'approved', slowDown: false, description: null, token: userAuthorizationToken(body) };
        }
        const description = typeof body.error_description === 'string' ? body.error_description : null;
        switch (body.error) {
            case 'authorization_pending':
                return { status: 'pending', slowDown: false, description };
            case 'slow_down':
                return { status: 'pending', slowDown: true, description };
            case 'access_denied':
                throw new LumoAuthApprovalDeniedError(description ?? 'The request was denied.', undefined);
            case 'expired_token':
                throw new LumoAuthApprovalTimeoutError(description ?? 'The request expired before it was approved.', undefined);
            default:
                throw oauthErrorFromResponse(res.status, body, what, 'TOKEN_ERROR', res.headers);
        }
    }

    /**
     * Ask a user for authorization and wait for the token. It returns only
     * when the request was approved and LumoAuth issued a token. A denial
     * throws `LumoAuthApprovalDeniedError`; an expired request and a wait
     * that is over throw `LumoAuthApprovalTimeoutError`; every failed call
     * throws its usual error.
     *
     * ```ts
     * const { accessToken } = await agent.requireUserAuthorization({
     *   loginHint: 'ada@acme.com',
     *   authorizationDetails: { type: 'email_access', actions: ['send'], identifier: 'board@acme.com' },
     *   bindingMessage: 'Send Q3 report to board list',
     * });
     * ```
     */
    async requireUserAuthorization(
        request: UserAuthorizationRequest,
        options: RequireUserAuthorizationOptions = {},
    ): Promise<UserAuthorizationToken> {
        // One trace ID for the start request and every poll.
        const fetchFn = pinTrace(this.readFetch);
        const started = await this.startCiba(request, fetchFn);
        const body = await pollTokenEndpoint<Record<string, unknown>>(
            (signal) => this.sendCibaPoll(started.authReqId, fetchFn, signal),
            {
                interval: started.interval,
                expiresIn: started.expiresIn,
                signal: request.signal,
                onPending: options?.onPending,
                now: options?.now,
                sleep: options?.sleep,
            },
            'User authorization token request',
        );
        return userAuthorizationToken(body);
    }

    private async startCiba(request: UserAuthorizationRequest, fetchFn: typeof globalThis.fetch): Promise<UserAuthorization> {
        const loginHint = request?.loginHint;
        const idTokenHint = request?.idTokenHint;
        const hasLogin = typeof loginHint === 'string' && loginHint !== '';
        const hasIdToken = typeof idTokenHint === 'string' && idTokenHint !== '';
        if (hasLogin === hasIdToken) {
            throw new LumoAuthValidationError('Name the user with loginHint or with idTokenHint: exactly one of the two.', [
                { field: hasLogin ? 'idTokenHint' : 'loginHint' },
            ]);
        }
        const given = request.authorizationDetails;
        const details = Array.isArray(given) ? (given.length === 1 ? given[0] : undefined) : given;
        if (
            typeof details !== 'object' ||
            details === null ||
            Array.isArray(details) ||
            typeof (details as AuthorizationDetail).type !== 'string' ||
            (details as AuthorizationDetail).type === ''
        ) {
            throw new LumoAuthValidationError('authorizationDetails must be one object with a type.', [{ field: 'authorizationDetails' }]);
        }
        const bindingMessage = request.bindingMessage;
        if (bindingMessage !== undefined && bindingMessage !== null) {
            if (typeof bindingMessage !== 'string' || bindingMessage.length > 255) {
                throw new LumoAuthValidationError('bindingMessage must be text of at most 255 characters.', [{ field: 'bindingMessage' }]);
            }
        }
        const seconds = (value: unknown, field: string): string | undefined => {
            if (value === undefined || value === null) return undefined;
            if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
                throw new LumoAuthValidationError(`${field} must be a whole number of seconds greater than zero.`, [{ field }]);
            }
            return String(value);
        };
        const requestedExpiry = seconds(request.requestedExpiry, 'requestedExpiry');
        const requestedTtl = seconds(request.requestedTtl, 'requestedTtl');

        // The agent is the initiator: no client_id, no secret and no scope.
        const form = new URLSearchParams();
        if (hasLogin) form.set('login_hint', loginHint as string);
        else form.set('id_token_hint', idTokenHint as string);
        form.set('authorization_details', JSON.stringify(details));
        if (typeof bindingMessage === 'string' && bindingMessage !== '') form.set('binding_message', bindingMessage);
        if (requestedExpiry) form.set('requested_expiry', requestedExpiry);
        if (requestedTtl) form.set('requested_ttl', requestedTtl);

        this.requireOrgId();
        // To LumoAuth's own backchannel endpoint: an API key is the credential there.
        const accessToken = await this.lumoAuthCredential();
        const what = 'User authorization request';
        let res: Response;
        try {
            res = await authorizedFetch({ accessToken, tokenType: this.token?.tokenType, dpop: this.dpop, fetch: fetchFn })(
                this.address.url('oauth.backchannelAuthorize'),
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
                    body: form,
                    ...(request.signal ? { signal: request.signal } : {}),
                },
            );
        } catch (error) {
            if (request.signal?.aborted) throw request.signal.reason;
            if (error instanceof LumoAuthConfigError) throw error;
            throw new LumoAuthNetworkError(`${what} failed: ${error instanceof Error ? error.message : String(error)}`, error);
        }
        const body = await readJsonBody(res);
        if (!res.ok) throw oauthErrorFromResponse(res.status, body, what, 'CIBA_ERROR', res.headers);
        if (typeof body.auth_req_id !== 'string' || body.auth_req_id === '') {
            throw new LumoAuthValidationError(`${what}: the answer names no auth_req_id.`, [{ field: 'auth_req_id' }]);
        }
        return {
            authReqId: body.auth_req_id,
            expiresIn: typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 300,
            interval: typeof body.interval === 'number' && body.interval > 0 ? body.interval : 5,
        };
    }

    /** One token request with the CIBA grant, authenticated as the agent authenticates its token requests. */
    private async sendCibaPoll(authReqId: string, fetchFn: typeof globalThis.fetch, signal?: AbortSignal): Promise<Response> {
        if (this.missingCredential) throw new LumoAuthConfigError(this.missingCredential);
        this.requireOrgId();
        const url = this.address.url('oauth.token');
        // Built for every attempt: a retry after `use_dpop_nonce` signs a new client assertion.
        const init = (): RequestInit => ({
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: this.credentialForm({ grant_type: CIBA_GRANT, auth_req_id: authReqId }),
            ...(signal ? { signal } : {}),
        });
        try {
            return this.dpop ? await fetchWithDpop(fetchFn, url, init, this.dpop) : await fetchFn(url, init());
        } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (error instanceof LumoAuthConfigError) throw error;
            throw new LumoAuthNetworkError(
                `User authorization token request failed: ${error instanceof Error ? error.message : String(error)}`,
                error,
            );
        }
    }

    // ── Transaction tokens ────────────────────────────────────────────

    /**
     * Exchange the token of an incoming request for a transaction token,
     * with the agent as the requesting workload: the same call as
     * `auth.requestTransactionToken()`, authenticated as the agent. The
     * token lasts 300 seconds and carries the user, the scope and the
     * purpose to the services behind the agent. Send it in the `Txn-Token`
     * header, never in `Authorization`.
     *
     * @param subjectToken The token of the incoming request.
     */
    async requestTransactionToken(
        subjectToken: string,
        options: Pick<RequestTransactionTokenOptions, 'purpose' | 'scopes' | 'subjectTokenType'> = {},
    ): Promise<TransactionToken> {
        if (this.missingCredential) throw new LumoAuthConfigError(this.missingCredential);
        this.requireOrgId();
        if (this.apiKey) {
            // The grant needs a client that authenticates with a token-bound
            // credential. A key is never used in its place.
            throw new LumoAuthConfigError(
                'An agent with an API key cannot request a transaction token: the call needs the agent to authenticate as a ' +
                    'client, and a key is never used in its place. Give the agent a private key or an enrollment for this call.',
            );
        }
        return this.grants.requestTransactionToken(subjectToken, {
            purpose: options?.purpose,
            scopes: options?.scopes,
            subjectTokenType: options?.subjectTokenType,
            clientAuth: this.clientAuthentication(),
            dpop: this.dpop,
        });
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

    // ── Users from your identity provider ─────────────────────────────

    /**
     * Get a token with which this agent acts for a user who signed in with
     * your own identity provider.
     *
     * Give the JWT that your identity provider issued for the user (the
     * session token or the ID token of your sign-in library). LumoAuth
     * checks it against the identity providers that the organization
     * registered under "Users from your identity provider", and answers with
     * an access token whose `sub` is the user, whose `act` is this agent and
     * whose `subject_origin` names the identity provider and its subject:
     *
     * ```ts
     * const token = await agent.tokenForUser({ subjectToken: sessionJwt, scope: 'invoices:read' });
     * ```
     *
     * This is an RFC 8693 token exchange, made in the same way as
     * `delegation.exchange()`: the agent's own access token is the actor
     * token, and the request carries a DPoP proof when the agent's tokens
     * are DPoP-bound. The agent signs in first when it holds no token. Each
     * call makes one request; the agent does not keep the user's token or
     * the answer.
     *
     * @param options `subjectToken`: the user's JWT of your identity
     *   provider. `scope`: the scopes for the token, as one space-separated
     *   string or as a list. `resource`: the one API that the token is for
     *   (RFC 8707).
     * @returns The access token for the user. Send it as the agent sends its
     *   own token: with a DPoP proof when the agent's tokens are DPoP-bound.
     * @throws {LumoAuthValidationError} before any request for a
     *   `subjectToken` that is not a JWT, and for more than one `resource`.
     * @throws {LumoAuthApiError} when LumoAuth refuses. `code` is the OAuth
     *   error, and `body.error_description` and `body.error_uri` say why,
     *   for example that the identity provider is not registered.
     */
    async tokenForUser(options: TokenForUserOptions): Promise<string> {
        const subjectToken = options?.subjectToken;
        if (typeof subjectToken !== 'string' || !COMPACT_JWT.test(subjectToken)) {
            throw new LumoAuthValidationError(
                'subjectToken is required: the JWT that your identity provider issued for the user (three parts, joined by dots).',
                [{ field: 'subjectToken' }],
            );
        }
        const scope = options.scope;
        if (scope !== undefined && typeof scope !== 'string' && !(Array.isArray(scope) && scope.every((value) => typeof value === 'string'))) {
            throw new LumoAuthValidationError('scope must be one space-separated string or a list of strings.', [{ field: 'scope' }]);
        }
        const scopes = (typeof scope === 'string' ? scope.split(' ') : (scope ?? [])).filter((value) => value !== '');
        const resource = options.resource;
        if (resource !== undefined && (typeof resource !== 'string' || resource.trim() === '')) {
            throw new LumoAuthValidationError('resource must be one address: the API that the token is for.', [{ field: 'resource' }]);
        }
        this.requireOrgId();
        // One private session for this call only, so that two calls at the same time never share a token.
        const session = `token-for-user:${globalThis.crypto.randomUUID()}`;
        this.delegation.setUserToken(session, subjectToken);
        try {
            const token: unknown = await this.delegation.exchange(session, scopes.length > 0 ? scopes : undefined, {
                subjectTokenType: TOKEN_TYPES.JWT,
                ...(resource !== undefined ? { resource } : {}),
            });
            if (typeof token !== 'string' || token === '') {
                throw new LumoAuthValidationError('LumoAuth answered the token exchange without an access token.', [{ field: 'access_token' }]);
            }
            return token;
        } catch (error) {
            // The text of a refusal is the one that LumoAuth sent. `body` keeps `error_uri`.
            const description = error instanceof LumoAuthApiError ? (error.body as { error_description?: unknown } | undefined)?.error_description : undefined;
            if (error instanceof LumoAuthApiError && typeof description === 'string' && description !== '') error.message = description;
            throw error;
        } finally {
            // Local only: without an application refresh token this sends nothing.
            await this.delegation.revoke(session);
        }
    }

    // ── Workload Authorization Grant ──────────────────────────────────

    /**
     * Ask LumoAuth for a grant that names this agent at another
     * authorization server (Workload Authorization Grant). The organization
     * lists that server in the portal under Agents › Agent platforms, with
     * the agents that get a grant for it. Present the grant at the server's
     * token endpoint to get an access token there:
     *
     * ```ts
     * const grant = await agent.requestWorkloadGrant('https://auth.tickets.example');
     * const token = await agent.redeemWorkloadGrant(grant, 'https://tickets.example/mcp', {
     *   tokenEndpoint: 'https://auth.tickets.example/oauth/token',
     * });
     * ```
     *
     * The agent signs in first when it holds no token, and the request
     * carries a DPoP proof when the agent's token is DPoP-bound. Use the
     * agent's normal token: LumoAuth refuses a scope-narrowed agent token
     * here (`authenticate(scopes)`, or `scopes` in the options of the
     * constructor). A grant is valid for a few minutes and works once, so request one each
     * time a token is needed. The agent does not keep it.
     *
     * @param audience The issuer identifier of the other authorization
     *   server, exactly as it is listed (a trailing slash counts).
     * @param options `scopes`: some of the scopes listed for that server.
     *   Without it the grant carries all of them.
     * @throws {LumoAuthValidationError} for an empty `audience` (before any request).
     * @throws {LumoAuthApiError} when LumoAuth refuses (`invalid_target`,
     *   `invalid_scope`, `invalid_grant`), or when the agent cannot sign in.
     */
    async requestWorkloadGrant(
        audience: string,
        options: Pick<RequestWorkloadGrantOptions, 'scopes'> = {},
    ): Promise<WorkloadGrant> {
        if (typeof audience !== 'string' || audience === '') {
            throw new LumoAuthValidationError('audience is required: the issuer identifier of the authorization server', [
                { field: 'audience' },
            ]);
        }
        this.requireOrgId();
        // The subject token names the agent: an access token, never an API key.
        const subjectToken = await this.accessTokenFor('a workload grant (requestWorkloadGrant)');
        // A DPoP-bound agent token is accepted only with a proof of its key.
        const bound = (this.token?.tokenType ?? '').toLowerCase() === DPOP_SCHEME.toLowerCase();
        return this.grants.requestWorkloadGrant(subjectToken, audience, {
            scopes: options?.scopes,
            dpop: bound ? this.dpop : undefined,
        });
    }

    /**
     * Present a grant at a token endpoint and get an access token for
     * `resource`: the same call as `auth.redeemWorkloadGrant()`. The grant
     * is the only credential: the agent sends no client ID, no secret, no
     * client assertion and no access token of its own. When the agent has a
     * `dpop` signer, the request carries a DPoP proof and the issued token
     * is bound to the agent's key: check `token_type` in the answer, and
     * send a `DPoP` token with `buildDpopHeaders()`.
     *
     * @param assertion The grant from {@link requestWorkloadGrant} (the
     *   result object, or the string).
     * @param resource The one API or MCP server that the token is for (RFC 8707).
     * @param options `scopes` narrows what the authorization server would
     *   give. `tokenEndpoint` is the token endpoint of the authorization
     *   server that the grant is for (absolute `https`); without it, the
     *   token endpoint of this agent's own organization.
     * @returns The token response (`access_token`, `token_type`,
     *   `expires_in`, `scope`). Never a refresh token.
     */
    async redeemWorkloadGrant(
        assertion: string | WorkloadGrant,
        resource: string,
        options: Pick<RedeemWorkloadGrantOptions, 'scopes' | 'tokenEndpoint'> = {},
    ): Promise<TokenResponse> {
        if (options?.tokenEndpoint === undefined || options.tokenEndpoint === null) this.requireOrgId();
        return this.grants.redeemWorkloadGrant(assertion, resource, {
            scopes: options?.scopes,
            tokenEndpoint: options?.tokenEndpoint,
            dpop: this.dpop,
        });
    }

    // ── Internal ──────────────────────────────────────────────────────

    /**
     * A token endpoint form with the agent's credential: `client_id` with
     * the secret, `client_id` with a new client assertion, or the API key as
     * `client_id`.
     */
    private credentialForm(members: Record<string, string>): URLSearchParams {
        const form = new URLSearchParams(members);
        if (this.apiKey) {
            form.set('client_id', this.apiKey);
        } else if (this.assertionSigner) {
            form.set('client_id', this.clientId);
            form.set('client_assertion_type', CLIENT_ASSERTION_TYPE);
            form.set('client_assertion', this.createClientAssertion());
        } else {
            form.set('client_id', this.clientId);
            form.set('client_secret', this.clientSecret);
        }
        return form;
    }

    /** The agent's credential as a client authentication of the auth module. */
    private clientAuthentication(): ClientAuthentication {
        if (this.assertionSigner) return { method: 'private_key_jwt', clientAssertion: () => this.createClientAssertion() };
        if (this.clientSecret) return { method: 'client_secret_post', clientSecret: this.clientSecret };
        return { method: 'none' };
    }

    /** Org-scoped routes need the slug, or a custom domain. */
    private requireOrgId(): void {
        if (!this.address.hasOrganization) {
            throw new LumoAuthConfigError(
                'orgId is required — pass it to the LumoAgent constructor or set LUMOAUTH_ORG_ID.',
            );
        }
    }
}
