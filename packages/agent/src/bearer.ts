// ─── Bearer authentication for an API ─────────────────────────────────
//
// The part that every web framework package shares: read the Authorization
// header, verify the access token locally, and build the answer to a refused
// request and the principal that a handler sees. `requireAccessToken` of
// @lumoauth/express and `withAccessToken` of @lumoauth/nextjs are thin
// layers over this file. sdk-contract/vectors/resource-server-bearer.json
// holds the rules.
//
// The default is strict. A token for another resource is refused, whoever
// signed it. UserInfo is never asked: it answers for a token of LumoAuth's
// own API and says nothing about this API's audience.

import {
    LumoAuthAddress,
    LumoAuthConfigError,
    logLumoAuthFailure,
    lumoAuthFailureAnswer,
    normalizeCustomDomain,
    readEnv,
    type AuthorizationDetail,
} from '@lumoauth/shared';
import {
    AccessTokenError,
    InMemoryDpopReplayCache,
    accessTokenScopes,
    dpopMaxAgeSeconds,
    parseAuthorizationHeader,
    verifyAccessToken,
    type AccessTokenClaims,
    type ActorClaim,
    type SubjectOrigin,
    subjectOriginOf,
    type DpopReplayCache,
    type JwksCache,
} from './access-token';

/** The options of the bearer middleware of every framework package. */
export interface AccessTokenAuthOptions {
    /**
     * The resource identifier of this API: the value that a client sends as
     * `resource` when it asks for a token, and that the token carries in
     * `aud`. For a registered MCP server it is the server's Resource URI.
     * Defaults to `process.env.LUMOAUTH_AUDIENCE`. Required: there is no
     * default audience and no way to switch the check off.
     */
    audience?: string;
    /** Scopes that every request must carry, all of them: a list, or one space-separated string. Compared exactly. */
    requiredScopes?: string | readonly string[];
    /** Base URL of LumoAuth. Defaults to `process.env.LUMOAUTH_URL`, then `https://app.lumoauth.dev`. */
    baseUrl?: string;
    /** Organization slug. Defaults to `process.env.LUMOAUTH_ORG_ID`. Not needed with `customDomain`. */
    orgId?: string;
    /** The organization's custom domain. Defaults to `process.env.LUMOAUTH_CUSTOM_DOMAIN`. The issuer is then the bare domain. */
    customDomain?: string;
    /** The trusted issuer, when it is not the organization's default issuer. */
    issuer?: string;
    /** Refuse every token that is not DPoP-bound. Default `false`. */
    requireDpop?: boolean;
    /**
     * The public origin of this API, for example `https://api.example.com`.
     * Set it when the application sits behind a proxy: the `htu` of a DPoP
     * proof is compared with this origin and the request path.
     */
    publicOrigin?: string;
    /** The URL of this API's protected resource metadata (RFC 9728), added to `WWW-Authenticate` as `resource_metadata`. */
    resourceMetadata?: string;
    /** Custom fetch implementation, for the organization's key set. */
    fetch?: typeof globalThis.fetch;
    /** A key set cache of your own. Default: one per process. */
    jwksCache?: JwksCache;
    /** A replay cache for DPoP proofs of your own, for an API that runs in several processes. Default: in memory. */
    replayCache?: DpopReplayCache;
    /**
     * The oldest DPoP proof that is accepted, in whole seconds since its
     * `iat`. Default 60. Raise it up to 300 for callers whose clocks run
     * behind; a value above 300 is a `LumoAuthConfigError`. A proof is
     * remembered for this time plus 60 seconds, so that it passes once.
     */
    dpopMaxAgeSeconds?: number;
}

/**
 * Who calls, from the verified claims of the access token only.
 * `token` is the raw access token, for calls that the API makes as the
 * caller. It is not enumerable, so `JSON.stringify` and a spread leave it
 * out, and Node's `console.log` does not print it.
 */
export interface AccessTokenPrincipal {
    /** The subject: the user's ID, or `agent_<agent id>` for an agent. */
    sub: string;
    /** The scopes of the token. */
    scopes: string[];
    /** The scopes as one space-separated string. */
    scope: string;
    /** The client that the token was issued to. */
    clientId: string | null;
    /** `true` when the caller is an agent. */
    isAgent: boolean;
    /** The agent's ID (`agt_…`) when the caller is an agent, else `null`. */
    agentId: string | null;
    /** The actor chain of a delegated token, else `null`. */
    act: ActorClaim | null;
    /**
     * For a user of an outside identity provider: the provider (`iss`) and
     * the user's subject there (`sub`). Else `null`. `sub` of the principal
     * is LumoAuth's id of that user.
     */
    subjectOrigin: SubjectOrigin | null;
    /** The roles of the token, when it carries them. */
    roles: string[];
    /** The capabilities of the token, when it carries them. */
    capabilities: string[];
    /** RFC 9396 authorization details, when the token carries them. */
    authorizationDetails: AuthorizationDetail[];
    /** `true` when the token is DPoP-bound and its proof was verified. */
    dpopBound: boolean;
    /** Every verified claim. */
    claims: AccessTokenClaims;
    /** The raw access token. */
    readonly token: string;
    /** `true` when the token carries `scope`. */
    hasScope(scope: string): boolean;
}

/** One incoming request, as a framework hands it over. */
export interface IncomingBearerRequest {
    method: string;
    /** The request URL as the server saw it: absolute, or a path with a query. */
    url: string;
    /** The origin of the request as the server saw it, when `url` is a path. */
    origin?: string;
    /** The `Authorization` header. */
    authorization: string | null | undefined;
    /** The `DPoP` header. */
    dpop: string | null | undefined;
}

/** The answer to a refused request. It never says which check failed, and never holds the token. */
export interface BearerRefusal {
    ok: false;
    status: 401 | 403 | 503;
    headers: Record<string, string>;
    body: { error: string; error_description: string };
}

export type BearerResult = { ok: true; principal: AccessTokenPrincipal } | BearerRefusal;

/** Checks requests against one configuration. */
export interface BearerAuthenticator {
    /** The audience that tokens must carry. */
    readonly audience: string;
    /** The scopes that every request must carry. */
    readonly requiredScopes: readonly string[];
    authenticate(request: IncomingBearerRequest): Promise<BearerResult>;
}

function scopeList(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    if (typeof value === 'string') return value.split(' ').filter(Boolean);
    if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value.filter(Boolean);
    throw new LumoAuthConfigError('requiredScopes must be a list of strings, or one space-separated string.');
}

function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * The `resourceMetadata` option of a bearer middleware: the address of the
 * API's protected resource metadata (RFC 9728), which a 401 challenge
 * carries as `resource_metadata`.
 *
 * @returns the address, or `undefined` when the option is not set.
 * @throws LumoAuthConfigError for a value that is not one `https://` or
 *   `http://` address. A quote, a backslash, a space or a control
 *   character is refused, because the value is written into a header.
 */
export function resourceMetadataUrl(option: unknown): string | undefined {
    if (option === undefined || option === null || option === '') return undefined;
    let valid = typeof option === 'string' && /^https?:\/\/[^\s"\\\u0000-\u001f\u007f]+$/i.test(option);
    if (valid) {
        try {
            valid = new URL(option as string).host !== '';
        } catch {
            valid = false;
        }
    }
    if (!valid) {
        throw new LumoAuthConfigError(
            'resourceMetadata must be the address of the protected resource metadata of this API, ' +
                'such as https://api.example.com/.well-known/oauth-protected-resource.',
        );
    }
    return option as string;
}

function quoted(value: string): string {
    return `"${value.replace(/["\\\r\n]/g, '')}"`;
}

function principalOf(claims: AccessTokenClaims, token: string): AccessTokenPrincipal {
    const scopes = accessTokenScopes(claims);
    const isAgent = claims.is_agent === true;
    const sub = typeof claims.sub === 'string' ? claims.sub : '';
    const agentId =
        typeof claims.agent_id === 'string' && claims.agent_id !== ''
            ? claims.agent_id
            : isAgent && sub.startsWith('agent_')
              ? sub.slice('agent_'.length)
              : null;
    const principal = {
        sub,
        scopes,
        scope: scopes.join(' '),
        clientId: typeof claims.client_id === 'string' ? claims.client_id : null,
        isAgent,
        agentId,
        act: typeof claims.act === 'object' && claims.act !== null ? claims.act : null,
        subjectOrigin: subjectOriginOf(claims.subject_origin),
        roles: strings(claims.roles),
        capabilities: strings(claims.capabilities),
        authorizationDetails: Array.isArray(claims.authorization_details) ? claims.authorization_details : [],
        dpopBound: typeof claims.cnf?.jkt === 'string' && claims.cnf.jkt !== '',
        claims,
        hasScope: (scope: string) => scopes.includes(scope),
    } as AccessTokenPrincipal;
    Object.defineProperty(principal, 'token', { value: token, enumerable: false, writable: false });
    Object.defineProperty(principal, 'hasScope', { enumerable: false });
    return principal;
}

/**
 * Check the configuration once and return the object that checks requests.
 * Call it when the application starts, so that a missing audience stops the
 * start and not the first request.
 *
 * @throws LumoAuthConfigError when no audience is set, when the organization
 *   is not known, or when `requiredScopes` is not a list of strings.
 */
export function createBearerAuthenticator(options: AccessTokenAuthOptions = {}): BearerAuthenticator {
    const audience = options?.audience || readEnv('LUMOAUTH_AUDIENCE');
    if (typeof audience !== 'string' || audience === '') {
        throw new LumoAuthConfigError(
            'Set the audience to the Resource URI of this API, by the `audience` option or by LUMOAUTH_AUDIENCE. ' +
                'An access token is accepted only when its `aud` contains this value.',
        );
    }
    const requiredScopes = scopeList(options.requiredScopes);

    const customDomain = normalizeCustomDomain(options.customDomain || readEnv('LUMOAUTH_CUSTOM_DOMAIN'));
    let trust: { issuer?: string; customDomain?: string };
    if (customDomain) {
        trust = { customDomain, issuer: options.issuer };
    } else if (options.issuer) {
        trust = { issuer: options.issuer };
    } else {
        const orgId = options.orgId || readEnv('LUMOAUTH_ORG_ID', 'LUMO_ORG_ID');
        if (!orgId) {
            throw new LumoAuthConfigError(
                'The organization of the access tokens is not set. Set LUMOAUTH_ORG_ID (or LUMOAUTH_CUSTOM_DOMAIN), or pass orgId, customDomain or issuer.',
            );
        }
        const baseUrl = (options.baseUrl || readEnv('LUMOAUTH_URL') || 'https://app.lumoauth.dev').replace(/\/+$/, '');
        trust = { issuer: new LumoAuthAddress({ baseUrl, orgId }).issuer };
    }
    const publicOrigin = options.publicOrigin ? options.publicOrigin.replace(/\/+$/, '') : undefined;
    if (publicOrigin !== undefined && !/^https?:\/\/[^/]+$/i.test(publicOrigin)) {
        throw new LumoAuthConfigError('publicOrigin must be an origin such as https://api.example.com, without a path.');
    }
    // 60 seconds unless the option raises it; above 300 the application does not start.
    const maxAge = dpopMaxAgeSeconds(options.dpopMaxAgeSeconds);
    // One cache for this middleware: a proof is accepted once.
    const replayCache = options.replayCache ?? new InMemoryDpopReplayCache();
    const metadataUrl = resourceMetadataUrl(options.resourceMetadata);
    const metadata: Record<string, string> = metadataUrl ? { resource_metadata: metadataUrl } : {};

    const refuse = (status: 401 | 403 | 503, scheme: string, error: string | null, description: string, extra: Record<string, string> = {}): BearerRefusal => {
        const params = { ...(error ? { error } : {}), ...extra, ...metadata };
        const list = Object.entries(params).map(([name, value]) => `${name}=${quoted(value)}`);
        return {
            ok: false,
            status,
            headers: {
                'Cache-Control': 'no-store',
                ...(status === 503 ? {} : { 'WWW-Authenticate': list.length ? `${scheme} ${list.join(', ')}` : scheme }),
            },
            body: { error: error ?? 'invalid_token', error_description: description },
        };
    };

    async function authenticate(request: IncomingBearerRequest): Promise<BearerResult> {
        const defaultScheme = options.requireDpop ? 'DPoP' : 'Bearer';
        const parsed = parseAuthorizationHeader(request.authorization);
        if (!parsed || !/^(bearer|dpop)$/i.test(parsed.scheme)) {
            // RFC 6750 §3.1: no error code when the request carries no credential.
            return refuse(401, defaultScheme, null, 'An access token is required.');
        }
        const scheme = /^dpop$/i.test(parsed.scheme) ? 'DPoP' : 'Bearer';
        const refused = (): BearerRefusal => refuse(401, scheme, 'invalid_token', 'The access token is not accepted.');

        // `typ` is exactly at+jwt: an ID token and a transaction token are refused.
        const segments = parsed.token.split('.');
        if (segments.length !== 3) return refused();
        try {
            const header = JSON.parse(Buffer.from(segments[0], 'base64url').toString('utf8')) as { typ?: unknown };
            if (header === null || typeof header !== 'object' || header.typ !== 'at+jwt') return refused();
        } catch {
            return refused();
        }

        let url: string;
        try {
            const seen = new URL(request.url, request.origin ?? publicOrigin ?? 'http://localhost');
            url = publicOrigin ? `${publicOrigin}${seen.pathname}${seen.search}` : seen.href;
        } catch {
            return refused();
        }

        let claims: AccessTokenClaims;
        try {
            claims = await verifyAccessToken(parsed.token, {
                ...trust,
                resource: audience as string,
                requireDpop: options.requireDpop,
                fetch: options.fetch,
                jwksCache: options.jwksCache,
                replayCache,
                dpopMaxAgeSeconds: maxAge,
                dpop: { method: request.method, url, proof: request.dpop ?? null, authorizationScheme: parsed.scheme },
            });
        } catch (error) {
            if (error instanceof AccessTokenError) {
                if (error.code === 'jwks_fetch_failed') {
                    // The reason goes to the log; the caller gets a fixed sentence.
                    const failure = lumoAuthFailureAnswer(error);
                    if (failure) logLumoAuthFailure(failure, 'access token check');
                    return refuse(503, scheme, 'temporarily_unavailable', 'The access token cannot be checked now. Try again.');
                }
                // One answer for every failed check: the reason is not told.
                return refused();
            }
            throw error;
        }

        const principal = principalOf(claims, parsed.token);
        if (requiredScopes.some((scope) => !principal.scopes.includes(scope))) {
            return refuse(403, scheme, 'insufficient_scope', 'The access token lacks a required scope.', {
                scope: requiredScopes.join(' '),
            });
        }
        return { ok: true, principal };
    }

    return { audience, requiredScopes, authenticate };
}
