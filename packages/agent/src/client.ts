import { generateKeypair, jwkThumbprint, publicJwkFromPrivateKey, type AAuthJwk, type AAuthKeypair } from './keys';
import { signRequest, type SignRequestOptions } from './signing';
import { discoverAAuthIssuer, verifyAuthToken, type AAuthTokenClaims, type VerifyAuthTokenOptions } from './verify';
import { AAuthError } from './errors';
import {
    MAX_ANSWER_BYTES,
    MAX_DOCUMENT_BYTES,
    boundedFetch,
    LumoAuthAddress,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    traceFetch,
    type RouteName,
    type TraceparentProvider,
    readEnv,
    INSPECT,
    debugText,
} from '@lumoauth/shared';

// ─── Types ────────────────────────────────────────────────────────────

export interface AAuthClientOptions {
    /** HTTPS URL uniquely identifying the agent (e.g. `https://my-agent.example.com`). */
    agentIdentifier: string;
    /** PEM-encoded Ed25519 (PKCS#8) or RSA private key. */
    privateKeyPem: string;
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
     *
     * AAuth is the exception to "the issuer is the bare domain": LumoAuth
     * names the AAuth issuer with the platform address on every host. With a
     * custom domain, pass `issuer`, or let the client read it from the
     * domain's issuer metadata (`await client.resolveIssuer()`).
     */
    customDomain?: string;
    /**
     * The organization's AAuth issuer, when you want to state it yourself:
     * `https://app.lumoauth.dev/orgs/{orgId}/api/v1`. It is the `iss` of an
     * AAuth token and the audience that an agent addresses. Without it, the
     * client uses `{baseUrl}/orgs/{orgId}/api/v1` on the LumoAuth host, and
     * the issuer metadata document on a custom domain.
     */
    issuer?: string;
    /** Organization ID (slug). Defaults to `process.env.LUMOAUTH_ORG_ID`. Not needed with `customDomain`. */
    orgId?: string;
    /** Key ID matching the JWKS entry registered with LumoAuth. Default `key-1`. */
    kid?: string;
    /** Custom fetch implementation (defaults to the global `fetch`). */
    fetch?: typeof globalThis.fetch;
    /**
     * Returns the W3C `traceparent` of the caller's current work. Every
     * request to LumoAuth carries a `traceparent` header: the value of this
     * function, else the current OpenTelemetry span, else a new trace.
     */
    traceparentProvider?: TraceparentProvider;
    /** Request timeout in milliseconds. Default: 30 000 ms. */
    timeout?: number;
}

/** Successful response from the agent token endpoint. */
export interface AAuthTokenResponse {
    requestType: 'auth' | 'code' | 'exchange' | 'refresh';
    /** The `auth+jwt` access token to present to the resource. */
    authToken: string;
    expiresIn: number;
    tokenType: string; // "auth+jwt"
    refreshToken?: string;
}

/** Returned by `requestAuthToken()` when the user must consent first. */
export interface AAuthAuthorizationRequired {
    authorizationRequired: true;
    /** Opaque token identifying the pending request (600 s TTL). */
    requestToken: string;
    /** Consent page URL — redirect the user here. */
    authorizationUri: string;
    expiresIn?: number;
}

export interface AAuthIssuerMetadata {
    issuer: string;
    aauth_version: string;
    jwks_uri: string;
    agent_token_endpoint: string;
    agent_auth_endpoint: string;
    agent_signing_algs_supported: string[];
    token_signing_algs_supported: string[];
    request_types_supported: string[];
    scopes_supported: string[];
    [key: string]: unknown;
}

export interface AAuthAgentMetadata {
    agent: string;
    jwks_uri: string;
    redirect_uris?: string[];
    name?: string;
    [key: string]: unknown;
}

export interface AAuthResourceMetadata {
    resource: string;
    jwks_uri: string;
    resource_token_endpoint?: string;
    supported_scopes?: string[];
    [key: string]: unknown;
}

interface RawTokenResponse {
    request_type?: string;
    auth_token?: string;
    expires_in?: number;
    token_type?: string;
    refresh_token?: string;
    request_token?: string;
    authorization_uri?: string;
    auth_url?: string;
    error?: string;
    error_description?: string;
}


// ─── Client ───────────────────────────────────────────────────────────

/**
 * Client for the AAuth (Agent Auth) protocol — the Node.js counterpart of
 * the Python SDK's `lumoauth.AAuthClient`.
 *
 * AAuth extends OAuth 2.1 with cryptographic agent identity,
 * proof-of-possession tokens, and RFC 9421 HTTP message signing.
 *
 * @example
 * ```ts
 * import { AAuthClient } from '@lumoauth/agent';
 *
 * const client = new AAuthClient({
 *   agentIdentifier: 'https://my-agent.example.com',
 *   privateKeyPem: process.env.LUMOAUTH_AGENT_PRIVATE_KEY!,
 *   baseUrl: 'https://app.lumoauth.dev',
 *   orgId: 'acme-corp',
 * });
 *
 * const result = await client.requestAuthToken({
 *   resourceToken, // its `scope` claim names the scope of the auth token
 *   agentToken,
 * });
 * if ('authorizationRequired' in result) {
 *   // redirect the user to result.authorizationUri, then exchangeCode()
 * } else {
 *   const resp = await client.signedRequest('GET', 'https://api.example.com/v1/data', {
 *     authToken: result.authToken,
 *   });
 * }
 * ```
 */
export class AAuthClient {
    /** Generate an Ed25519 key pair suitable for AAuth (parity with Python). */
    static generateKeypair = generateKeypair;

    readonly agentIdentifier: string;
    /** The origin of every request: the custom domain when one is set, otherwise the LumoAuth host. */
    readonly baseUrl: string;
    readonly orgId: string;
    /** Where the organization is served: the platform host, or its custom domain. */
    readonly address: LumoAuthAddress;
    readonly kid: string;

    private readonly privateKeyPem: string;
    private readonly configuredIssuer: string | undefined;
    private discoveredIssuer: string | undefined;
    private readonly fetchFn: typeof globalThis.fetch;
    private readonly timeout: number;

    constructor(options: AAuthClientOptions) {
        if (!options.agentIdentifier) {
            throw new LumoAuthConfigError('agentIdentifier is required');
        }
        if (!options.privateKeyPem) {
            throw new LumoAuthConfigError('privateKeyPem is required');
        }
        this.agentIdentifier = options.agentIdentifier;
        this.privateKeyPem = options.privateKeyPem;
        // Checks the custom domain now. A custom domain wins over the base URL.
        this.address = new LumoAuthAddress({
            baseUrl: options.baseUrl ?? readEnv('LUMOAUTH_URL') ?? 'https://app.lumoauth.dev',
            orgId: options.orgId ?? readEnv('LUMOAUTH_ORG_ID', 'LUMO_ORG_ID') ?? '',
            customDomain: options.customDomain ?? readEnv('LUMOAUTH_CUSTOM_DOMAIN'),
        });
        this.baseUrl = this.address.baseUrl;
        this.orgId = this.address.orgId;
        this.configuredIssuer = options.issuer || undefined;
        this.kid = options.kid ?? 'key-1';
        // The one place where this client adds `traceparent`. The header is
        // added after a request is signed: the signature does not cover it.
        this.fetchFn = traceFetch(options.fetch, {
            traceparentProvider: options.traceparentProvider,
            origin: this.baseUrl,
        });
        this.timeout = options.timeout ?? 30_000;
    }

    /** What `JSON.stringify()` and `console.log()` show: public values, and never a secret, a key or a token. */
    toJSON(): Record<string, unknown> {
        return {
            baseUrl: this.baseUrl,
            orgId: this.orgId,
            agentIdentifier: this.agentIdentifier,
            kid: this.kid,
        };
    }

    /** @internal */
    [INSPECT](): string {
        return debugText('AAuthClient', this.toJSON());
    }

    /**
     * The organization's AAuth issuer URL: `{baseUrl}/orgs/{orgId}/api/v1`,
     * or the `issuer` option.
     *
     * LumoAuth names the AAuth issuer with the platform address on every
     * host, so on a custom domain it is NOT the bare domain and cannot be
     * derived. There this getter returns the `issuer` option, or the value
     * that {@link resolveIssuer} has read from the issuer metadata.
     *
     * @throws LumoAuthConfigError on a custom domain, before the issuer is known.
     */
    get issuer(): string {
        if (this.configuredIssuer) return this.configuredIssuer;
        if (!this.address.isCustomDomain) return `${this.baseUrl}/orgs/${this.orgId}/api/v1`;
        if (this.discoveredIssuer) return this.discoveredIssuer;
        throw new LumoAuthConfigError(
            'On a custom domain the AAuth issuer is read from the issuer metadata document. ' +
                'Call `await client.resolveIssuer()` first, or pass `issuer` to the constructor.',
        );
    }

    /**
     * The organization's AAuth issuer: the `iss` that an AAuth token names,
     * and the audience that an agent addresses.
     *
     * On the LumoAuth host this is {@link issuer}, without a request. On a
     * custom domain it is the `issuer` option, or the `issuer` member of the
     * domain's AAuth issuer metadata, which is fetched once and cached.
     */
    async resolveIssuer(): Promise<string> {
        if (this.configuredIssuer || !this.address.isCustomDomain) return this.issuer;
        this.discoveredIssuer = await discoverAAuthIssuer(this.address, this.fetchFn);
        return this.discoveredIssuer;
    }

    /** The agent's public JWK derived from its private key. */
    get publicJwk(): AAuthJwk {
        return publicJwkFromPrivateKey(this.privateKeyPem, this.kid);
    }

    /**
     * RFC 7638 thumbprint of the agent's public key. A resource names this
     * value as `agent_jkt` when it asks for a resource token for the agent.
     */
    get publicJwkThumbprint(): string {
        return jwkThumbprint(this.publicJwk);
    }

    // ─── HTTP Message Signing ─────────────────────────────────────────

    /**
     * Create RFC 9421 signature headers for a request per the AAuth profile.
     * See `signRequest()` in `signing.ts` for the exact contract.
     */
    signRequest(method: string, url: string, options: SignRequestOptions = {}): Record<string, string> {
        return signRequest(this.privateKeyPem, method, url, options);
    }

    // ─── Token flows ──────────────────────────────────────────────────

    /**
     * Request an auth token (`request_type=auth` — direct authorization).
     *
     * Presents the resource token in the body and the agent token in the
     * `Agent-Auth` header (never in the body), signed with the key in the
     * agent token's `cnf`. If the server requires user consent it answers
     * 200 with `request_token` and `authorization_uri`, returned here as
     * `{ authorizationRequired: true, requestToken, authorizationUri }` —
     * redirect the user, then call `exchangeCode()` with the code delivered
     * to your `redirectUri`.
     */
    async requestAuthToken(params: {
        /** Resource token (`resource+jwt`) obtained from the target resource. */
        resourceToken: string;
        /**
         * Sent as the body field `scope`, which the server ignores for
         * `request_type=auth`: the scope of the auth token comes from the
         * resource token's `scope` claim.
         */
        scope?: string;
        /** The `agent+jwt` presented in `Agent-Auth`. */
        agentToken: string;
        /**
         * Redirect URI, required when the user has to consent (the server
         * answers 400 `invalid_request` without it). It must be registered
         * for the agent.
         */
        redirectUri?: string;
    }): Promise<AAuthTokenResponse | AAuthAuthorizationRequired> {
        this.requireAgentToken(params.agentToken);
        const body: Record<string, unknown> = {
            request_type: 'auth',
            resource_token: params.resourceToken,
        };
        if (params.scope) body.scope = params.scope;
        if (params.redirectUri) body.redirect_uri = params.redirectUri;

        const data = await this.tokenRequest(body, params.agentToken);

        if (!data.auth_token && (data.request_token || data.authorization_uri || data.auth_url)) {
            return {
                authorizationRequired: true,
                requestToken: data.request_token ?? '',
                authorizationUri: data.authorization_uri ?? data.auth_url ?? '',
                expiresIn: data.expires_in,
            };
        }
        return this.mapTokenResponse(data);
    }

    /**
     * Build the user-consent URL for a pending request token
     * (`GET {issuer}/aauth/agent/auth?request_token=…`). Prefer the
     * `authorizationUri` returned by `requestAuthToken()` when present.
     */
    buildConsentUrl(requestToken: string): string {
        return `${this.routeUrl('aauth.agentAuth')}?request_token=${encodeURIComponent(requestToken)}`;
    }

    /**
     * Exchange an authorization code for tokens (`request_type=code`) after
     * user consent. `redirectUri` must be the exact URI the code was
     * delivered to.
     */
    async exchangeCode(params: {
        code: string;
        redirectUri: string;
        agentToken: string;
    }): Promise<AAuthTokenResponse> {
        this.requireAgentToken(params.agentToken);
        const data = await this.tokenRequest(
            { request_type: 'code', code: params.code, redirect_uri: params.redirectUri },
            params.agentToken
        );
        return this.mapTokenResponse(data);
    }

    /**
     * Multi-hop token exchange (`request_type=exchange`): trade an upstream
     * auth token plus a downstream resource token for a new auth token with
     * an `act` actor chain (`act.agent` names the upstream agent, `act.sub`
     * the upstream user; at most 5 hops). Requires token exchange to be
     * enabled for the agent.
     */
    async exchangeToken(params: {
        /** The upstream `auth+jwt` addressed to this agent. */
        authToken: string;
        /** Resource token issued by the downstream resource to this agent. */
        resourceToken: string;
        agentToken: string;
    }): Promise<AAuthTokenResponse> {
        this.requireAgentToken(params.agentToken);
        const data = await this.tokenRequest(
            {
                request_type: 'exchange',
                auth_token: params.authToken,
                resource_token: params.resourceToken,
            },
            params.agentToken
        );
        return this.mapTokenResponse(data);
    }

    /**
     * Refresh an auth token (`request_type=refresh`). A resource token from
     * the same resource as the original grant is required. The scopes of
     * that grant are the ceiling: the resource token's `scope` claim may
     * narrow them, and `scope` narrows the result once more. A refresh never
     * widens the scope. The response carries no new refresh token (refresh
     * tokens are not rotated).
     */
    async refresh(params: {
        refreshToken: string;
        /** Resource token from the resource that the refresh token was granted for. */
        resourceToken: string;
        /**
         * Optional space-delimited scope. It narrows only: every scope must
         * be in the grant (and in the resource token's scope, when it has
         * one). A scope outside the grant is refused with 400
         * `invalid_scope`.
         */
        scope?: string;
        agentToken: string;
    }): Promise<AAuthTokenResponse> {
        this.requireAgentToken(params.agentToken);
        const body: Record<string, unknown> = {
            request_type: 'refresh',
            refresh_token: params.refreshToken,
            resource_token: params.resourceToken,
        };
        if (params.scope) body.scope = params.scope;
        const data = await this.tokenRequest(body, params.agentToken);
        return this.mapTokenResponse(data);
    }

    /**
     * Revoke an auth token (by its `jti`) or a refresh token (by value).
     * Always resolves `{ revoked: true }` — the server does not reveal
     * whether the token existed.
     */
    async revoke(params: {
        /** A refresh-token value, or an auth token's `jti`. */
        token: string;
        tokenType?: 'auth_token' | 'refresh_token';
        agentToken: string;
    }): Promise<{ revoked: boolean }> {
        this.requireAgentToken(params.agentToken);
        const url = this.routeUrl('aauth.tokenRevoke');
        const data = await this.signedPost(url, {
            token: params.token,
            token_type: params.tokenType ?? 'auth_token',
        }, params.agentToken);
        return { revoked: Boolean((data as { revoked?: boolean }).revoked ?? true) };
    }

    // ─── Signed requests to protected resources ───────────────────────

    /**
     * Make a signed, authenticated request to a protected resource.
     *
     * Carries the auth token as `Authorization: Bearer …` **and** an RFC
     * 9421 signature proving possession of the key bound in the token's
     * `cnf.jwk`. The signature covers the `authorization` component, so the
     * resource can verify both together.
     *
     * Returns the raw `fetch` Response.
     */
    async signedRequest(
        method: string,
        url: string,
        options: {
            /** The AAuth `auth+jwt` access token. */
            authToken: string;
            /** JSON body (for POST/PUT). */
            data?: unknown;
            /** Extra headers (not covered by the signature). */
            headers?: Record<string, string>;
        }
    ): Promise<Response> {
        const bodyStr = options.data != null ? JSON.stringify(options.data) : '';
        const authorization = `Bearer ${options.authToken}`;
        const sigHeaders = this.signRequest(method, url, { body: bodyStr, authorization });

        return this.doFetch(url, {
            method: method.toUpperCase(),
            headers: { Authorization: authorization, ...sigHeaders, ...(options.headers ?? {}) },
            body: bodyStr !== '' ? bodyStr : undefined,
        });
    }

    // ─── Verification (resource-server side) ──────────────────────────

    /**
     * Verify an `auth+jwt` against this organization's issuer JWKS.
     * See `verifyAuthToken()` for details (PoP still required!).
     */
    async verifyAuthToken(
        token: string,
        options: Omit<VerifyAuthTokenOptions, 'issuer' | 'fetch'> & { issuer?: string }
    ): Promise<AAuthTokenClaims> {
        return verifyAuthToken(token, {
            fetch: this.fetchFn,
            ...options,
            // The key set is fetched from the custom domain, when there is one.
            customDomain: options.customDomain ?? this.address.customDomain,
            issuer: options.issuer ?? (await this.resolveIssuer()),
        });
    }

    // ─── Discovery ────────────────────────────────────────────────────

    /** Fetch `{issuer}/.well-known/aauth-issuer`. */
    async discoverIssuer(): Promise<AAuthIssuerMetadata> {
        return this.getJson<AAuthIssuerMetadata>(this.routeUrl('aauth.issuerMetadata'));
    }

    /** Fetch `{issuer}/.well-known/aauth-agent` — metadata for all active agents. */
    async discoverAgents(): Promise<AAuthAgentMetadata[]> {
        return this.getJson<AAuthAgentMetadata[]>(this.routeUrl('aauth.agentMetadata'));
    }

    /** Fetch `{resourceUrl}/.well-known/aauth-resource` from a resource server. */
    async discoverResource(resourceUrl: string): Promise<AAuthResourceMetadata | AAuthResourceMetadata[]> {
        const base = resourceUrl.replace(/\/+$/, '');
        return this.getJson<AAuthResourceMetadata | AAuthResourceMetadata[]>(`${base}/.well-known/aauth-resource`);
    }

    // ─── Internals ────────────────────────────────────────────────────

    private requireAgentToken(agentToken: string): void {
        if (!agentToken) {
            throw new AAuthError(
                'agentToken is required — the /agent/token endpoint authenticates the agent via the Agent-Auth header.',
                'invalid_request'
            );
        }
    }

    private tokenUrl(): string {
        return this.routeUrl('aauth.agentToken');
    }

    /** Absolute URL for an org-scoped route from the shared registry. */
    private routeUrl(name: RouteName): string {
        return this.address.url(name);
    }

    private async tokenRequest(body: Record<string, unknown>, agentToken: string): Promise<RawTokenResponse> {
        return (await this.signedPost(this.tokenUrl(), body, agentToken)) as RawTokenResponse;
    }

    private async signedPost(url: string, body: Record<string, unknown>, agentToken: string): Promise<unknown> {
        if (!this.address.hasOrganization) {
            throw new LumoAuthConfigError('orgId is required for AAuth token operations');
        }
        const bodyStr = JSON.stringify(body);
        const headers = this.signRequest('POST', url, { body: bodyStr, agentToken });

        const response = await this.doFetch(url, { method: 'POST', headers, body: bodyStr }, MAX_ANSWER_BYTES);
        const text = await response.text();
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = undefined;
        }

        if (!response.ok) {
            const err = (parsed ?? {}) as { error?: string; error_description?: string };
            throw new AAuthError(
                err.error_description ?? err.error ?? `AAuth request failed: HTTP ${response.status}`,
                err.error ?? 'aauth_error',
                response.status,
                parsed ?? text
            );
        }
        return parsed ?? {};
    }

    private mapTokenResponse(data: RawTokenResponse): AAuthTokenResponse {
        if (!data.auth_token) {
            throw new AAuthError('Token response missing auth_token', 'invalid_response', undefined, { members: Object.keys(data) });
        }
        const result: AAuthTokenResponse = {
            requestType: (data.request_type ?? 'auth') as AAuthTokenResponse['requestType'],
            authToken: data.auth_token,
            expiresIn: data.expires_in ?? 0,
            tokenType: data.token_type ?? 'auth+jwt',
        };
        if (data.refresh_token) result.refreshToken = data.refresh_token;
        return result;
    }

    private async getJson<T>(url: string): Promise<T> {
        const response = await this.doFetch(url, { headers: { Accept: 'application/json' } }, MAX_DOCUMENT_BYTES);
        if (!response.ok) {
            throw new AAuthError(`Discovery request failed: HTTP ${response.status}`, 'discovery_failed', response.status);
        }
        return (await response.json()) as T;
    }

    /**
     * With `maxBytes`, the body of the answer is read here, within that limit
     * and the timeout. Without it, the answer goes to the application as it is.
     */
    private async doFetch(url: string, init: RequestInit, maxBytes?: number): Promise<Response> {
        const send = maxBytes === undefined ? this.fetchFn : boundedFetch(this.fetchFn, { maxBytes, timeoutMs: null });
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.timeout);
        try {
            return await send(url, { ...init, signal: controller.signal });
        } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') {
                throw new LumoAuthNetworkError(`Request to ${url} timed out after ${this.timeout}ms`, error);
            }
            throw new LumoAuthNetworkError(
                `Network request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
                error
            );
        } finally {
            clearTimeout(timeoutId);
        }
    }
}

export type { AAuthKeypair };
