import {
    AuthModule,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthValidationError,
    TOKEN_TYPES,
    checkClientAuthentication,
    decodeJws,
    isJwsAlgorithm,
    oauthErrorFromResponse,
    pollTokenEndpoint,
    readJsonBody,
    scopeParameter,
    verifyJwsSignature,
    type JwsAlgorithm,
    type AuthModuleConfig,
    type ClientAttestationHeaders,
    type ClientAttestationOptions,
    type ClientAuthentication,
    type DpopProofProvider,
    type AuthorizationDetail,
    type RequestObjectParameters,
    type TokenPollingOptions,
    type TokenResponse,
    type TokenType,
} from '@lumoauth/shared';
import { IdTokenError, checkIdTokenClaims, type IdTokenClaims, type VerifyIdTokenOptions } from './id-token';
import { signingAlgorithm, toJwsPrivateKey, type ServerSigningKey } from './keys';

const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const CIBA_GRANT = 'urn:openid:params:grant-type:ciba';

/** Options of {@link BackendAuthModule.tokenExchange}. */
export interface ApplicationTokenExchangeOptions {
    /** The token to exchange, for example a user's access token issued to this application. */
    subjectToken: string;
    /** RFC 8693 type of `subjectToken`. Default: `TOKEN_TYPES.ACCESS_TOKEN`. */
    subjectTokenType?: TokenType;
    /**
     * A user or agent token that acts for the subject; the new token then
     * carries an `act` claim. Leave it out for a plain exchange (the new
     * token names this application as `client_id`). LumoAuth refuses an
     * application's own client-credentials token as actor (`invalid_grant`).
     */
    actorToken?: string;
    /** RFC 8693 type of `actorToken`. Default: `TOKEN_TYPES.ACCESS_TOKEN`. */
    actorTokenType?: TokenType;
    /** Space-separated scope values, or a list: at most those of the subject token. */
    scope?: string | string[];
    /** RFC 8707 `resource`: the API that the new token is for (its `aud`). One value. */
    resource?: string;
    /**
     * How the application authenticates: `'client_secret_post'` (default),
     * `'client_secret_basic'` or `'private_key_jwt'` (with `clientAssertion`).
     * Or pass `clientAuth` instead.
     */
    clientAuthentication?: 'client_secret_post' | 'client_secret_basic' | 'private_key_jwt';
    /** The client secret. Defaults to the backend's `clientSecret`. */
    clientSecret?: string;
    /**
     * An RFC 7523 client assertion for `private_key_jwt`, for example from
     * `ClientAssertionSigner.create(clientId, issuer)` of `@lumoauth/agent`.
     * A function is asked for a new one for every attempt. A fixed string
     * works for one request only, so it is refused with DPoP (a
     * `use_dpop_nonce` retry needs a new assertion).
     */
    clientAssertion?: string | (() => string | Promise<string>);
    /**
     * Any client authentication instead of `clientAuthentication`,
     * `clientSecret` and `clientAssertion`, for example `{ method:
     * 'private_key_jwt', privateKey, kid }` (a new assertion for every
     * attempt) or attestation (`clientAttestationAuth()`).
     */
    clientAuth?: ClientAuthentication;
    /**
     * A DPoP signer for this exchange (else the backend's `dpop`). Every
     * attempt carries a new proof, a `use_dpop_nonce` answer is retried once
     * with a new client assertion, and the new token is DPoP-bound
     * (`token_type: DPoP`).
     */
    dpop?: DpopProofProvider;
}

/** The token exchange answer (RFC 8693 §2.2.1). */
export interface TokenExchangeResponse extends TokenResponse {
    issued_token_type?: string;
}

/** Options of {@link BackendAuthModule.clientCredentials}. */
export interface ClientCredentialsOptions {
    /** Space-separated scope values, or a list. Without it the server grants the client's default scopes. */
    scope?: string | string[];
    /**
     * RFC 8707 `resource`: the absolute URL of the API that the token is for,
     * such as `https://api.example.com`. It becomes the token's `aud`. When
     * the application lists audience URIs, the address must be one of them or
     * start with one (otherwise `invalid_target`). Without it the token's
     * `aud` is the client ID. One value: LumoAuth keeps only the last of
     * repeated `resource` parameters.
     */
    resource?: string;
    /** The application's client secret. Defaults to the backend's `clientSecret`. */
    clientSecret?: string;
    /** Another client authentication than the secret, for example `clientAttestationAuth()` or `private_key_jwt`. Not with `clientSecret`. */
    clientAuth?: ClientAuthentication;
}

/** {@link ClientAttestationOptions} with a server's key forms (PEM, `KeyObject`) for the instance key. */
export interface ServerClientAttestationOptions extends Omit<ClientAttestationOptions, 'instanceKey'> {
    instanceKey: ServerSigningKey;
}

/** Options of {@link BackendAuthModule.introspectToken}. */
export interface IntrospectTokenOptions {
    /** `access_token` or `refresh_token`: where the server looks first. */
    tokenTypeHint?: 'access_token' | 'refresh_token';
    /** The application's client secret. Defaults to the backend's `clientSecret`. */
    clientSecret?: string;
}

/** Options of {@link BackendAuthModule.introspect}. */
export interface IntrospectOptions extends ConfidentialClientOptions {
    /** `access_token` or `refresh_token`: where the server looks first. */
    tokenTypeHint?: 'access_token' | 'refresh_token';
}

/**
 * The introspection answer (RFC 7662 §2.2). An inactive, expired, revoked or
 * unknown token is only `{ active: false }`. For an active token the other
 * members are present when known.
 */
export interface TokenIntrospection {
    active: boolean;
    /** `Bearer` for access tokens, `refresh_token` for refresh tokens. */
    token_type?: string;
    /** Space-separated scope values. */
    scope?: string;
    client_id?: string | null;
    /** User ID, or `client_…` / `agent_…` for other subjects. */
    sub?: string;
    /** The user's email address (tokens of a user only). */
    username?: string;
    exp?: number;
    iat?: number;
    nbf?: number;
    iss?: string;
    aud?: string | string[];
    jti?: string;
    /** RFC 8693 actor of a delegated token, with earlier actors nested under `act`. */
    act?: Record<string, unknown>;
    /** RFC 9396: the authorization details that the token carries, when it was issued for some. */
    authorization_details?: AuthorizationDetail[];
    [member: string]: unknown;
}

/** The person a CIBA request is for: exactly one hint (OpenID CIBA Core §7.1). */
export interface BackchannelAuthorizeRequest {
    /** The person's email address or username. */
    loginHint?: string;
    /** An ID token that LumoAuth issued to this application for the person. */
    idTokenHint?: string;
    /** A signed JWT that names the person. */
    loginHintToken?: string;
    /** Space-separated scope values, or a list. Required. */
    scope: string | string[];
    /** A short text that the person sees on the prompt and on your screen, so they can match the two. */
    bindingMessage?: string;
    /** Seconds the request may wait for the person (a positive integer). */
    requestedExpiry?: number;
    /** Requested authentication context, for example `urn:lumoauth:acr:mfa`. */
    acrValues?: string;
}

/** Client authentication of a call that needs a confidential client. */
export interface ConfidentialClientOptions {
    /** Defaults to `client_secret_post` with the configured `clientSecret`. `none` is refused. */
    clientAuth?: ClientAuthentication;
}

/** The CIBA authentication request answer (OpenID CIBA Core §7.3). */
export interface BackchannelAuthorization {
    /** The ID of the request, to poll with. */
    authReqId: string;
    /** Seconds until the request expires. */
    expiresIn: number;
    /** Seconds to wait between polls (5 when the server names none). */
    interval: number;
    /** The server's answer as it came (snake_case members). */
    raw: Record<string, unknown>;
}

/**
 * Client metadata of a registration (RFC 7591 §2, OpenID Dynamic Client
 * Registration), in the protocol's snake_case names. LumoAuth refuses some
 * members with `invalid_client_metadata`, for example grant types other than
 * `authorization_code` and `refresh_token`.
 */
export interface ClientRegistrationMetadata {
    redirect_uris?: string[];
    client_name?: string;
    grant_types?: string[];
    response_types?: string[];
    token_endpoint_auth_method?: string;
    scope?: string;
    jwks_uri?: string;
    jwks?: { keys: unknown[] };
    [member: string]: unknown;
}

/**
 * The registration answer (RFC 7591 §3.2.1). `client_secret` (confidential
 * clients) and `registration_access_token` are shown only here: store them
 * as secrets and never log them.
 */
export interface ClientRegistrationResponse extends ClientRegistrationMetadata {
    client_id: string;
    client_secret?: string;
    client_secret_expires_at?: number;
    client_id_issued_at?: number;
    /** Bearer token for `getClientConfiguration()`. */
    registration_access_token?: string;
    registration_client_uri?: string;
}

/** Options of {@link BackendAuthModule.registerClient}. */
export interface RegisterClientOptions {
    /**
     * An initial access token of the organization (`iat_…`), sent as
     * `Authorization: Bearer`. Needed unless the organization allows open
     * registration.
     */
    initialAccessToken?: string;
}

/** Options of {@link BackendAuthModule.createRequestObject}. */
export interface RequestObjectOptions {
    /** The application's private key: PEM, a Node `KeyObject`, a private JWK or a Web Crypto key. Its public key is registered on the application. */
    key: ServerSigningKey;
    /**
     * One of RS256–RS512, PS256–PS512, ES256–ES512 (what LumoAuth lists in
     * `request_object_signing_alg_values_supported`). Default: the key's
     * `alg`, else ES256/ES384/ES512 by curve, PS256 for RSA.
     */
    alg?: JwsAlgorithm;
    /** `kid` of the registered public key. Recommended: LumoAuth then picks the key at once. */
    kid?: string;
    /** Another client ID than the backend's `clientId`. */
    clientId?: string;
    /** Seconds until `exp`, 1–600. Default 300. */
    lifetime?: number;
    /** The `aud`. Default: the organization's issuer identifier. */
    audience?: string;
}

/** Options of {@link BackendAuthModule.pollBackchannelToken}. */
export interface PollBackchannelTokenOptions extends TokenPollingOptions, ConfidentialClientOptions {}

/**
 * `lumo.auth` of `@lumoauth/backend`: the OAuth calls of `AuthModule`, plus
 * the two that need the application's client secret and therefore run only
 * on a server: the client credentials grant and token introspection, and the
 * check of an ID token. Those two authenticate with the backend's `clientId` and `clientSecret`
 * (`client_secret_post`), never with the `secretKey` API key.
 */
export class BackendAuthModule extends AuthModule {
    private readonly defaultClientSecret: string | undefined;

    constructor(config: AuthModuleConfig & { clientSecret?: string }) {
        // A server-side client: every request to LumoAuth carries `traceparent`.
        super({ ...config, traceparent: config.traceparent ?? true });
        this.defaultClientSecret = config.clientSecret;
    }

    /**
     * A call that names no `clientAuth` (device authorization, PAR, the
     * polls) authenticates with the backend's client secret
     * (`client_secret_post`); without a secret the client is public.
     */
    protected override defaultClientAuthentication(): ClientAuthentication {
        return this.defaultClientSecret
            ? { method: 'client_secret_post', clientSecret: this.defaultClientSecret }
            : { method: 'none' };
    }

    /**
     * Verify the `id_token` of a sign-in and return its claims. Do it before
     * you read who signed in from it, and always when the token came through
     * a browser or another service.
     *
     * Checks the signature against the organization's keys (found through its
     * discovery document, cached, and read again for an unknown `kid`),
     * `alg` (RS*, PS* and ES* only; never `none` or HMAC), `typ` (an access
     * token or a logout token is refused), `iss`, `aud` = the client ID,
     * `azp`, `sub`, `exp`, `iat` and, when given, `nonce` (OpenID Connect
     * Core 1.0 §3.1.3.7).
     *
     * An ID token says who signed in to YOUR application. It is not an access
     * token; an API verifies access tokens (`@lumoauth/agent`,
     * `@lumoauth/express`).
     *
     * @throws {IdTokenError} when the token is refused; `code` says why, and
     *   `TOKEN_KEYS_UNAVAILABLE` means that the keys could not be read.
     * @throws {LumoAuthConfigError} without a client ID, or with an empty `nonce`.
     *
     * @example
     * ```ts
     * const tokens = await lumo.auth.exchangeCodeForTokens({ code, codeVerifier, redirectUri });
     * const { sub, email } = await lumo.auth.verifyIdToken(tokens.id_token!, { nonce: session.nonce });
     * ```
     */
    async verifyIdToken(token: string, options: VerifyIdTokenOptions = {}): Promise<IdTokenClaims> {
        const clientId = options.clientId ?? this.clientId;
        if (!clientId) throw new LumoAuthConfigError('verifyIdToken() needs the clientId: it is the aud of the ID token.');
        const { nonce } = options;
        if ('nonce' in options && (typeof nonce !== 'string' || nonce === '')) {
            // A lost session value, not "no nonce".
            throw new LumoAuthConfigError('verifyIdToken(): nonce must be the value that you sent with the sign-in.');
        }

        const parts = decodeJws(token);
        if (!parts) throw new IdTokenError('The ID token is not a compact JWS.', 'ID_TOKEN_MALFORMED');
        const { typ, alg, kid, crit } = parts.header;
        if (typ !== undefined && !(typeof typ === 'string' && typ.toLowerCase() === 'jwt')) {
            // at+jwt is an access token, logout+jwt a logout token: both can
            // carry this client's ID as their aud.
            throw new IdTokenError('This is not an ID token (typ).', 'ID_TOKEN_WRONG_TYPE');
        }
        if (crit !== undefined) throw new IdTokenError('The ID token uses an extension that is not supported (crit).', 'ID_TOKEN_MALFORMED');
        if (!isJwsAlgorithm(alg)) throw new IdTokenError('The algorithm of the ID token is not accepted (RS*, PS* and ES* only).', 'ID_TOKEN_BAD_ALG');

        let jwk: JsonWebKey | undefined;
        try {
            jwk = typeof kid === 'string' && kid !== '' ? await this.issuerKey(kid) : undefined;
        } catch (error) {
            throw new IdTokenError("The organization's signing keys could not be read.", 'TOKEN_KEYS_UNAVAILABLE', error);
        }
        if (!jwk) throw new IdTokenError('The organization has no key with the kid of the ID token.', 'TOKEN_UNKNOWN_KEY');
        if (jwk.kty !== (alg.startsWith('ES') ? 'EC' : 'RSA') || (jwk.alg !== undefined && jwk.alg !== alg)) {
            throw new IdTokenError(`The signing key does not fit the algorithm ${alg}.`, 'ID_TOKEN_BAD_ALG');
        }
        if (!(await verifyJwsSignature(parts, jwk, alg))) {
            throw new IdTokenError('The signature of the ID token does not verify.', 'ID_TOKEN_BAD_SIGNATURE');
        }
        return checkIdTokenClaims(parts.payload, {
            issuer: this.address.issuer,
            clientId,
            nonce,
            clockSkew: options.clockSkew ?? 60,
        });
    }

    /**
     * Get an access token for the application itself (OAuth 2.0 client
     * credentials grant, `POST …/oauth/token`).
     *
     * @throws {LumoAuthConfigError} without a client ID or client secret.
     * @throws {LumoAuthApiError} when the server refuses: `code` is the
     *   server's `error`, for example `invalid_client`, `invalid_scope`,
     *   `invalid_target` or `unauthorized_client`.
     *
     * @example
     * ```ts
     * const { access_token } = await lumo.auth.clientCredentials({
     *   scope: 'reports:read',
     *   resource: 'https://api.example.com',
     * });
     * ```
     */
    async clientCredentials(options: ClientCredentialsOptions = {}): Promise<TokenResponse> {
        if (options.clientAuth && options.clientSecret) {
            throw new LumoAuthConfigError('clientCredentials(): pass clientSecret or clientAuth, not both.');
        }
        const clientAuth = options.clientAuth ? this.confidentialClientAuthentication('clientCredentials', options.clientAuth) : undefined;
        const body = clientAuth ? new URLSearchParams() : this.clientForm('clientCredentials', options.clientSecret);
        body.set('grant_type', 'client_credentials');
        const scope = scopeParameter(options.scope);
        if (scope) body.set('scope', scope);
        if (options.resource) body.set('resource', options.resource);
        if (!clientAuth) return this.postTokenRequest(body);
        // Built for every attempt: a DPoP nonce retry needs a new client assertion.
        return this.postForm<TokenResponse>(
            this.routeUrl('oauth.token'),
            async () => {
                const attempt = new URLSearchParams(body);
                const headers: Record<string, string> = {};
                await this.applyClientAuth(clientAuth, this.clientId, attempt, headers, 'clientCredentials');
                return { body: attempt, headers };
            },
            'Token request',
            'TOKEN_ERROR',
            {},
            { dpop: true },
        );
    }

    /**
     * As in `@lumoauth/client`, and the instance key may also be PEM or a
     * Node `KeyObject`.
     */
    override async clientAttestationHeaders(options: ServerClientAttestationOptions): Promise<ClientAttestationHeaders> {
        return super.clientAttestationHeaders({ ...options, instanceKey: toJwsPrivateKey(options?.instanceKey, 'clientAttestationHeaders') });
    }

    /** As in `@lumoauth/client`, and the instance key may also be PEM or a Node `KeyObject`. */
    override clientAttestationAuth(options: ServerClientAttestationOptions): ClientAuthentication {
        return { method: 'attest_jwt_client_auth', attestationHeaders: () => this.clientAttestationHeaders(options) };
    }

    /**
     * Ask whether a token is active and what it carries (RFC 7662,
     * `POST …/oauth/introspect`).
     *
     * LumoAuth answers only about tokens that were issued to the calling
     * application, or whose `aud` names it. Any other token, like an
     * expired, revoked or unknown one, is `{ active: false }`: a result,
     * never an error.
     *
     * @param options.clientAuth How the application authenticates. Defaults
     *   to `client_secret_post` with the configured `clientSecret`; any
     *   confidential method works (`client_secret_basic`, `private_key_jwt`,
     *   `attest_jwt_client_auth`). `none` is refused.
     * @throws {LumoAuthConfigError} without a token, a client ID or a
     *   confidential client authentication.
     * @throws {LumoAuthAuthenticationError} `invalid_client` (401): wrong
     *   credentials or a public client.
     * @throws {LumoAuthApiError} for another refusal, such as `invalid_request` (400).
     *
     * @example
     * ```ts
     * const info = await lumo.auth.introspect(token, { tokenTypeHint: 'access_token' });
     * if (!info.active) return res.status(401).end();
     * ```
     */
    async introspect(token: string, options: IntrospectOptions = {}): Promise<TokenIntrospection> {
        if (!token) {
            throw new LumoAuthConfigError('introspect() needs the token to look up.');
        }
        const clientAuth = this.confidentialClientAuthentication('introspect', options.clientAuth);
        const body = new URLSearchParams({ token });
        if (options.tokenTypeHint) body.set('token_type_hint', options.tokenTypeHint);
        const headers: Record<string, string> = {};
        await this.applyClientAuth(clientAuth, this.clientId, body, headers, 'introspect');
        return this.postForm<TokenIntrospection>(this.routeUrl('oauth.introspect'), body, 'Token introspection', 'INTROSPECTION_ERROR', headers);
    }

    /**
     * {@link introspect} with the client secret as the only client
     * authentication (`client_secret_post`): the configured `clientSecret`,
     * or `options.clientSecret`. Kept for existing code.
     *
     * @throws as {@link introspect}.
     */
    async introspectToken(token: string, options: IntrospectTokenOptions = {}): Promise<TokenIntrospection> {
        if (!token) {
            throw new LumoAuthConfigError('introspectToken() needs the token to look up.');
        }
        const secret = options.clientSecret ?? this.defaultClientSecret;
        if (!secret) {
            throw new LumoAuthConfigError(
                "introspectToken() needs the application's client secret: set clientSecret in the LumoAuthBackend configuration, or pass it.",
            );
        }
        return this.introspect(token, {
            tokenTypeHint: options.tokenTypeHint,
            clientAuth: { method: 'client_secret_post', clientSecret: secret },
        });
    }

    /**
     * Exchange a token as this application (OAuth 2.0 token exchange, RFC
     * 8693, `POST …/oauth/token`), with the application's own client
     * authentication. The application needs token exchange switched on.
     * An agent acting for a user uses `delegation.exchange()` instead.
     *
     * @throws {LumoAuthConfigError} without a client ID, a credential or a subject token.
     * @throws {LumoAuthApiError} when the server refuses: `invalid_grant`
     *   (a subject or actor token that is not accepted), `invalid_scope`,
     *   `invalid_target`, `unauthorized_client` (token exchange is off for
     *   the application), `invalid_client`.
     *
     * @example
     * ```ts
     * const { access_token } = await lumo.auth.tokenExchange({
     *   subjectToken: userAccessToken,
     *   resource: 'https://inventory.example.com',
     *   scope: 'inventory:read',
     * });
     * ```
     */
    async tokenExchange(options: ApplicationTokenExchangeOptions): Promise<TokenExchangeResponse> {
        if (!options?.subjectToken) {
            throw new LumoAuthConfigError('tokenExchange() needs subjectToken.');
        }
        if (!this.clientId) {
            throw new LumoAuthConfigError("tokenExchange() needs the application's clientId in the LumoAuthBackend configuration.");
        }
        const clientAuth = this.exchangeClientAuthentication(options);
        const dpop = options.dpop ?? this.dpop;
        // A fixed credential works for one request; a DPoP nonce retry is a second one.
        if (
            dpop &&
            ((clientAuth.method === 'private_key_jwt' && 'clientAssertion' in clientAuth && typeof clientAuth.clientAssertion === 'string') ||
                (clientAuth.method === 'attest_jwt_client_auth' && typeof clientAuth.attestationHeaders !== 'function'))
        ) {
            throw new LumoAuthConfigError(
                'tokenExchange(): a fixed client assertion (or attestation pair) works for one request only, and with DPoP a use_dpop_nonce retry needs a new one. ' +
                    "Pass clientAuth: { method: 'private_key_jwt', privateKey } or clientAssertion as a function.",
            );
        }
        checkClientAuthentication(clientAuth, this.clientId, 'tokenExchange');

        const form = new URLSearchParams();
        form.set('grant_type', TOKEN_EXCHANGE_GRANT);
        form.set('subject_token', options.subjectToken);
        form.set('subject_token_type', options.subjectTokenType ?? TOKEN_TYPES.ACCESS_TOKEN);
        if (options.actorToken) {
            form.set('actor_token', options.actorToken);
            form.set('actor_token_type', options.actorTokenType ?? TOKEN_TYPES.ACCESS_TOKEN);
        }
        const scope = scopeParameter(options.scope);
        if (scope) form.set('scope', scope);
        if (options.resource) form.set('resource', options.resource);
        // Built for every attempt: the retry after use_dpop_nonce signs a new assertion.
        return this.postForm<TokenExchangeResponse>(
            this.routeUrl('oauth.token'),
            async () => {
                const body = new URLSearchParams(form);
                const headers: Record<string, string> = {};
                await this.applyClientAuth(clientAuth, this.clientId, body, headers, 'tokenExchange');
                return { body, headers };
            },
            'Token exchange',
            'TOKEN_ERROR',
            {},
            { dpop: dpop ?? false },
        );
    }

    /** The client authentication of a token exchange, from `clientAuth` or the older options. */
    private exchangeClientAuthentication(options: ApplicationTokenExchangeOptions): ClientAuthentication {
        if (options.clientAuth) {
            if (options.clientAuthentication || options.clientSecret || options.clientAssertion) {
                throw new LumoAuthConfigError('tokenExchange(): pass clientAuth, or clientAuthentication with clientSecret / clientAssertion, not both.');
            }
            return options.clientAuth;
        }
        const method = options.clientAuthentication ?? 'client_secret_post';
        if (method === 'private_key_jwt') {
            if (!options.clientAssertion) {
                throw new LumoAuthConfigError("tokenExchange() with 'private_key_jwt' needs clientAssertion.");
            }
            return { method: 'private_key_jwt', clientAssertion: options.clientAssertion };
        }
        if (method === 'client_secret_basic' || method === 'client_secret_post') {
            const secret = options.clientSecret ?? this.defaultClientSecret;
            if (!secret) {
                throw new LumoAuthConfigError(
                    "tokenExchange() needs the application's client secret: set clientSecret in the LumoAuthBackend configuration, or pass it.",
                );
            }
            return { method, clientSecret: secret };
        }
        throw new LumoAuthConfigError(`tokenExchange(): unknown clientAuthentication '${String(method)}'.`);
    }

    // ── Signed request objects (JAR, RFC 9101) ───────────────────────

    /**
     * Sign authorization request parameters into a request object (RFC
     * 9101): header `typ: oauth-authz-req+jwt`, `alg`, `kid`; claims = the
     * parameters plus `iss` and `client_id` = the client ID, `aud` = the
     * organization's issuer identifier, `iat`, `nbf` (now), `exp` (default 5
     * minutes, at most 10) and a random `jti`. Parameters with the value
     * `undefined` are left out. Send it by PAR (`pushAuthorizationRequest({
     * request })`) or as the `request` parameter; `buildAuthorizationUrl({
     * requestObject })` does either.
     *
     * The application needs its public key registered (`jwks` or `jwks_uri`).
     * A FAPI 2 Message Signing (FAPI 2.0 Advanced) application must send one.
     *
     * @throws {LumoAuthConfigError} without a key or a client ID; for a
     *   lifetime outside 1–600 seconds; for a parameter that the SDK sets
     *   (`iss`, `aud`, `iat`, `nbf`, `exp`, `jti`) or that a request object
     *   may not carry (`request`, `request_uri`), or a `client_id` of another
     *   client; for a public key or one that does not fit `alg`.
     *
     * @example
     * ```ts
     * const { url, codeVerifier, state } = await lumo.auth.buildAuthorizationUrl({
     *   redirectUri: 'https://app.example.com/auth/callback',
     *   usePar: true,
     *   requestObject: (params) => lumo.auth.createRequestObject(params, { key: process.env.LUMOAUTH_CLIENT_PRIVATE_KEY!, kid: 'app-2026-11' }),
     * });
     * ```
     */
    override async createRequestObject(params: RequestObjectParameters, options: RequestObjectOptions): Promise<string> {
        if (!options?.key) {
            throw new LumoAuthConfigError("createRequestObject() needs the application's private key.");
        }
        const key = toJwsPrivateKey(options.key, 'createRequestObject');
        // A node:crypto key gives the algorithm when the caller names none.
        return super.createRequestObject(params, { ...options, key, alg: signingAlgorithm(key, options.alg, 'createRequestObject') });
    }

    // ── CIBA for an application (OpenID CIBA Core, poll mode) ────────

    /**
     * Ask a person to approve a sign-in on their own device (OpenID CIBA,
     * `POST …/oauth/bc-authorize`): a push prompt, or an email with a link
     * to the organization's sign-in requests page. Then call
     * {@link pollBackchannelToken}. For call centres and back offices: the
     * person is not in front of your application.
     *
     * The application must be confidential and have CIBA switched on.
     * LumoAuth never says whether the hint names an account: an unknown
     * person gets an answer of the same shape, and the poll then times out.
     *
     * @throws {LumoAuthConfigError} without exactly one hint, without a
     *   scope, for a `requestedExpiry` that is not a positive integer, or
     *   without a confidential client authentication.
     * @throws {LumoAuthPermissionDeniedError} `unauthorized_client`: CIBA is
     *   off for the application or not in the organization's plan.
     * @throws {LumoAuthAuthenticationError} `invalid_client`.
     * @throws {LumoAuthApiError} any other refusal, such as `invalid_scope`
     *   or `invalid_binding_message`.
     *
     * @example
     * ```ts
     * const request = await lumo.auth.backchannelAuthorize({
     *   loginHint: 'ada@example.com',
     *   scope: 'openid profile',
     *   bindingMessage: 'Call 4711',
     * });
     * const tokens = await lumo.auth.pollBackchannelToken(request.authReqId, request);
     * ```
     */
    async backchannelAuthorize(request: BackchannelAuthorizeRequest, options: ConfidentialClientOptions = {}): Promise<BackchannelAuthorization> {
        const hints: Array<[string, string | undefined]> = [
            ['login_hint', request?.loginHint],
            ['id_token_hint', request?.idTokenHint],
            ['login_hint_token', request?.loginHintToken],
        ];
        const given = hints.filter(([, value]) => typeof value === 'string' && value !== '');
        if (given.length !== 1) {
            throw new LumoAuthConfigError('backchannelAuthorize() needs exactly one of loginHint, idTokenHint and loginHintToken.');
        }
        const scope = scopeParameter(request.scope);
        if (!scope) {
            throw new LumoAuthConfigError('backchannelAuthorize() needs a scope.');
        }
        const expiry = request.requestedExpiry;
        if (expiry !== undefined && (!Number.isInteger(expiry) || expiry <= 0)) {
            throw new LumoAuthConfigError('backchannelAuthorize(): requestedExpiry must be a positive whole number of seconds.');
        }
        const clientAuth = this.confidentialClientAuthentication('backchannelAuthorize', options.clientAuth);

        const body = new URLSearchParams();
        body.set(given[0][0], given[0][1] as string);
        body.set('scope', scope);
        if (request.bindingMessage) body.set('binding_message', request.bindingMessage);
        if (expiry !== undefined) body.set('requested_expiry', String(expiry));
        if (request.acrValues) body.set('acr_values', request.acrValues);
        const headers: Record<string, string> = {};
        await this.applyClientAuth(clientAuth, this.clientId, body, headers, 'backchannelAuthorize');

        const data = await this.postForm<Record<string, unknown>>(
            this.routeUrl('oauth.backchannelAuthorize'),
            body,
            'Backchannel authentication request',
            'CIBA_ERROR',
            headers,
        );
        if (typeof data.auth_req_id !== 'string' || data.auth_req_id === '' || typeof data.expires_in !== 'number') {
            throw new LumoAuthValidationError('The backchannel authentication answer lacks auth_req_id or expires_in.', [{ members: Object.keys(data ?? {}) }]);
        }
        return {
            authReqId: data.auth_req_id,
            expiresIn: data.expires_in,
            interval: typeof data.interval === 'number' && data.interval > 0 ? data.interval : 5,
            raw: data,
        };
    }

    /**
     * Poll the token endpoint until the person answered a CIBA request
     * (grant `urn:openid:params:grant-type:ciba`). The same rules as the
     * device flow: waits `interval` seconds (default 5) before each request,
     * keeps polling on `authorization_pending`, adds 5 seconds for good on
     * `slow_down`, stops at `expiresIn`. Pass the result of
     * {@link backchannelAuthorize} as the options to use its timings.
     *
     * @throws {LumoAuthApprovalDeniedError} when the person declined (`access_denied`).
     * @throws {LumoAuthApprovalTimeoutError} on `expired_token`, or when `expiresIn` passes.
     * @throws {LumoAuthApiError} for any other error answer, with the server's code.
     */
    async pollBackchannelToken(authReqId: string, options: PollBackchannelTokenOptions = {}): Promise<TokenResponse> {
        if (!authReqId) {
            throw new LumoAuthConfigError('pollBackchannelToken() needs the authReqId of backchannelAuthorize().');
        }
        const clientAuth = this.confidentialClientAuthentication('pollBackchannelToken', options.clientAuth);
        return pollTokenEndpoint<TokenResponse>(
            (signal) =>
                this.sendForm(
                    this.routeUrl('oauth.token'),
                    async () => {
                        const body = new URLSearchParams({ grant_type: CIBA_GRANT, auth_req_id: authReqId });
                        const headers: Record<string, string> = {};
                        await this.applyClientAuth(clientAuth, this.clientId, body, headers, 'pollBackchannelToken');
                        return { body, headers };
                    },
                    'CIBA token request',
                    { dpop: true, signal },
                ),
            options,
            'CIBA token request',
        );
    }

    // ── Dynamic client registration (RFC 7591, RFC 7592 read) ────────

    /**
     * Register an OAuth client (RFC 7591, `POST …/connect/register`), for
     * example an MCP client or an agent that registers itself. The
     * organization decides whether registration is open, needs an initial
     * access token, or is off. The request sends `initialAccessToken` as its
     * only credential, never the backend's `secretKey`.
     *
     * @returns The registration answer. Store `client_secret` and
     *   `registration_access_token` as secrets: LumoAuth shows them once.
     * @throws {LumoAuthConfigError} when `metadata` is not an object.
     * @throws {LumoAuthPermissionDeniedError} `access_denied`: registration
     *   is off for the organization (403), or the initial access token is
     *   missing or wrong (401).
     * @throws {LumoAuthApiError} `invalid_client_metadata` or
     *   `invalid_redirect_uri` (400), with the server's reason as the message.
     *
     * @example
     * ```ts
     * const client = await lumo.auth.registerClient(
     *   { client_name: 'Inventory agent', redirect_uris: ['https://agent.example.com/cb'] },
     *   { initialAccessToken: process.env.LUMOAUTH_INITIAL_ACCESS_TOKEN },
     * );
     * ```
     */
    async registerClient(metadata: ClientRegistrationMetadata, options: RegisterClientOptions = {}): Promise<ClientRegistrationResponse> {
        if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
            throw new LumoAuthConfigError('registerClient() needs the client metadata as an object.');
        }
        const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
        if (options.initialAccessToken) headers.Authorization = `Bearer ${options.initialAccessToken}`;
        const data = await this.sendJson('POST', this.routeUrl('oauth.registerClient'), headers, 'Client registration', 'REGISTRATION_ERROR', JSON.stringify(metadata));
        if (typeof data.client_id !== 'string' || data.client_id === '') {
            throw new LumoAuthValidationError('The registration answer lacks client_id.', [{ members: Object.keys(data) }]);
        }
        return data as ClientRegistrationResponse;
    }

    /**
     * Read the stored metadata of a registered client (RFC 7592 §2.1,
     * `GET …/connect/register/{clientId}`) with its registration access
     * token. The answer never carries the client secret or the token.
     *
     * @throws {LumoAuthConfigError} without a client ID or token.
     * @throws {LumoAuthApiError} `invalid_token` (401) for a wrong token,
     *   another client's token, or a token of another issuer.
     */
    async getClientConfiguration(clientId: string, registrationAccessToken: string): Promise<ClientRegistrationResponse> {
        if (!clientId || !registrationAccessToken) {
            throw new LumoAuthConfigError('getClientConfiguration() needs the client ID and its registration access token.');
        }
        const headers = { Accept: 'application/json', Authorization: `Bearer ${registrationAccessToken}` };
        const data = await this.sendJson('GET', this.address.url('oauth.getClientConfiguration', { clientId }), headers, 'Client configuration request', 'REGISTRATION_ERROR');
        return data as ClientRegistrationResponse;
    }

    /** Send a JSON request to a registration endpoint; errors as at the token endpoint. */
    private async sendJson(
        method: 'GET' | 'POST',
        url: string,
        headers: Record<string, string>,
        what: string,
        defaultCode: string,
        body?: string,
    ): Promise<Record<string, unknown>> {
        let res: Response;
        try {
            res = await this.fetchFn(url, { method, headers, ...(body !== undefined ? { body } : {}) });
        } catch (error) {
            throw new LumoAuthNetworkError(`${what} failed: ${error instanceof Error ? error.message : String(error)}`, error);
        }
        const data = await readJsonBody(res);
        if (!res.ok) throw oauthErrorFromResponse(res.status, data, what, defaultCode, res.headers);
        return data;
    }

    /** The client authentication of a call that only a confidential client may make. */
    private confidentialClientAuthentication(caller: string, clientAuth: ClientAuthentication | undefined): ClientAuthentication {
        const auth = clientAuth ?? this.defaultClientAuthentication();
        if (auth.method === 'none') {
            throw new LumoAuthConfigError(
                `${caller}() needs a confidential client: set clientSecret in the LumoAuthBackend configuration, or pass clientAuth.`,
            );
        }
        checkClientAuthentication(auth, this.clientId, caller);
        return auth;
    }

    /** `client_id` and `client_secret` of a confidential call, or a config error. */
    private clientForm(method: string, clientSecret: string | undefined): URLSearchParams {
        const secret = clientSecret ?? this.defaultClientSecret;
        if (!this.clientId) {
            throw new LumoAuthConfigError(`${method}() needs the application's clientId in the LumoAuthBackend configuration.`);
        }
        if (!secret) {
            throw new LumoAuthConfigError(
                `${method}() needs the application's client secret: set clientSecret in the LumoAuthBackend configuration, or pass it.`,
            );
        }
        return new URLSearchParams({ client_id: this.clientId, client_secret: secret });
    }
}
