import {
    HttpClient,
    type HttpClientConfig,
    PermissionsModule,
    type PermissionsModuleOptions,
    ZanzibarModule,
    AbacModule,
    type AuthModuleConfig,
    AgentsModule,
    ApprovalsModule,
    DelegationModule,
    JitModule,
    McpModule,
    PoppyModule,
    LumoAuthAddress,
    LumoAuthConfigError,
    type DpopProofProvider,
    traceFetch,
    type TraceparentProvider,
    readEnv,
    INSPECT,
    debugText,
    publicId,
    MAX_ANSWER_BYTES,
    assertCredential,
    assertCredentialGiven,
} from '@lumoauth/shared';
import { createRequire } from 'node:module';
import { assertServerOnly } from './guard';
import { BackendAuthModule } from './auth';

export interface LumoAuthBackendConfig {
    /**
     * Base URL of your LumoAuth instance. Defaults to `LUMOAUTH_URL`.
     * Required unless a custom domain is set.
     * @example "https://app.lumoauth.dev"
     */
    baseUrl?: string;

    /**
     * Your organization's custom domain: a host name or an `https://`
     * origin. When set, every request goes to it and `baseUrl` is not used.
     * No path carries the `/orgs/{orgId}` segment, so `orgId` is not needed,
     * and the issuer is the bare domain. Defaults to
     * `LUMOAUTH_CUSTOM_DOMAIN`; a custom domain from either source wins over
     * `baseUrl`.
     * @example "auth.acme.com"
     */
    customDomain?: string;

    /**
     * Server credential — a tenant API key (`lmk_…`) or a machine access
     * token. Unlike the browser client, this may be a long-lived secret.
     * Defaults to `LUMOAUTH_API_KEY`.
     *
     * Never inline it, and never expose it through a framework's
     * public-env mechanism (`NEXT_PUBLIC_*`, `VITE_*`).
     */
    secretKey?: string | (() => string | Promise<string>);

    /**
     * Organization slug. Required for org-scoped surfaces (ABAC, agents)
     * on the platform host. Not needed with `customDomain`. Defaults to
     * `LUMOAUTH_ORG_ID`.
     */
    orgId?: string;

    /**
     * OAuth client ID, when using the auth, delegation or poppy modules
     * server-side. Defaults to `LUMOAUTH_CLIENT_ID`; the client secret is
     * then read from `LUMOAUTH_CLIENT_SECRET`. A client ID that you pass
     * here never gets a secret from the environment: pass `clientSecret` too.
     */
    clientId?: string;

    /**
     * OAuth client secret for confidential flows — required by
     * `delegation` for the consent-code exchange and revocation, by
     * `poppy`, whose calls authenticate with the client id and this secret
     * (the application needs the `poppy:verify` scope), and by
     * `auth.clientCredentials()` and `auth.introspectToken()`.
     */
    clientSecret?: string;

    /** OAuth callback URL for the delegation consent flow. */
    redirectUri?: string;

    /** Request timeout in milliseconds. */
    timeout?: number;

    /** Custom fetch implementation. */
    fetch?: typeof globalThis.fetch;
    /**
     * Returns the W3C `traceparent` of the caller's current work. Every
     * request to LumoAuth carries a `traceparent` header: the value of this
     * function, else the current OpenTelemetry span, else a new trace.
     * LumoAuth writes the trace ID into its audit entries.
     */
    traceparentProvider?: TraceparentProvider;

    /** Extra headers applied to every request. */
    headers?: Record<string, string>;

    /**
     * Keep the answers of `permissions.check()` in memory for a stated
     * lifetime: `{ ttl: 30_000 }`, in milliseconds, at most 60000.
     * Default: no cache, and every check is a request to LumoAuth.
     *
     * With a cache, a permission that was revoked can keep passing for up
     * to the lifetime, in each process. `true`, an object without `ttl`
     * and a lifetime above 60000 throw `LumoAuthConfigError` when the
     * client is created.
     */
    cache?: PermissionsModuleOptions['cache'];

    /**
     * DPoP proof signer (RFC 9449) for the `auth` calls, for example
     * `await WebCryptoDpopSigner.create(pem)`: the token-endpoint and PAR
     * requests (code exchange, refresh, client credentials, token exchange,
     * the polls) carry a new proof, and the tokens come back DPoP-bound.
     */
    dpop?: DpopProofProvider;
}

/**
 * The generated OpenAPI client (`@lumoauth/api-client`), pre-configured with
 * this backend's base URL and credential. Loosely typed here so the backend
 * package does not take a compile-time dependency on the generated code.
 */
export interface LumoAuthApiEscapeHatch {
    /** The raw `@lumoauth/api-client` module (`AgentsApi`, `AdminUsersApi`, …). */
    readonly module: Record<string, unknown>;
    /** A `Configuration` instance carrying this backend's baseUrl + credential. */
    readonly configuration: unknown;
    /**
     * Instantiate a generated API class with this backend's configuration.
     *
     * ```ts
     * const { AdminUsersApi } = lumo.api.module;
     * const users = lumo.api.create(AdminUsersApi);
     * ```
     */
    create<T>(apiClass: new (configuration?: unknown) => T): T;
}

/**
 * Server-side LumoAuth client.
 *
 * Same authorization surface as `@lumoauth/client`, but credentialed for a
 * server and guarded against browser construction.
 *
 * ```ts
 * // app/api/documents/route.ts
 * import { LumoAuthBackend } from '@lumoauth/backend';
 *
 * const lumo = new LumoAuthBackend({
 *   baseUrl: process.env.LUMOAUTH_URL!,
 *   secretKey: process.env.LUMOAUTH_API_KEY!,
 *   orgId: 'acme-corp',
 * });
 *
 * const allowed = await lumo.permissions.check('documents.edit');
 * ```
 *
 * For admin operations (users, roles, webhooks, audit logs) use the `api`
 * escape hatch — the ~200 generated endpoints are already typed and
 * regenerated from the OpenAPI spec.
 */
export class LumoAuthBackend {
    /** RBAC permission checks. */
    public readonly permissions: PermissionsModule;
    /** Zanzibar-style (ReBAC) relationship checks. */
    public readonly zanzibar: ZanzibarModule;
    /** ABAC policy evaluation and attribute management. */
    public readonly abac: AbacModule;
    /**
     * OAuth 2.0 — code exchange, refresh and revocation, plus the server-only
     * client credentials grant (`clientCredentials()`) and token
     * introspection (`introspectToken()`), which use `clientId` and
     * `clientSecret`.
     */
    public readonly auth: BackendAuthModule;
    /** Agent identity — ask/isAllowed, self-inspection, registration. */
    public readonly agents: AgentsModule;
    /** Push-approval-for-agent-actions. */
    public readonly approvals: ApprovalsModule;
    /** Chain of Agency — RFC 8693 delegation and nested agent chains. */
    public readonly delegation: DelegationModule;
    /** Just-in-Time permissions — ephemeral tasks and scoped tokens. */
    public readonly jit: JitModule;
    /** MCP servers: token exchange and per-tool checks (`authorizeTool`). */
    public readonly mcp: McpModule;
    /**
     * Personal Agent Protocol: verify the `Poppy-Session` header of a request
     * that a personal agent sent to your API, and look up or end Sessions.
     * Authenticates with `clientId` and `clientSecret`, never with `secretKey`.
     */
    public readonly poppy: PoppyModule;

    private readonly http: HttpClient;
    /** Where the organization is served: the platform host, or its custom domain. */
    private readonly address: LumoAuthAddress;
    private readonly baseUrl: string;
    private readonly secretProvider: () => string | Promise<string>;
    private apiInstance: LumoAuthApiEscapeHatch | null = null;
    private readonly publicClientId: string | undefined;
    private readonly timeout: number | undefined;

    constructor(options: LumoAuthBackendConfig = {}) {
        assertServerOnly('LumoAuthBackend');
        options = options ?? {};
        // An option that is there and empty is an error: a credential of the
        // environment never takes its place.
        assertCredentialGiven(options.secretKey, 'secretKey');
        assertCredentialGiven(options.clientSecret, 'clientSecret');

        // The address settings fall back to the environment, as in the other
        // SDKs (sdk-contract custom-domain rules). An option wins over the
        // variable of the same setting; an empty variable counts as unset.
        // The client ID and its secret are one pair: a secret of the
        // environment goes with the client ID of the environment, never with
        // a client ID that the caller passed.
        const clientPair = options.clientId
            ? { clientId: options.clientId, clientSecret: options.clientSecret }
            : {
                  clientId: readEnv('LUMOAUTH_CLIENT_ID', 'LUMO_CLIENT_ID'),
                  clientSecret: options.clientSecret || readEnv('LUMOAUTH_CLIENT_SECRET', 'LUMO_CLIENT_SECRET'),
              };
        const config: LumoAuthBackendConfig = {
            ...options,
            baseUrl: options.baseUrl || readEnv('LUMOAUTH_URL'),
            customDomain: options.customDomain || readEnv('LUMOAUTH_CUSTOM_DOMAIN'),
            orgId: options.orgId || readEnv('LUMOAUTH_ORG_ID', 'LUMO_ORG_ID'),
            secretKey: options.secretKey || readEnv('LUMOAUTH_API_KEY'),
            ...clientPair,
        };

        // Checks `customDomain` now. A custom domain wins over `baseUrl`.
        this.address = new LumoAuthAddress(config);
        if (!this.address.baseUrl) {
            throw new LumoAuthConfigError('baseUrl is required: pass baseUrl or customDomain, or set LUMOAUTH_URL or LUMOAUTH_CUSTOM_DOMAIN.');
        }
        if (!config.secretKey) {
            throw new LumoAuthConfigError(
                'secretKey is required: pass it, or set LUMOAUTH_API_KEY. For browser code use @lumoauth/client with a user access token instead.',
            );
        }

        assertCredential(config.clientSecret, 'clientSecret (LUMOAUTH_CLIENT_SECRET)');
        const secretKey = config.secretKey;
        if (typeof secretKey !== 'function') assertCredential(secretKey, 'secretKey (LUMOAUTH_API_KEY)');

        this.baseUrl = this.address.baseUrl;
        const customDomain = this.address.customDomain;
        this.secretProvider = typeof secretKey === 'function' ? secretKey : () => secretKey;
        this.timeout = config.timeout;

        // The one place where this client adds `traceparent`: every module
        // below sends its requests through this fetch.
        const fetch = traceFetch(config.fetch, {
            traceparentProvider: config.traceparentProvider,
            origin: this.baseUrl,
        });

        const httpConfig: HttpClientConfig = {
            baseUrl: config.baseUrl,
            customDomain,
            orgId: config.orgId,
            token: config.secretKey,
            timeout: config.timeout,
            fetch,
            headers: config.headers,
        };
        this.http = new HttpClient(httpConfig);

        const orgId = config.orgId ?? '';

        this.permissions = new PermissionsModule(this.http, { cache: config.cache });
        this.zanzibar = new ZanzibarModule(this.http);
        this.abac = new AbacModule(this.http, orgId);
        this.agents = new AgentsModule(this.http, orgId);
        this.approvals = new ApprovalsModule(this.http, orgId);
        this.jit = new JitModule(this.http, orgId);
        this.mcp = new McpModule({
            baseUrl: this.baseUrl,
            customDomain,
            orgId,
            token: this.secretProvider,
            fetch,
            http: this.http,
        });
        this.poppy = new PoppyModule({
            baseUrl: this.baseUrl,
            customDomain,
            orgId,
            clientId: config.clientId,
            clientSecret: config.clientSecret,
            timeout: config.timeout,
            fetch,
            headers: config.headers,
        });
        this.delegation = new DelegationModule({
            baseUrl: this.baseUrl,
            customDomain,
            orgId,
            clientId: config.clientId ?? '',
            clientSecret: config.clientSecret,
            redirectUri: config.redirectUri,
            // The configured OAuth client is an application: the person
            // consents to it, and it redeems, refreshes and revokes.
            application: config.clientId
                ? { clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri }
                : undefined,
            agentToken: this.secretProvider,
            fetch,
        });

        const authConfig: AuthModuleConfig & { clientSecret?: string } = {
            baseUrl: this.baseUrl,
            customDomain,
            orgId,
            clientId: config.clientId ?? '',
            fetch,
            clientSecret: config.clientSecret,
            dpop: config.dpop,
        };
        this.auth = new BackendAuthModule(authConfig);
        this.publicClientId = publicId(config.clientId);
    }

    /** What `JSON.stringify()` and `console.log()` show: public values, and never an API key, a secret, a key or a token. */
    toJSON(): Record<string, unknown> {
        return {
            baseUrl: this.baseUrl,
            orgId: this.address.orgId,
            clientId: this.publicClientId,
        };
    }

    /** @internal */
    [INSPECT](): string {
        return debugText('LumoAuthBackend', this.toJSON());
    }

    /**
     * @deprecated Renamed to {@link agents}. This alias will be removed
     * before 2.0.
     */
    get agent(): AgentsModule {
        return this.agents;
    }

    /**
     * Escape hatch to the full generated REST surface (`@lumoauth/api-client`)
     * — every admin endpoint, SCIM, audit logs — pre-configured with this
     * backend's base URL and credential.
     *
     * The generated classes from `create()` get an axios instance of their
     * own. It follows no redirect, so the credential goes to LumoAuth only: a
     * redirect answer rejects as an `AxiosError` with its status. An answer
     * may have 32 MiB, and a request ends after `timeout` (30 seconds).
     *
     * Loaded lazily on first access so apps that never reach for it don't
     * pay for it. Requires `@lumoauth/api-client` to be installed:
     *
     * ```sh
     * npm install @lumoauth/api-client
     * ```
     */
    get api(): LumoAuthApiEscapeHatch {
        if (!this.apiInstance) {
            this.apiInstance = this.loadApiClient();
        }
        return this.apiInstance;
    }

    /** Clear all server-side caches. */
    clearCache(): void {
        this.permissions.clearCache();
    }

    // ── Internal ──────────────────────────────────────────────────────

    private loadApiClient(): LumoAuthApiEscapeHatch {
        let mod: Record<string, unknown>;
        let requireFromClient: NodeRequire | null = null;
        try {
            // Works from both the CJS build (__dirname) and the ESM build
            // (import.meta.url). `@lumoauth/backend` is Node-only, so
            // node:module is always available, and module resolution walks
            // up from this package to the host app's node_modules.
            const requireFn: NodeRequire = createRequire(
                typeof __dirname === 'string' ? `${__dirname}/` : import.meta.url,
            );
            mod = requireFn('@lumoauth/api-client') as Record<string, unknown>;
            requireFromClient = createRequire(requireFn.resolve('@lumoauth/api-client'));
        } catch (error) {
            throw new LumoAuthConfigError(
                'lumo.api requires the generated client `@lumoauth/api-client`, which is not installed. ' +
                    'Install it with `npm install @lumoauth/api-client` (it covers the full REST surface — ' +
                    'admin endpoints, SCIM, audit logs) and try again. ' +
                    `Original error: ${error instanceof Error ? error.message : String(error)}`,
            );
        }

        const ConfigurationCtor = mod.Configuration as
            | (new (params: Record<string, unknown>) => unknown)
            | undefined;
        if (typeof ConfigurationCtor !== 'function') {
            throw new LumoAuthConfigError(
                '@lumoauth/api-client was found but does not export `Configuration` — ' +
                    'is the installed version compatible (>=0.1.0)?',
            );
        }

        // The backend credential may be an API key (lmk_…, sent as X-API-Key)
        // or a bearer token (sent as Authorization). The generated client
        // emits a header for every configured scheme, so only the slot
        // matching the credential's shape may be populated.
        const params: Record<string, unknown> = { basePath: this.baseUrl };
        // The value of a credential function is checked per request, as `HttpClient` does.
        const secretOf = async (): Promise<string> => {
            const secret = await this.secretProvider();
            if (typeof secret !== 'string' || secret === '') throw new LumoAuthConfigError('secretKey returned no value for lumo.api.');
            assertCredential(secret, 'secretKey');
            return secret;
        };
        const probe = this.secretProvider();
        if (typeof probe === 'string') {
            if (probe.startsWith('lmk_')) {
                params.apiKey = secretOf;
            } else {
                params.accessToken = secretOf;
            }
        } else {
            // Async provider: shape unknown until first resolution. Route by
            // shape per call, then drop the mismatched slot so subsequent
            // requests carry exactly one auth header.
            params.apiKey = async () => {
                const secret = await probe;
                if (!secret.startsWith('lmk_')) {
                    (configuration as { apiKey?: unknown }).apiKey = undefined;
                    return undefined;
                }
                (configuration as { accessToken?: unknown }).accessToken = undefined;
                return secretOf();
            };
            params.accessToken = async () => {
                const secret = await probe;
                if (secret.startsWith('lmk_')) {
                    (configuration as { accessToken?: unknown }).accessToken = undefined;
                    return '';
                }
                (configuration as { apiKey?: unknown }).apiKey = undefined;
                return secretOf();
            };
        }

        const configuration = new ConfigurationCtor(params);
        const transport = this.apiTransport(requireFromClient);

        return {
            module: mod,
            configuration,
            create<T>(apiClass: new (configuration?: unknown) => T): T {
                // The generated classes take (configuration, basePath, axios).
                const Api = apiClass as unknown as new (c: unknown, basePath: undefined, axios: unknown) => T;
                return new Api(configuration, undefined, transport);
            },
        };
    }

    /**
     * The axios instance of the generated classes.
     *
     * Its requests hold the backend's credential, and axios takes a header
     * such as `X-API-Key` along when it follows a redirect to another host.
     * The instance therefore follows none.
     *
     * The generated client also writes `/orgs/{orgId}` into every organization
     * path, and a custom domain answers such a path with 404. On a custom
     * domain the instance removes the segment of THIS organization from each
     * request. The slug must be known for that: `lumo.api` on a custom domain
     * needs `orgId` in the config, and the same value in each generated call.
     */
    private apiTransport(requireFromClient: NodeRequire | null): unknown {
        if (this.address.isCustomDomain && !this.address.orgId) {
            throw new LumoAuthConfigError(
                'lumo.api on a custom domain needs `orgId` in the LumoAuthBackend config: the generated client ' +
                    'writes `/orgs/{orgId}` into every path, and the backend removes that segment for its own ' +
                    'organization only.',
            );
        }
        type Request = { url?: string };
        type Axios = {
            create(defaults: Record<string, unknown>): { interceptors: { request: { use(fn: (request: Request) => Request): unknown } } };
        };
        let axios: Axios;
        try {
            const loaded = requireFromClient?.('axios') as (Axios & { default?: Axios }) | undefined;
            const resolved = loaded?.default ?? loaded;
            if (!resolved || typeof resolved.create !== 'function') throw new Error('axios has no create()');
            axios = resolved;
        } catch (error) {
            throw new LumoAuthConfigError(
                'lumo.api needs the `axios` package that `@lumoauth/api-client` depends on. ' +
                    `Original error: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        const instance = axios.create({
            // Only the http adapter knows `maxRedirects`.
            adapter: 'http',
            maxRedirects: 0,
            maxContentLength: MAX_ANSWER_BYTES,
            timeout: this.timeout ?? 30_000,
        });
        if (this.address.isCustomDomain) {
            const base = this.address.baseUrl;
            instance.interceptors.request.use((request) => {
                if (typeof request.url === 'string' && request.url.startsWith(`${base}/`)) {
                    request.url = base + this.address.rawPath(request.url.slice(base.length));
                }
                return request;
            });
        }
        return instance;
    }
}
