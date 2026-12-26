import { serverFetch } from '../utils/redirect';
import { INSPECT, debugText, publicId } from '../utils/debug';
import { generateCodeVerifier, generateCodeChallenge, generateState } from '../utils/pkce';
import { LumoAuthApiError, LumoAuthConfigError, LumoAuthError, LumoAuthNetworkError, LumoAuthValidationError, retryAfterSeconds } from '../errors';
import { LumoAuthAddress, type RouteName } from '../routes';
import { TOKEN_TYPES, type TokenType } from './delegation';
import { authorizedFetch, fetchWithDpop, type DpopProofProvider } from '../utils/dpop';
import { traceFetch, type TraceparentProvider } from '../utils/trace';
import { assertCredential } from '../utils/credential';
import { DOCUMENT_LIMITS, boundedFetch } from '../utils/bounded-fetch';
import { KeySetCache } from '../utils/key-set';
import {
    authorizationDetailsClaim,
    authorizationDetailsParameter,
    authorizationDetailsTokenParameter,
    type AuthorizationDetail,
} from '../utils/authorization-details';
import {
    applyClientAuthentication,
    checkClientAuthentication,
    oauthErrorFromResponse,
    pollTokenEndpoint,
    readJsonBody,
    scopeParameter,
    type ClientAttestationHeaders,
    type ClientAuthentication,
    type TokenPollingOptions,
} from '../utils/oauth';

import {
    decodeJws,
    defaultJwsAlgorithm,
    isJwsAlgorithm,
    randomJwtId,
    signJws,
    verifyJwsSignature,
    type JwsAlgorithm,
    type JwsPrivateKey,
} from '../utils/jose';

const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/** How long a best-effort token revocation waits for an answer. */
const REVOKE_TIMEOUT_MS = 5_000;
/** JWT claims of a JARM response that are not authorization response parameters. */
const JARM_JWT_CLAIMS = ['aud', 'exp', 'iat', 'nbf', 'jti'];
/** RFC 9101 §10.8 media type of a request object. */
const REQUEST_OBJECT_TYP = 'oauth-authz-req+jwt';
/** Default and longest lifetime of a request object, in seconds. */
const REQUEST_OBJECT_LIFETIME = 300;
const REQUEST_OBJECT_MAX_LIFETIME = 600;
/** Claims that the SDK sets itself, and members a request object may not carry (RFC 9101 §4). */
const REQUEST_OBJECT_RESERVED = ['iss', 'aud', 'iat', 'nbf', 'exp', 'jti', 'request', 'request_uri'];
const ATTESTATION_TYP = 'oauth-client-attestation+jwt';
const ATTESTATION_POP_TYP = 'oauth-client-attestation-pop+jwt';
/** Default and longest lifetime of an attestation proof (LumoAuth: `exp` at most 10 minutes ahead). */
const ATTESTATION_POP_LIFETIME = 60;
const ATTESTATION_POP_MAX_LIFETIME = 600;
const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';

/**
 * The constants of a Workload Authorization Grant
 * (draft-carleton-workload-authz-grant-02; sdk-contract/vectors/workload-grant.json).
 *
 * - `TOKEN_TYPE`: the `requested_token_type` that asks LumoAuth for a grant,
 *   and the `issued_token_type` of the answer. It is never a subject or
 *   actor token type, so it is not one of `TOKEN_TYPES`.
 * - `ASSERTION_TYPE`: the `typ` header of a grant.
 * - `GRANT_TYPE`: the `grant_type` that presents a grant at a token endpoint (RFC 7523).
 * - `GRANT_PROFILE`: the value that an authorization server lists in its
 *   metadata member `authorization_grant_profiles_supported` when it accepts grants.
 */
export const WORKLOAD_GRANT = {
    TOKEN_TYPE: 'urn:ietf:params:oauth:token-type:wag',
    ASSERTION_TYPE: 'oauth-wag+jwt',
    GRANT_TYPE: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    GRANT_PROFILE: 'urn:ietf:params:oauth:grant-profile:wag',
} as const;

/** Hosts whose token endpoint may use `http://`: the developer's own machine. */
const LOOPBACK_TOKEN_ENDPOINT_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

// ─── Types ────────────────────────────────────────────────────────────

/**
 * Transaction tokens (draft-ietf-oauth-transaction-tokens): a signed token
 * that lasts 300 seconds and carries the user, the scope and the purpose of
 * one request to the internal services behind an entry service.
 */
export const TRANSACTION_TOKEN = {
    /** `requested_token_type` of the request and `issued_token_type` of the answer. */
    TOKEN_TYPE: 'urn:ietf:params:oauth:token-type:txn_token',
    /** The `typ` header of a transaction token. */
    TYP: 'txn_token+jwt',
    /** The audience of a transaction token is the organization's issuer followed by this suffix. */
    AUDIENCE_SUFFIX: '/txn',
} as const;

/**
 * Cross App Access with the Identity Assertion Authorization Grant (ID-JAG,
 * draft-ietf-oauth-identity-assertion-authz-grant).
 */
export const IDENTITY_ASSERTION = {
    /** `requested_token_type` of the request and `issued_token_type` of the answer. */
    TOKEN_TYPE: 'urn:ietf:params:oauth:token-type:id-jag',
    /** The `typ` header of an assertion. */
    ASSERTION_TYPE: 'oauth-id-jag+jwt',
    /** `grant_type` of the redemption (RFC 7523). */
    GRANT_TYPE: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    /** What an authorization server lists in `authorization_grant_profiles_supported` when it accepts assertions. */
    GRANT_PROFILE: 'urn:ietf:params:oauth:grant-profile:id-jag',
} as const;


export interface AuthModuleConfig {
    /** Base URL of the LumoAuth instance (e.g. "https://app.lumoauth.dev"). Not used with `customDomain`. */
    baseUrl?: string;
    /** Organization ID. Not needed with `customDomain`. */
    orgId?: string;
    /**
     * The organization's custom domain, for example `auth.acme.com`. When
     * set, it wins over `baseUrl`, no path carries the `/orgs/{orgId}`
     * segment, and `orgId` is not needed.
     */
    customDomain?: string;
    /** OAuth client ID */
    clientId: string;
    /** Custom fetch implementation */
    fetch?: typeof globalThis.fetch;
    /**
     * Send a W3C `traceparent` header with every request to LumoAuth, for
     * server-side code: `true`, or a function that returns the
     * `traceparent` of the caller's current work. Leave it out in a browser.
     */
    traceparent?: boolean | TraceparentProvider;
    /**
     * DPoP proof signer (RFC 9449), for example `await WebCryptoDpopSigner.create(pem)`.
     * When set, every request to the token endpoint and to the PAR endpoint
     * carries a new proof (a `use_dpop_nonce` answer is retried once, with a
     * new client assertion), so the tokens come back DPoP-bound
     * (`token_type: DPoP`). `getUserInfo()` then needs `{ tokenType: 'DPoP' }`.
     * The Workload Authorization Grant calls do not use it: they take the
     * agent's signer as their own `dpop` option.
     */
    dpop?: DpopProofProvider;
}

/**
 * The parameters of a request object: strings, and `authorization_details`
 * as a list (or its JSON string). `undefined` values are left out.
 */
export type RequestObjectParameters = Record<string, string | AuthorizationDetail[] | undefined>;

/** Options of {@link AuthModule.createRequestObject}. */
export interface RequestObjectSigningOptions {
    /** The application's private key: PKCS#8 PEM, a private JWK or a Web Crypto key. Its public key is registered on the application. */
    key: JwsPrivateKey;
    /** RS256–RS512, PS256–PS512 or ES256–ES512. Default: the key's natural algorithm (ES by curve, PS256 for RSA). */
    alg?: JwsAlgorithm;
    /** `kid` of the registered public key. */
    kid?: string;
    /** Another client ID than the module's. */
    clientId?: string;
    /** Seconds until `exp`, 1–600. Default 300. */
    lifetime?: number;
    /** The `aud`. Default: the organization's issuer identifier. */
    audience?: string;
}

export interface AuthorizationUrlOptions {
    /** OAuth redirect URI for the callback page */
    redirectUri: string;
    /** OAuth scopes (defaults to "openid profile email") */
    scope?: string;
    /** Additional query parameters */
    extraParams?: Record<string, string>;
    /**
     * RFC 9396 authorization details: what the person authorizes beyond the
     * scope, for example `[{ type: 'payment_initiation', actions: ['initiate'], identifier: 'order-4711' }]`.
     * Each object needs a `type` that the application may request; LumoAuth
     * checks the rest. Sent as a JSON string (in the URL, or in the pushed
     * request with `usePar`); inside a request object it is a JSON array
     * claim. The granted details come back in the token response
     * (`authorization_details`). An empty list is left out.
     */
    authorizationDetails?: AuthorizationDetail[];
    /**
     * Push the request first (RFC 9126, `pushAuthorizationRequest()`): the
     * parameters go to LumoAuth directly, and the URL carries only
     * `client_id` and the `request_uri` of the answer. Needed for an
     * application with "Require PAR" or a FAPI profile. Default `false`.
     */
    usePar?: boolean;
    /** Client authentication of the pushed request (with `usePar`). The module's default when left out. */
    clientAuth?: ClientAuthentication;
    /**
     * Sign the parameters into a request object (JAR, RFC 9101), for example
     * `(params) => lumo.auth.createRequestObject(params, { key, kid })` of
     * `@lumoauth/backend`. With `usePar` only the request object is pushed;
     * without it the URL carries `client_id` and `request`.
     */
    requestObject?: (params: Record<string, string>) => string | Promise<string>;
}

export interface AuthorizationUrlResult {
    /** The full authorization URL to redirect to */
    url: string;
    /** The code verifier — must be stored and sent during token exchange */
    codeVerifier: string;
    /** The state parameter — must be verified on callback */
    state: string;
    /** With `usePar`: the `request_uri` that the URL carries. */
    requestUri?: string;
    /** With `usePar`: seconds until `requestUri` expires. */
    expiresIn?: number;
}

/** {@link AuthModule.buildAuthorizationUrl} for a request that was pushed already. */
export interface RequestUriAuthorizationUrlOptions {
    /** The `request_uri` of `pushAuthorizationRequest()`. */
    requestUri: string;
    /** The client ID that pushed it, when it is not the module's. */
    clientId?: string;
}

/** Options of {@link AuthModule.pushAuthorizationRequest}. */
export interface PushAuthorizationRequestOptions {
    /**
     * How the client authenticates. `@lumoauth/client` defaults to a public
     * client (`client_id` only); `@lumoauth/backend` to its client secret.
     */
    clientAuth?: ClientAuthentication;
    /** Another client ID than the module's. */
    clientId?: string;
    /**
     * RFC 9396 authorization details for the request, sent as the JSON
     * string `authorization_details`. Not with a request object (`request`
     * among the parameters): put them inside it.
     */
    authorizationDetails?: AuthorizationDetail[];
}

/** The pushed authorization request answer (RFC 9126 §2.2). */
export interface PushedAuthorizationRequest {
    /** The reference to send to the authorization endpoint, once. */
    requestUri: string;
    /** Seconds until `requestUri` expires. */
    expiresIn: number;
}

/** Options of {@link AuthModule.verifyAuthorizationResponse}. */
export interface VerifyAuthorizationResponseOptions {
    /** The client ID that the response must name in `aud`. Default: the module's. */
    clientId?: string;
    /** The `state` of the request. When given, the response must carry it. */
    expectedState?: string;
    /** The issuer that the response must name in `iss`. Default: the organization's issuer identifier. */
    issuer?: string;
    /** Seconds of clock skew allowed for `exp` and `nbf`. Default 60. */
    clockSkew?: number;
}

/**
 * The parameters of a verified authorization response: `code` and `state`,
 * or `error` (with `error_description`), and the RFC 9207 `iss`.
 */
export interface AuthorizationResponse {
    iss: string;
    code?: string;
    state?: string;
    error?: string;
    error_description?: string;
    error_uri?: string;
    [parameter: string]: unknown;
}

/** Members of a pushed request that a caller may not set as parameters. */
const PUSH_REFUSED_PARAMETERS = ['request_uri', 'client_secret', 'client_assertion', 'client_assertion_type'];

export interface TokenResponse {
    access_token: string;
    token_type: string;
    expires_in: number;
    refresh_token?: string;
    id_token?: string;
    scope?: string;
    /** RFC 9396: the authorization details that were granted, when the request asked for some. */
    authorization_details?: AuthorizationDetail[];
}

export interface TokenExchangeOptions {
    /** Authorization code from the callback */
    code: string;
    /** The PKCE code verifier stored during authorization */
    codeVerifier: string;
    /** The redirect URI used during authorization (must match) */
    redirectUri: string;
    /**
     * Optional client_secret for confidential (server-side) clients. Sent
     * in the request body alongside `client_id` per RFC 6749 §2.3.1's
     * client_secret_post method. Public (browser) clients should omit
     * this and rely on PKCE alone.
     */
    clientSecret?: string;
    /**
     * Another client authentication than `clientSecret`, for example the
     * attestation pair (`auth.clientAttestationAuth()`) or `private_key_jwt`.
     * Pass one of the two, not both.
     */
    clientAuth?: ClientAuthentication;
    /**
     * RFC 9396: ask for a subset of the authorization details that the person
     * granted. Left out, the tokens carry the whole grant; an empty list asks
     * for none. A wider list is refused (`invalid_authorization_details`).
     */
    authorizationDetails?: AuthorizationDetail[];
}

/** Options of {@link AuthModule.refreshToken}. */
export interface RefreshTokenOptions {
    /** The client secret of a confidential client. */
    clientSecret?: string;
    /** Another client authentication than `clientSecret`. Pass one of the two, not both. */
    clientAuth?: ClientAuthentication;
    /**
     * RFC 9396: ask for a subset of the granted authorization details for the
     * new access token. Left out, it carries the whole grant; an empty list
     * asks for none. A wider list is refused (`invalid_authorization_details`).
     */
    authorizationDetails?: AuthorizationDetail[];
}

/** Options of {@link AuthModule.clientAttestationHeaders}. */
export interface ClientAttestationOptions {
    /** The client attestation JWT (`typ: oauth-client-attestation+jwt`) that your attester issued to this instance, as it is. */
    attestation: string;
    /** The instance's private key: the key whose public half is the attestation's `cnf.jwk`. A Web Crypto key or a private JWK. */
    instanceKey: JwsPrivateKey;
    /** RS/PS/ES 256–512. Default: the key's `alg`, else ES256/ES384/ES512 by curve, PS256 for RSA. */
    alg?: JwsAlgorithm;
    /** A challenge that the server gave the client, put in the `challenge` claim. */
    challenge?: string;
    /** Another client ID than the module's (the attestation's `sub`). */
    clientId?: string;
    /** Seconds until the proof's `exp`, 1–600. Default 60. */
    lifetime?: number;
    /** The proof's `aud`. Default: the organization's issuer identifier. */
    audience?: string;
}

export interface UserInfo {
    sub: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    given_name?: string;
    family_name?: string;
    picture?: string;
    [key: string]: unknown;
}

/** Options for requesting a sign-in link by email. */
export interface MagicLinkOptions {
    /** The address to mail the sign-in link to. */
    email: string;
    /**
     * Page of your application that the person goes to after they open the
     * link and sign in. An absolute `https` URL (`http` only on localhost), at
     * most 1,024 characters, whose origin is one of the application's allowed
     * origins or the origin of one of its redirect URIs. Start your normal
     * sign-in there: it completes without a prompt, because the person now
     * has a session. Without it they go to the organization's default page.
     */
    returnTo?: string;
    /**
     * Token from the CAPTCHA widget. Needed when the organization protects
     * sign-in link requests with a CAPTCHA; the request is refused with the
     * code `captcha_required` without it.
     */
    captchaToken?: string;
    /** @deprecated Use `returnTo`. Kept as an alias. */
    redirectUri?: string;
}

/**
 * Result of a sign-in link request.
 *
 * `sent` means that the server accepted the request. It never says whether
 * the address belongs to an account: the answer is the same either way, so
 * that the request cannot be used to find out who has an account.
 */
export interface MagicLinkResult {
    /** The server accepted the request. */
    sent: boolean;
}

/**
 * The result of the email-first check.
 *
 * `POST /orgs/{orgId}/api/v1/oauth/check-email` reports the sign-in methods
 * that the organization offers, so that your form can show the next step
 * after an address was typed.
 *
 * The answer does not depend on the address. A known address and a new one
 * get the same answer, so the check cannot be used to find out who has an
 * account, a passkey or a push device. Do not branch on "known user" versus
 * "new user": offer the organization's methods to everyone. An unknown
 * address fails at the next step in the same way as a wrong password, and a
 * sign-in link request answers the same way for every address.
 */
export interface EmailCheckResult {
    /**
     * `true` when the server answered the check. It does NOT say whether the
     * address has an account: the server answers `true` for every address.
     * `false` means that the check was not available (network failure,
     * rate limit, a refused request), and every other flag is then `false`.
     */
    exists: boolean;
    /**
     * @deprecated Always `false`. The server does not reveal whether an
     * address has a passkey. Offer a passkey when `passkeyEnabled` is true.
     */
    hasPasskey: boolean;
    /**
     * @deprecated Always `false`. The server does not tell another site
     * whether an address has a push device.
     */
    hasPushDevice: boolean;
    /** The organization has magic-link sign-in enabled */
    magicLinkEnabled: boolean;
    /** The organization has passkey sign-in enabled */
    passkeyEnabled: boolean;
    /** The organization has password sign-in enabled */
    passwordEnabled: boolean;
    /** @deprecated Never set. The server returns no masked address. */
    maskedEmail?: string;
    /** @deprecated Never set. The server returns no push endpoints to another site. */
    pushInitiateUrl?: string;
    /** @deprecated Never set. */
    pushStatusUrl?: string;
    /** @deprecated Never set. */
    pushLoginUrl?: string;
}

/**
 * Returned when the check is not available (network failure, rate limit, a
 * refused request). Every flag is false, so callers fall back to the hosted
 * page rather than offering a method that will not work.
 */
/** Outcome of a JSON credential login. */
export type PasswordLoginStatus =
    | 'complete'
    | 'mfa_required'
    | 'invalid_credentials'
    | 'blocked'
    | 'inactive'
    | 'rate_limited'
    | 'invalid_request'
    | 'error';

export interface PasswordLoginResult {
    status: PasswordLoginStatus;
    /** Where to send the user to satisfy the second factor, when `mfa_required`. */
    challengeUrl?: string;
}

/** Options of {@link AuthModule.deviceAuthorization}. */
export interface DeviceAuthorizationOptions {
    /** Another client ID than the module's. */
    clientId?: string;
    /** Space-separated scope values, or a list. Without it the server grants `openid profile email` (those the client may have). */
    scope?: string | string[];
    /** RFC 8707 `resource`: the API that the tokens are for. One value. */
    resource?: string;
    /** RFC 9396 authorization details for the person to approve, sent as the JSON string `authorization_details`. */
    authorizationDetails?: AuthorizationDetail[];
    /**
     * How the client authenticates. A public client sends `client_id` only
     * (the default of `@lumoauth/client`); a confidential client
     * authenticates as it does at the token endpoint (the default of
     * `@lumoauth/backend` is its client secret).
     */
    clientAuth?: ClientAuthentication;
}

/** The device authorization answer (RFC 8628 §3.2). */
export interface DeviceAuthorization {
    /** The code that the device polls with. Keep it on the device. */
    deviceCode: string;
    /** The short code that the person types at `verificationUri`. */
    userCode: string;
    /** Where the person goes to enter `userCode`. */
    verificationUri: string;
    /** `verificationUri` with the code filled in, for a link or a QR code. */
    verificationUriComplete?: string;
    /** Seconds until `deviceCode` and `userCode` expire. */
    expiresIn: number;
    /** Seconds to wait between polls (5 when the server names none). */
    interval: number;
    /** The server's answer as it came (snake_case members). */
    raw: Record<string, unknown>;
}

/** Options of {@link AuthModule.pollDeviceToken}. */
export interface PollDeviceTokenOptions extends TokenPollingOptions {
    /** The client ID that started the flow, when it is not the module's. */
    clientId?: string;
    /** How the client authenticates on each poll (as for `deviceAuthorization()`). */
    clientAuth?: ClientAuthentication;
}

/**
 * The answer of {@link AuthModule.requestWorkloadGrant}.
 *
 * `grant` is the signed statement (a JWT with `typ` `oauth-wag+jwt`) that
 * names the agent at one authorization server. It is not an access token:
 * present it at that server's token endpoint
 * ({@link AuthModule.redeemWorkloadGrant}). It is valid for a few minutes and works once.
 * It is a credential: never log it. Node's `console.log` and `util.inspect`
 * show it as `[redacted]` on the object that the SDK returns.
 */
export interface WorkloadGrant {
    /** The grant itself. */
    grant: string;
    /** Seconds until the grant expires, or `null` when the answer names none. */
    expiresIn: number | null;
    /** The scopes that LumoAuth asserted in the grant, when the organization lists scopes for that server; else `null`. */
    scope: string | null;
    /** The authorization server that the grant was requested for, as the caller gave it. */
    audience: string;
}

/** Options of {@link AuthModule.requestWorkloadGrant}. */
export interface RequestWorkloadGrantOptions {
    /**
     * Some of the scopes that the organization lists for the authorization
     * server: a list, or one space-separated string. They are sent in this
     * order. Without it the grant carries all of them.
     */
    scopes?: string | readonly string[];
    /** RFC 8693 type of the subject token. Default: `TOKEN_TYPES.ACCESS_TOKEN`. */
    subjectTokenType?: TokenType;
    /**
     * The agent's DPoP signer. Pass it when the agent's access token is
     * DPoP-bound: the request then carries a proof, and a `use_dpop_nonce`
     * answer is retried once. The module's own `dpop` is not used.
     */
    dpop?: DpopProofProvider;
}

/** Options of {@link AuthModule.redeemWorkloadGrant}. */
export interface RedeemWorkloadGrantOptions {
    /** Narrows what the authorization server would give: a list, or one space-separated string. */
    scopes?: string | readonly string[];
    /**
     * A DPoP signer: the request carries a proof for the token endpoint it
     * goes to, and the issued access token is bound to the signer's key. A
     * `use_dpop_nonce` answer is retried once. The module's own `dpop` is
     * not used.
     */
    dpop?: DpopProofProvider;
    /**
     * The token endpoint of the authorization server that the grant is for:
     * an absolute `https://` URL (the scheme in lower case) without a
     * fragment, without user information (`user:password@`) and without
     * white space (`http://` only for `localhost`, `127.0.0.1` and
     * `[::1]`). Without it
     * the grant goes to the token endpoint of the organization that this
     * client is configured for.
     */
    tokenEndpoint?: string;
}

/** The scopes of a grant call as one value, in the caller's order; `undefined` when there are none. */
function grantScope(scopes: string | readonly string[] | null | undefined): string | undefined {
    if (scopes === undefined || scopes === null) return undefined;
    if (typeof scopes === 'string') return scopes || undefined;
    return scopes.filter(Boolean).map(String).join(' ') || undefined;
}

/**
 * Check a token endpoint that the caller names for a grant, and return it
 * as it was given. A grant is a credential, so it goes only to an absolute
 * https URL (http for localhost, 127.0.0.1 and [::1]) without a fragment,
 * without user information (`user:password@`) and without white space or
 * control characters, and with the scheme in lower case. The text is
 * checked before `URL` reads it: `URL`
 * would repair `https:///token` into a host, and drop white space without
 * a word. User information is refused because an HTTP client can turn it
 * into an `Authorization` header, and this call sends none.
 */
function externalTokenEndpoint(url: unknown): string {
    const refuse = (): LumoAuthValidationError =>
        new LumoAuthValidationError(
            'tokenEndpoint must be an absolute https:// URL (the scheme in lower case) without a fragment, ' +
                'user information (user:password@), white space or control characters ' +
                '(http:// only for localhost, 127.0.0.1 and [::1])',
            [{ field: 'tokenEndpoint' }],
        );
    // White space and control characters (code points up to 0x20, and 0x7F)
    // anywhere, also at either end: never trimmed, always refused.
    if (typeof url !== 'string' || /[\u0000-\u0020\u007f\s#\\]/.test(url)) {
        throw refuse();
    }
    // Exactly `https://` or `http://` in lower case, then an authority.
    // Another spelling of the scheme is refused, never rewritten. No user
    // information in the authority (an empty one, `https://@host/`, included).
    const authority = /^https?:\/\/([^\/?#]+)/.exec(url)?.[1];
    if (authority === undefined || authority.includes('@')) {
        throw refuse();
    }
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw refuse();
    }
    const host = parsed.hostname.toLowerCase();
    if (
        host === '' ||
        parsed.username !== '' ||
        parsed.password !== '' ||
        (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_TOKEN_ENDPOINT_HOSTS.includes(host)))
    ) {
        throw refuse();
    }
    return url;
}

/**
 * The answer of {@link AuthModule.requestTransactionToken}. `token` is the
 * transaction token (a JWT with `typ` `txn_token+jwt`). It is not an access
 * token: pass it to your internal services in the `Txn-Token` header, never
 * in `Authorization`. Node's `console.log` shows it as `[redacted]`.
 */
export interface TransactionToken {
    /** The transaction token. */
    token: string;
    /** Seconds until the token expires, or `null` when the answer names none. */
    expiresIn: number | null;
    /** Always `TRANSACTION_TOKEN.TOKEN_TYPE`. */
    issuedTokenType: string;
}

/** Options of {@link AuthModule.requestTransactionToken}. */
export interface RequestTransactionTokenOptions {
    /** What the request is for: 1 to 64 printable ASCII characters without a space, for example `schedule-meeting`. */
    purpose?: string;
    /**
     * Narrows the scope of the transaction token: a list, or one
     * space-separated string. Without it the token carries the scope of the
     * subject token.
     */
    scopes?: string | readonly string[];
    /** RFC 8693 type of the subject token: access token (default), ID token or JWT. */
    subjectTokenType?: TokenType;
    /** How the client authenticates. Default: the client's own method. */
    clientAuth?: ClientAuthentication;
    /** A DPoP signer for a subject token that is DPoP-bound. */
    dpop?: DpopProofProvider;
}

/**
 * The answer of {@link AuthModule.requestIdentityAssertion}. `assertion` is
 * a grant (a JWT with `typ` `oauth-id-jag+jwt`) for one authorization
 * server. It works once and lasts five minutes: present it there with
 * `redeemIdentityAssertion()`. Node's `console.log` shows it as `[redacted]`.
 */
export interface IdentityAssertion {
    /** The assertion. */
    assertion: string;
    /** Seconds until the assertion expires, or `null` when the answer names none. */
    expiresIn: number | null;
    /** The scopes of the assertion, or `null` when the answer names none. */
    scope: string | null;
    /** The authorization server that the assertion is for, as the caller gave it. */
    audience: string;
}

/** Options of {@link AuthModule.requestIdentityAssertion}. */
export interface RequestIdentityAssertionOptions {
    /** The scopes to ask for at the other application: a list, or one space-separated string. */
    scopes?: string | readonly string[];
    /** The one API or MCP server of the other application that the token is for (RFC 8707). */
    resource?: string;
    /** How the application authenticates. Default: the client's own method. */
    clientAuth?: ClientAuthentication;
}

/** Options of {@link AuthModule.redeemIdentityAssertion}. */
export interface RedeemIdentityAssertionOptions {
    /** Narrows the scope of the access token: a list, or one space-separated string. */
    scopes?: string | readonly string[];
    /** How the application authenticates at this organization. Default: the client's own method. */
    clientAuth?: ClientAuthentication;
    /**
     * `true` for the client's DPoP signer, or a signer for this call: the
     * request carries a proof, and the access token is bound to the key.
     * Default: the client's signer when it has one.
     */
    dpop?: boolean | DpopProofProvider;
}

/** A result object whose secret member prints as `[redacted]` in Node's `console.log` and `util.inspect`. */
function redacting<T extends object>(result: T, secret: keyof T): T {
    Object.defineProperty(result, Symbol.for('nodejs.util.inspect.custom'), {
        value: () => ({ ...result, [secret]: '[redacted]' }),
        enumerable: false,
    });
    return result;
}

function wholeSeconds(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

/**
 * The result object of a grant request. In Node, `console.log` and
 * `util.inspect` print the grant as `[redacted]`, so that a debug line does
 * not put a credential in a log. `JSON.stringify` and a spread keep it.
 */
function workloadGrantResult(grant: string, expiresIn: number | null, scope: string | null, audience: string): WorkloadGrant {
    const result: WorkloadGrant = { grant, expiresIn, scope, audience };
    Object.defineProperty(result, Symbol.for('nodejs.util.inspect.custom'), {
        value: () => ({ ...result, grant: '[redacted]' }),
        enumerable: false,
    });
    return result;
}

const EMPTY_EMAIL_CHECK: EmailCheckResult = {
    exists: false,
    hasPasskey: false,
    hasPushDevice: false,
    magicLinkEnabled: false,
    passkeyEnabled: false,
    passwordEnabled: false,
};

// ─── Auth Module ──────────────────────────────────────────────────────

/**
 * Handles OAuth 2.0 Authorization Code + PKCE flow, token exchange,
 * refresh, revocation, and user info retrieval.
 *
 * @example
 * ```ts
 * const auth = new AuthModule({
 *   baseUrl: 'https://auth.example.com',
 *   orgId: 'acme-corp',
 *   clientId: 'my-client-id',
 * });
 *
 * // 1. Build authorization URL
 * const { url, codeVerifier, state } = await auth.buildAuthorizationUrl({
 *   redirectUri: 'http://localhost:3000/callback',
 * });
 *
 * // 2. Store codeVerifier and state, then redirect user to `url`
 *
 * // 3. On callback, exchange code for tokens
 * const tokens = await auth.exchangeCodeForTokens({
 *   code: '...',
 *   codeVerifier,
 *   redirectUri: 'http://localhost:3000/callback',
 * });
 * ```
 */
export class AuthModule {
    /** Where the organization is served: the platform host, or its custom domain. */
    readonly address: LumoAuthAddress;
    // Protected so that @lumoauth/backend can add the server-only grants.
    protected readonly clientId: string;
    protected readonly fetchFn: typeof globalThis.fetch;
    /** For the discovery document and the key set. */
    private readonly documentFetch: typeof globalThis.fetch;
    /** The issuer's signing keys, for JARM and ID tokens. */
    private readonly issuerKeys = new KeySetCache<JsonWebKey & { kid?: unknown }>();
    /** The DPoP signer of token-endpoint and PAR requests, when one is configured. */
    protected readonly dpop: DpopProofProvider | undefined;

    constructor(config: AuthModuleConfig) {
        this.address = new LumoAuthAddress(config).required();
        this.clientId = config.clientId;
        // Outside a browser page, a redirect to another origin is an error: a
        // token request holds a client secret, an assertion or a DPoP proof.
        let fetchFn = serverFetch(config.fetch);
        if (config.traceparent) {
            // Only LumoAuth gets the header: the token endpoint of another
            // authorization server (a workload grant) gets none.
            fetchFn = traceFetch(fetchFn, {
                traceparentProvider: typeof config.traceparent === 'function' ? config.traceparent : undefined,
                origin: this.address.baseUrl,
            });
        }
        this.fetchFn = boundedFetch(fetchFn);
        this.documentFetch = boundedFetch(fetchFn, DOCUMENT_LIMITS);
        this.dpop = config.dpop;
    }

    /** What `JSON.stringify()` and `console.log()` show: public values, and never a secret, a key or a token. */
    toJSON(): Record<string, unknown> {
        return {
            baseUrl: this.address.baseUrl,
            orgId: this.address.orgId,
            clientId: publicId(this.clientId),
            dpop: this.dpop !== undefined,
        };
    }

    /** @internal */
    [INSPECT](): string {
        return debugText('AuthModule', this.toJSON());
    }

    /** Absolute URL for an org-scoped route from the shared registry. */
    protected routeUrl(name: RouteName): string {
        return this.address.url(name);
    }

    // ── Authorization URL ────────────────────────────────────────────

    /**
     * Build the authorization URL with PKCE parameters.
     * Returns the URL, code verifier, and state — all of which must
     * be persisted by the caller until the callback is received.
     *
     * With `usePar`, the parameters are pushed first and the URL carries
     * only `client_id` and `request_uri`. With `{ requestUri }` alone (a
     * request pushed by `pushAuthorizationRequest()`), it returns that URL.
     */
    async buildAuthorizationUrl(options: RequestUriAuthorizationUrlOptions): Promise<{ url: string }>;
    async buildAuthorizationUrl(options: AuthorizationUrlOptions): Promise<AuthorizationUrlResult>;
    async buildAuthorizationUrl(
        options: AuthorizationUrlOptions | RequestUriAuthorizationUrlOptions,
    ): Promise<AuthorizationUrlResult | { url: string }> {
        if ('requestUri' in options && typeof options.requestUri === 'string') {
            if (!options.requestUri) {
                throw new LumoAuthConfigError('buildAuthorizationUrl() needs the requestUri of pushAuthorizationRequest().');
            }
            return { url: this.requestUriUrl(options.requestUri, options.clientId ?? this.clientId) };
        }
        const opts = options as AuthorizationUrlOptions;
        const codeVerifier = generateCodeVerifier();
        const codeChallenge = await generateCodeChallenge(codeVerifier);
        const state = generateState();

        const params = new URLSearchParams({
            response_type: 'code',
            client_id: this.clientId,
            redirect_uri: opts.redirectUri,
            scope: opts.scope ?? 'openid profile email',
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
            state,
            ...(opts.extraParams ?? {}),
        });
        const details = authorizationDetailsParameter(opts.authorizationDetails, 'buildAuthorizationUrl()');
        if (details) {
            if (opts.extraParams && 'authorization_details' in opts.extraParams) {
                throw new LumoAuthConfigError('buildAuthorizationUrl(): pass authorizationDetails, or authorization_details in extraParams, not both.');
            }
            // A request object turns it back into an array claim (createRequestObject()).
            params.set('authorization_details', details);
        }

        if (opts.requestObject) {
            // RFC 9101 §5 / RFC 9126 §3: the signed object carries every
            // parameter; outside it only client_id (and the client
            // authentication of a pushed request).
            const request = await opts.requestObject(Object.fromEntries(params));
            if (typeof request !== 'string' || request === '') {
                throw new LumoAuthConfigError('buildAuthorizationUrl(): requestObject() returned no request object.');
            }
            if (!opts.usePar) {
                const query = new URLSearchParams({ client_id: this.clientId, request });
                return { url: `${this.routeUrl('oauth.authorize')}?${query.toString()}`, codeVerifier, state };
            }
            const pushed = await this.pushAuthorizationRequest({ request }, { clientAuth: opts.clientAuth });
            return { url: this.requestUriUrl(pushed.requestUri, this.clientId), codeVerifier, state, requestUri: pushed.requestUri, expiresIn: pushed.expiresIn };
        }

        if (opts.usePar) {
            const pushed = await this.pushAuthorizationRequest(Object.fromEntries(params), { clientAuth: opts.clientAuth });
            return {
                url: this.requestUriUrl(pushed.requestUri, this.clientId),
                codeVerifier,
                state,
                requestUri: pushed.requestUri,
                expiresIn: pushed.expiresIn,
            };
        }

        const url = `${this.routeUrl('oauth.authorize')}?${params.toString()}`;
        return { url, codeVerifier, state };
    }

    /**
     * Push the parameters of an authorization request to LumoAuth (RFC 9126,
     * `POST …/oauth/par`) and get a `request_uri` for the authorization URL
     * (`buildAuthorizationUrl({ requestUri })`). The parameters never pass
     * through the browser, and LumoAuth checks them before the person signs
     * in. The parameters can be a signed request object instead
     * (`{ request: jwt }`, see `createRequestObject()` of
     * `@lumoauth/backend`).
     *
     * `client_id` and the client authentication come from `clientAuth`;
     * parameters with the value `undefined` are left out.
     *
     * @throws {LumoAuthConfigError} for `request_uri` or a credential among
     *   the parameters, a `client_id` of another client, or a missing value
     *   of `clientAuth`.
     * @throws {LumoAuthAuthenticationError} when the client authentication is refused.
     * @throws {LumoAuthApiError} for any other refusal (`invalid_request`,
     *   `invalid_target`, `invalid_request_object`, …).
     */
    async pushAuthorizationRequest(
        params: Record<string, string | undefined>,
        options: PushAuthorizationRequestOptions = {},
    ): Promise<PushedAuthorizationRequest> {
        const clientId = options.clientId ?? this.clientId;
        const form = new URLSearchParams();
        for (const [name, value] of Object.entries(params ?? {})) {
            if (value === undefined || value === null) continue;
            if (PUSH_REFUSED_PARAMETERS.includes(name)) {
                throw new LumoAuthConfigError(
                    name === 'request_uri'
                        ? 'pushAuthorizationRequest(): request_uri is not allowed in a pushed request.'
                        : `pushAuthorizationRequest(): pass the client credential as clientAuth, not as the parameter ${name}.`,
                );
            }
            if (name === 'client_id' && value !== clientId) {
                throw new LumoAuthConfigError(`pushAuthorizationRequest(): client_id ${value} is not the client of the request (${clientId}).`);
            }
            form.set(name, String(value));
        }
        const details = authorizationDetailsParameter(options.authorizationDetails, 'pushAuthorizationRequest()');
        if (details) {
            if (form.has('request')) {
                throw new LumoAuthConfigError('pushAuthorizationRequest(): with a request object, put authorization_details inside it (createRequestObject()).');
            }
            if (form.has('authorization_details')) {
                throw new LumoAuthConfigError('pushAuthorizationRequest(): pass authorizationDetails, or the parameter authorization_details, not both.');
            }
            form.set('authorization_details', details);
        }
        const clientAuth = options.clientAuth ?? this.defaultClientAuthentication();
        checkClientAuthentication(clientAuth, clientId, 'pushAuthorizationRequest');
        // Built for every attempt: a DPoP nonce retry needs a new client assertion.
        const data = await this.postForm<Record<string, unknown>>(
            this.routeUrl('oauth.par'),
            async () => {
                const body = new URLSearchParams(form);
                const headers: Record<string, string> = {};
                await this.applyClientAuth(clientAuth, clientId, body, headers, 'pushAuthorizationRequest');
                return { body, headers };
            },
            'Pushed authorization request',
            'PAR_ERROR',
            {},
            { dpop: true },
        );
        if (typeof data.request_uri !== 'string' || data.request_uri === '' || typeof data.expires_in !== 'number') {
            throw new LumoAuthValidationError('The pushed authorization request answer lacks request_uri or expires_in.', [{ members: Object.keys(data ?? {}) }]);
        }
        return { requestUri: data.request_uri, expiresIn: data.expires_in };
    }

    // ── Signed authorization responses (JARM) ────────────────────────

    /**
     * Verify the signed authorization response of a callback (JWT Secured
     * Authorization Response Mode, `response_mode=jwt`, `query.jwt`,
     * `form_post.jwt` or `fragment.jwt`) before its code or state is used.
     * The callback then carries one parameter, `response`.
     *
     * Checks, in order: a compact JWS whose `alg` is RS/PS/ES 256–512 (never
     * `none` or HMAC) and that names a `kid`; `iss` is the organization's
     * issuer; `aud` is (or contains) the client ID; `exp` has not passed and
     * `nbf` has (60 s of clock skew); the signature, with the issuer's key of
     * that `kid` (read from the discovery document's `jwks_uri`, kept for 10
     * minutes, and read again for an unknown `kid`); `state` when `expectedState` is
     * given.
     *
     * Browser-safe (Web Crypto). An error answer of LumoAuth is returned as
     * the parameters (`error`, `error_description`), not thrown.
     *
     * @returns The response parameters: `code` and `state`, or `error`, and `iss`.
     * @throws {LumoAuthValidationError} when the response is refused; `issues[0]`
     *   is `{ code: 'invalid_authorization_response', reason }`.
     * @throws {LumoAuthApiError} / {@link LumoAuthNetworkError} when the issuer's keys cannot be read.
     *
     * @example
     * ```ts
     * const params = new URLSearchParams(location.search);
     * const { code, state, error } = await auth.verifyAuthorizationResponse(params.get('response')!, {
     *   expectedState: saved.state,
     * });
     * ```
     */
    async verifyAuthorizationResponse(response: string, options: VerifyAuthorizationResponseOptions = {}): Promise<AuthorizationResponse> {
        const refuse = (reason: string, why: string) =>
            new LumoAuthValidationError(`The signed authorization response was refused: ${why}.`, [{ code: 'invalid_authorization_response', reason }]);
        const parts = decodeJws(response);
        if (!parts) throw refuse('malformed', 'it is not a compact JWS');
        const alg = parts.header.alg;
        if (!isJwsAlgorithm(alg)) throw refuse('alg', `the algorithm ${String(alg)} is not accepted`);
        // RFC 7515 §4.1.11: an extension that the reader must understand, and the SDK knows none.
        if (parts.header.crit !== undefined) throw refuse('crit', 'the header has a crit member');
        const kid = parts.header.kid;
        if (typeof kid !== 'string' || kid === '') throw refuse('kid', 'the header names no kid');

        const claims = parts.payload;
        const issuer = options.issuer ?? this.address.issuer;
        if (claims.iss !== issuer) throw refuse('iss', `iss is not ${issuer}`);
        const clientId = options.clientId ?? this.clientId;
        const aud = claims.aud;
        if (!(aud === clientId || (Array.isArray(aud) && aud.includes(clientId)))) throw refuse('aud', `aud does not name ${clientId}`);
        const now = Math.floor(Date.now() / 1000);
        const skew = options.clockSkew ?? 60;
        if (typeof claims.exp !== 'number' || claims.exp < now - skew) throw refuse('exp', 'it has expired or has no exp');
        if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > now + skew)) throw refuse('nbf', 'it is not valid yet');

        const jwk = await this.issuerKey(kid);
        if (!jwk) throw refuse('kid', `the issuer has no key ${kid}`);
        if (!(await verifyJwsSignature(parts, jwk, alg))) throw refuse('signature', 'the signature does not verify');
        if (options.expectedState !== undefined && claims.state !== options.expectedState) throw refuse('state', 'state does not match the request');

        const params: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(claims)) {
            if (!JARM_JWT_CLAIMS.includes(name)) params[name] = value;
        }
        return params as AuthorizationResponse;
    }

    /**
     * The issuer's key with this `kid`. The keys are kept for 10 minutes and
     * read again for an unknown `kid` (see {@link KeySetCache}).
     */
    protected issuerKey(kid: string): Promise<JsonWebKey | undefined> {
        return this.issuerKeys.find('issuer', kid, () => this.fetchIssuerKeys());
    }

    /** The organization's signing keys: discovery document → `jwks_uri`. */
    private async fetchIssuerKeys(): Promise<JsonWebKey[]> {
        const getJson = async (url: string, what: string): Promise<Record<string, unknown>> => {
            let res: Response;
            try {
                res = await this.documentFetch(url, { headers: { Accept: 'application/json' } });
            } catch (error) {
                if (error instanceof LumoAuthError) throw error;
                throw new LumoAuthNetworkError(`${what} failed: ${error instanceof Error ? error.message : String(error)}`, error);
            }
            const data = await readJsonBody(res);
            if (!res.ok) throw oauthErrorFromResponse(res.status, data, what, 'DISCOVERY_ERROR', res.headers);
            return data;
        };
        const discovery = await getJson(this.address.wellKnown('openid-configuration'), 'Issuer discovery');
        const jwksUri = typeof discovery.jwks_uri === 'string' ? discovery.jwks_uri : this.address.wellKnown('jwks.json');
        const jwks = await getJson(jwksUri, 'Issuer key set request');
        if (!Array.isArray(jwks.keys)) {
            throw new LumoAuthValidationError("The issuer's key set has no keys member.", [{ jwks_uri: jwksUri }]);
        }
        return jwks.keys as JsonWebKey[];
    }

    /** The authorization URL of a pushed request: `client_id` and `request_uri` only. */
    private requestUriUrl(requestUri: string, clientId: string): string {
        const params = new URLSearchParams({ client_id: clientId, request_uri: requestUri });
        return `${this.routeUrl('oauth.authorize')}?${params.toString()}`;
    }

    // ── Token Exchange ───────────────────────────────────────────────

    /**
     * Exchange an authorization code for tokens using PKCE.
     */
    async exchangeCodeForTokens(
        options: TokenExchangeOptions
    ): Promise<TokenResponse> {
        const body = new URLSearchParams({
            grant_type: 'authorization_code',
            code: options.code,
            redirect_uri: options.redirectUri,
            client_id: this.clientId,
            code_verifier: options.codeVerifier,
        });
        const details = authorizationDetailsTokenParameter(options.authorizationDetails, 'exchangeCodeForTokens()');
        if (details !== undefined) body.set('authorization_details', details);
        return this.authenticatedTokenRequest(body, 'exchangeCodeForTokens', options.clientSecret, options.clientAuth);
    }

    /**
     * Exchange username/password for tokens (Resource Owner Password grant).
     *
     * @deprecated LumoAuth does not offer the password grant: the token
     * endpoint answers `unsupported_grant_type`. Use the authorization code
     * flow (`buildAuthorizationUrl()`), or `loginWithPassword()` from a page
     * on LumoAuth's own origin. Kept so that existing code still compiles.
     */
    async passwordGrant(
        username: string,
        password: string,
        scope = 'openid profile email',
        redirectUri?: string
    ): Promise<TokenResponse> {
        const params: Record<string, string> = {
            grant_type: 'password',
            username,
            password,
            client_id: this.clientId,
            scope,
        };
        if (redirectUri) {
            params.redirect_uri = redirectUri;
        }

        return this.postTokenRequest(new URLSearchParams(params));
    }

    // ── Token Refresh ────────────────────────────────────────────────

    /**
     * Refresh an access token using a refresh token
     * (`grant_type=refresh_token`). A confidential client passes its
     * `clientSecret` or `clientAuth`. `authorizationDetails` asks for a
     * subset of the granted RFC 9396 details.
     */
    async refreshToken(refreshToken: string, options: RefreshTokenOptions = {}): Promise<TokenResponse> {
        const body = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: this.clientId,
        });
        const details = authorizationDetailsTokenParameter(options.authorizationDetails, 'refreshToken()');
        if (details !== undefined) body.set('authorization_details', details);
        return this.authenticatedTokenRequest(body, 'refreshToken', options.clientSecret, options.clientAuth);
    }

    /**
     * A token request with `client_secret` (the older option) or with one
     * client authentication. Without either, the body names only `client_id`.
     */
    private async authenticatedTokenRequest(
        body: URLSearchParams,
        caller: string,
        clientSecret: string | undefined,
        clientAuth: ClientAuthentication | undefined,
    ): Promise<TokenResponse> {
        if (!clientAuth) {
            assertCredential(clientSecret, 'clientSecret');
            if (clientSecret) body.set('client_secret', clientSecret);
            return this.postTokenRequest(body);
        }
        if (clientSecret) {
            throw new LumoAuthConfigError(`${caller}(): pass clientSecret or clientAuth, not both.`);
        }
        checkClientAuthentication(clientAuth, this.clientId, caller);
        // Built for every attempt: a DPoP nonce retry needs a new client assertion.
        const answer = await this.postForm<TokenResponse>(
            this.routeUrl('oauth.token'),
            async () => {
                const attempt = new URLSearchParams(body);
                const headers: Record<string, string> = {};
                await this.applyClientAuth(clientAuth, this.clientId, attempt, headers, caller);
                return { body: attempt, headers };
            },
            'Token request',
            'TOKEN_ERROR',
            {},
            { dpop: true },
        );
        return AuthModule.withAccessToken(answer);
    }

    // ── Signed request objects (JAR, RFC 9101) ───────────────────────

    /**
     * Sign authorization request parameters into a request object (RFC
     * 9101): header `typ: oauth-authz-req+jwt`, `alg`, `kid`; claims = the
     * parameters plus `iss` and `client_id` = the client ID, `aud` = the
     * organization's issuer identifier, `iat`, `nbf` (now), `exp` (default 5
     * minutes, at most 10) and a random `jti`. Parameters with the value
     * `undefined` are left out. `authorization_details` (RFC 9396) is a list
     * of objects, or its JSON string, and becomes a JSON array claim. Send it
     * by PAR or as the `request` parameter; `buildAuthorizationUrl({
     * requestObject })` does either.
     *
     * Server code: the key is the application's private key (Web Crypto, so
     * it also runs in edge runtimes). `@lumoauth/backend` also takes PEM of
     * other forms and Node `KeyObject`s.
     *
     * @throws {LumoAuthConfigError} without a key or a client ID; for a
     *   lifetime outside 1–600 seconds; for a parameter that the SDK sets
     *   (`iss`, `aud`, `iat`, `nbf`, `exp`, `jti`) or that a request object
     *   may not carry (`request`, `request_uri`), or a `client_id` of another
     *   client; for a public key or one that does not fit `alg`.
     */
    async createRequestObject(params: RequestObjectParameters, options: RequestObjectSigningOptions): Promise<string> {
        const clientId = options?.clientId ?? this.clientId;
        if (!clientId) {
            throw new LumoAuthConfigError("createRequestObject() needs the application's clientId.");
        }
        if (!options?.key) {
            throw new LumoAuthConfigError("createRequestObject() needs the application's private key.");
        }
        const lifetime = options.lifetime ?? REQUEST_OBJECT_LIFETIME;
        if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > REQUEST_OBJECT_MAX_LIFETIME) {
            throw new LumoAuthConfigError(`createRequestObject(): lifetime must be a whole number of seconds from 1 to ${REQUEST_OBJECT_MAX_LIFETIME}.`);
        }
        const claims: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(params ?? {})) {
            if (value === undefined || value === null) continue;
            if (REQUEST_OBJECT_RESERVED.includes(name)) {
                throw new LumoAuthConfigError(`createRequestObject(): ${name} may not be a parameter of the request object.`);
            }
            if (name === 'client_id' && value !== clientId) {
                throw new LumoAuthConfigError(`createRequestObject(): client_id ${value} is not the client of the request (${clientId}).`);
            }
            if (name === 'authorization_details') {
                const details = authorizationDetailsClaim(value, 'createRequestObject()');
                if (details) claims[name] = details;
                continue;
            }
            claims[name] = value;
        }
        const alg = options.alg ?? defaultJwsAlgorithm(options.key);
        if (!alg || !isJwsAlgorithm(alg)) {
            throw new LumoAuthConfigError(`createRequestObject(): ${alg ? `algorithm ${String(alg)} is not accepted` : 'pass alg; it does not follow from this key'}.`);
        }
        const now = Math.floor(Date.now() / 1000);
        Object.assign(claims, {
            iss: clientId,
            client_id: clientId,
            aud: options.audience ?? this.address.issuer,
            iat: now,
            nbf: now,
            exp: now + lifetime,
            jti: randomJwtId(),
        });
        const header: Record<string, unknown> = { typ: REQUEST_OBJECT_TYP };
        if (options.kid) header.kid = options.kid;
        return signJws(header, claims, options.key, alg);
    }

    // ── Attestation-based client authentication ──────────────────────

    /**
     * The header pair of attestation-based client authentication
     * (`attest_jwt_client_auth`): `OAuth-Client-Attestation` (the attestation
     * as your attester issued it) and `OAuth-Client-Attestation-PoP`, a proof
     * of possession signed with the instance key: header `typ:
     * oauth-client-attestation-pop+jwt`; claims `iss` = the client ID, `aud`
     * = the organization's issuer identifier, `iat`, `exp` (default one
     * minute; LumoAuth needs it), a random `jti` and `challenge` when given.
     *
     * Each proof works once. For a call, pass `clientAttestationAuth()` as
     * `clientAuth`: it makes a new proof for every request. The application
     * needs attestation-based client authentication switched on, with the
     * attester's issuer and key set address.
     *
     * Browser-safe (Web Crypto): the instance key can be a non-extractable
     * `CryptoKey`.
     *
     * @throws {LumoAuthConfigError} when the attestation is not a JWT with
     *   `typ: oauth-client-attestation+jwt`, names another client in `sub`,
     *   or when the instance key is missing, public, or does not fit `alg`;
     *   for a lifetime outside 1–600 seconds.
     */
    async clientAttestationHeaders(options: ClientAttestationOptions): Promise<ClientAttestationHeaders> {
        const clientId = options?.clientId ?? this.clientId;
        if (!clientId) {
            throw new LumoAuthConfigError("clientAttestationHeaders() needs the application's clientId.");
        }
        const attestation = decodeJws(options?.attestation);
        if (!attestation) {
            throw new LumoAuthConfigError('clientAttestationHeaders(): the attestation is not a JWT.');
        }
        if (attestation.header.typ !== ATTESTATION_TYP) {
            throw new LumoAuthConfigError(`clientAttestationHeaders(): the attestation must have typ ${ATTESTATION_TYP}.`);
        }
        if (typeof attestation.payload.sub === 'string' && attestation.payload.sub !== clientId) {
            throw new LumoAuthConfigError(`clientAttestationHeaders(): the attestation is for ${attestation.payload.sub}, not for ${clientId}.`);
        }
        if (!options.instanceKey) {
            throw new LumoAuthConfigError("clientAttestationHeaders() needs the instance's private key.");
        }
        const lifetime = options.lifetime ?? ATTESTATION_POP_LIFETIME;
        if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > ATTESTATION_POP_MAX_LIFETIME) {
            throw new LumoAuthConfigError(`clientAttestationHeaders(): lifetime must be a whole number of seconds from 1 to ${ATTESTATION_POP_MAX_LIFETIME}.`);
        }
        const alg = options.alg ?? defaultJwsAlgorithm(options.instanceKey);
        if (!alg) {
            throw new LumoAuthConfigError('clientAttestationHeaders(): pass alg; it does not follow from the instance key.');
        }
        const now = Math.floor(Date.now() / 1000);
        const claims: Record<string, unknown> = {
            iss: clientId,
            aud: options.audience ?? this.address.issuer,
            iat: now,
            exp: now + lifetime,
            jti: randomJwtId(),
        };
        if (options.challenge) claims.challenge = options.challenge;
        const pop = await signJws({ typ: ATTESTATION_POP_TYP }, claims, options.instanceKey, alg);
        return { 'OAuth-Client-Attestation': options.attestation, 'OAuth-Client-Attestation-PoP': pop };
    }

    /**
     * Attestation-based client authentication for the `clientAuth` option
     * of a call (token, PAR, device authorization, introspection): a new
     * proof from {@link clientAttestationHeaders} for every request.
     */
    clientAttestationAuth(options: ClientAttestationOptions): ClientAuthentication {
        return { method: 'attest_jwt_client_auth', attestationHeaders: () => this.clientAttestationHeaders(options) };
    }

    // ── Device authorization (RFC 8628) ──────────────────────────────

    /**
     * Start the device authorization grant, for a device without a browser
     * or keyboard (a CLI, a TV, an agent on a headless host). Show the
     * person `userCode` and `verificationUri` (or `verificationUriComplete`
     * as a link or QR code), then call {@link pollDeviceToken}.
     *
     * The application needs the device code grant
     * (`urn:ietf:params:oauth:grant-type:device_code`).
     *
     * @throws {LumoAuthConfigError} without a client ID, or without the value
     *   that `clientAuth` needs.
     * @throws {LumoAuthApiError} when the server refuses: `code` is the
     *   server's `error`, for example `invalid_client`, `unauthorized_client`
     *   or `invalid_scope`.
     *
     * @example
     * ```ts
     * const start = await auth.deviceAuthorization({ scope: 'openid profile offline_access' });
     * console.log(`Open ${start.verificationUri} and enter ${start.userCode}`);
     * const tokens = await auth.pollDeviceToken(start.deviceCode, start);
     * ```
     */
    async deviceAuthorization(options: DeviceAuthorizationOptions = {}): Promise<DeviceAuthorization> {
        const body = new URLSearchParams();
        const headers: Record<string, string> = {};
        // The endpoint names the client from the body, also with Basic.
        await this.applyClientAuth(
            options.clientAuth ?? this.defaultClientAuthentication(),
            options.clientId ?? this.clientId,
            body,
            headers,
            'deviceAuthorization',
            true,
        );
        const scope = scopeParameter(options.scope);
        if (scope) body.set('scope', scope);
        if (options.resource) body.set('resource', options.resource);
        const details = authorizationDetailsParameter(options.authorizationDetails, 'deviceAuthorization()');
        if (details) body.set('authorization_details', details);

        const data = await this.postForm<Record<string, unknown>>(
            this.routeUrl('oauth.deviceAuthorization'),
            body,
            'Device authorization',
            'DEVICE_AUTHORIZATION_ERROR',
            headers,
        );
        const text = (name: string): string | undefined => (typeof data[name] === 'string' && data[name] !== '' ? (data[name] as string) : undefined);
        const seconds = (name: string): number | undefined => (typeof data[name] === 'number' && Number.isFinite(data[name]) ? (data[name] as number) : undefined);
        const deviceCode = text('device_code');
        const userCode = text('user_code');
        const verificationUri = text('verification_uri');
        const expiresIn = seconds('expires_in');
        if (!deviceCode || !userCode || !verificationUri || expiresIn === undefined) {
            throw new LumoAuthValidationError('The device authorization answer lacks device_code, user_code, verification_uri or expires_in.', [{ members: Object.keys(data ?? {}) }]);
        }
        return {
            deviceCode,
            userCode,
            verificationUri,
            verificationUriComplete: text('verification_uri_complete'),
            expiresIn,
            interval: seconds('interval') ?? 5,
            raw: data,
        };
    }

    /**
     * Poll the token endpoint until the person approved the device (RFC 8628
     * §3.4). Waits `interval` seconds (default 5) before each request, keeps
     * polling while the answer is `authorization_pending`, adds 5 seconds for
     * good on `slow_down`, and stops at `expiresIn`. Pass the result of
     * {@link deviceAuthorization} as the options to use its timings.
     *
     * @throws {LumoAuthApprovalDeniedError} when the person denied the device (`access_denied`).
     * @throws {LumoAuthApprovalTimeoutError} on `expired_token`, or when `expiresIn` passes.
     * @throws {LumoAuthApiError} for any other error answer, with the server's code.
     */
    async pollDeviceToken(deviceCode: string, options: PollDeviceTokenOptions = {}): Promise<TokenResponse> {
        if (!deviceCode) {
            throw new LumoAuthConfigError('pollDeviceToken() needs the device code of deviceAuthorization().');
        }
        const clientId = options.clientId ?? this.clientId;
        const clientAuth = options.clientAuth ?? this.defaultClientAuthentication();
        checkClientAuthentication(clientAuth, clientId, 'pollDeviceToken');
        return pollTokenEndpoint<TokenResponse>(
            (signal) =>
                this.sendForm(
                    this.routeUrl('oauth.token'),
                    async () => {
                        const body = new URLSearchParams({ grant_type: DEVICE_CODE_GRANT, device_code: deviceCode });
                        const headers: Record<string, string> = {};
                        await this.applyClientAuth(clientAuth, clientId, body, headers, 'pollDeviceToken');
                        return { body, headers };
                    },
                    'Device token request',
                    { dpop: true, signal },
                ),
            options,
            'Device token request',
        );
    }

    // ── Workload Authorization Grant ─────────────────────────────────

    /**
     * Ask LumoAuth for a Workload Authorization Grant for an agent
     * (draft-carleton-workload-authz-grant-02).
     *
     * The organization is the agent's platform and LumoAuth its Workload
     * Identity Provider: the answer is a short-lived signed statement that
     * names the agent at one other authorization server. The agent presents
     * it there ({@link redeemWorkloadGrant}) and gets an access token from
     * that server.
     *
     * `subjectToken` is the agent's own access token: it is the credential
     * of this call, so no client authentication is sent (no `client_id`, no
     * secret, no `Authorization` header). `audience` is the issuer identifier
     * of the other authorization server, exactly as it is listed in the
     * portal under Agents › Agent platforms. It is sent as given: a trailing
     * slash counts. `scopes` asks for some of the scopes that the
     * organization lists for that server; without it the grant carries all
     * of them.
     *
     * Pass `dpop` when the agent's token is DPoP-bound.
     * `LumoAgent.requestWorkloadGrant()` of `@lumoauth/agent` does all of
     * this with the agent's own token.
     *
     * A grant is valid for a few minutes and works once. The SDK does not keep it.
     *
     * @throws {LumoAuthValidationError} for an empty token or audience
     *   (before any request), and for an answer that is not a grant.
     * @throws {LumoAuthApiError} when LumoAuth refuses: `code` is
     *   `invalid_target` (the server is not listed, or the agent is not named
     *   for it), `invalid_scope` or `invalid_grant`.
     * @throws {LumoAuthBudgetExceededError} when the agent's budget is spent
     *   (429 `budget_exceeded`).
     *
     * @example
     * ```ts
     * const grant = await auth.requestWorkloadGrant(agentAccessToken, 'https://auth.tickets.example');
     * const token = await auth.redeemWorkloadGrant(grant, 'https://tickets.example/mcp', {
     *   tokenEndpoint: 'https://auth.tickets.example/oauth/token',
     * });
     * ```
     */
    async requestWorkloadGrant(
        subjectToken: string,
        audience: string,
        options: RequestWorkloadGrantOptions = {},
    ): Promise<WorkloadGrant> {
        if (typeof subjectToken !== 'string' || subjectToken === '') {
            throw new LumoAuthValidationError("subjectToken is required: the agent's own access token", [{ field: 'subjectToken' }]);
        }
        if (typeof audience !== 'string' || audience === '') {
            throw new LumoAuthValidationError('audience is required: the issuer identifier of the authorization server', [
                { field: 'audience' },
            ]);
        }
        const form = new URLSearchParams({
            grant_type: TOKEN_EXCHANGE_GRANT,
            requested_token_type: WORKLOAD_GRANT.TOKEN_TYPE,
            audience,
            subject_token: subjectToken,
            subject_token_type: options?.subjectTokenType ?? TOKEN_TYPES.ACCESS_TOKEN,
        });
        const scope = grantScope(options?.scopes);
        if (scope) form.set('scope', scope);

        const what = 'Workload Authorization Grant request';
        const res = await this.sendForm(this.routeUrl('oauth.token'), async () => ({ body: form, headers: {} }), what, {
            dpop: options?.dpop ?? false,
        });
        const answer = await readJsonBody(res);
        if (!res.ok) {
            throw oauthErrorFromResponse(res.status, answer, what, 'TOKEN_ERROR', res.headers);
        }
        const grant = answer.access_token;
        if (typeof grant !== 'string' || grant === '' || answer.issued_token_type !== WORKLOAD_GRANT.TOKEN_TYPE) {
            // The answer may hold a token: it is not put in the error.
            throw new LumoAuthValidationError(
                `Unexpected answer to a Workload Authorization Grant request: no grant of type ${WORKLOAD_GRANT.TOKEN_TYPE}`,
                [{ field: typeof grant !== 'string' || grant === '' ? 'access_token' : 'issued_token_type' }],
            );
        }
        const expiresIn = answer.expires_in;
        return workloadGrantResult(
            grant,
            typeof expiresIn === 'number' && Number.isFinite(expiresIn) ? Math.trunc(expiresIn) : null,
            typeof answer.scope === 'string' ? answer.scope : null,
            audience,
        );
    }

    /**
     * Present a Workload Authorization Grant at a token endpoint and get an
     * access token (`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`).
     *
     * `assertion` is the grant: the string, or the {@link WorkloadGrant}
     * from {@link requestWorkloadGrant}. `resource` (RFC 8707) is the one
     * API or MCP server that the token is for. `scopes` narrows what the
     * authorization server would give.
     *
     * Without `tokenEndpoint` the grant goes to the token endpoint of the
     * organization that this client is configured for: use that when the
     * organization registered the agent's platform. With `tokenEndpoint` it
     * goes to that URL and nowhere else: a redirect is an error, not a
     * second request.
     *
     * The grant is the only credential of this call. The SDK sends no client
     * ID, no secret, no client assertion, no API key and no `Authorization`
     * header. `dpop` binds the issued token to the signer's key. A grant
     * works once, so the call is never repeated after a refusal, and the
     * answer never holds a refresh token: request a new grant when the
     * access token expires.
     *
     * @throws {LumoAuthValidationError} for an empty grant or resource, or a
     *   `tokenEndpoint` that is not an acceptable URL (before any request).
     * @throws {LumoAuthApiError} when the authorization server refuses the
     *   grant, with its `error` as `code` (for example `invalid_grant`).
     */
    async redeemWorkloadGrant(
        assertion: string | WorkloadGrant,
        resource: string,
        options: RedeemWorkloadGrantOptions = {},
    ): Promise<TokenResponse> {
        const grant = typeof assertion === 'object' && assertion !== null ? assertion.grant : assertion;
        if (typeof grant !== 'string' || grant === '') {
            throw new LumoAuthValidationError('assertion is required: the Workload Authorization Grant', [{ field: 'assertion' }]);
        }
        if (typeof resource !== 'string' || resource === '') {
            throw new LumoAuthValidationError('resource is required: the one API or MCP server the token is for', [
                { field: 'resource' },
            ]);
        }
        const form = new URLSearchParams({
            grant_type: WORKLOAD_GRANT.GRANT_TYPE,
            assertion: grant,
            resource,
        });
        const scope = grantScope(options?.scopes);
        if (scope) form.set('scope', scope);

        const what = 'Workload Authorization Grant redemption';
        const dpop = options?.dpop ?? false;
        if (options?.tokenEndpoint === undefined || options.tokenEndpoint === null) {
            return this.postForm<TokenResponse>(this.routeUrl('oauth.token'), form, what, 'TOKEN_ERROR', {}, { dpop });
        }
        // Another authorization server: this URL and no other. A redirect is
        // an error, not a second request with the grant.
        return this.postForm<TokenResponse>(externalTokenEndpoint(options.tokenEndpoint), form, what, 'TOKEN_ERROR', {}, {
            dpop,
            redirect: 'error',
        });
    }

    // ── Transaction tokens ───────────────────────────────────────────

    /**
     * Exchange the token of an incoming request for a transaction token: a
     * signed token that lasts 300 seconds and carries the user, the scope
     * and the purpose to the internal services behind your entry service.
     * An internal service checks it with `verifyTransactionToken()` of
     * `@lumoauth/agent`.
     *
     * The organization switches transaction tokens on in its settings. While
     * they are off, LumoAuth refuses the request with `invalid_request`.
     *
     * ```ts
     * const txn = await lumo.auth.requestTransactionToken(userAccessToken, {
     *   purpose: 'schedule-meeting',
     *   scopes: ['calendar:read'],
     * });
     * await fetch(internalUrl, { headers: { 'Txn-Token': txn.token } });
     * ```
     *
     * @param subjectToken The token of the incoming request.
     * @throws {LumoAuthValidationError} before any request for an empty
     *   subject token, a refresh token as the subject or a purpose that is
     *   not 1 to 64 printable ASCII characters without a space; and for an
     *   answer that holds no transaction token.
     */
    async requestTransactionToken(
        subjectToken: string,
        options: RequestTransactionTokenOptions = {},
    ): Promise<TransactionToken> {
        if (typeof subjectToken !== 'string' || subjectToken === '') {
            throw new LumoAuthValidationError('subjectToken is required: the token of the incoming request', [{ field: 'subjectToken' }]);
        }
        const subjectTokenType = options?.subjectTokenType ?? TOKEN_TYPES.ACCESS_TOKEN;
        if (subjectTokenType === TOKEN_TYPES.REFRESH_TOKEN) {
            throw new LumoAuthValidationError('A refresh token cannot be the subject of a transaction token.', [
                { field: 'subjectTokenType' },
            ]);
        }
        const purpose = options?.purpose;
        if (purpose !== undefined && purpose !== null && (typeof purpose !== 'string' || !/^[\x21-\x7e]{1,64}$/.test(purpose))) {
            throw new LumoAuthValidationError('purpose must be 1 to 64 printable ASCII characters without a space.', [
                { field: 'purpose' },
            ]);
        }
        const scope = grantScope(options?.scopes);
        const clientAuth = options?.clientAuth ?? this.defaultClientAuthentication();

        const what = 'Transaction token request';
        const res = await this.sendForm(
            this.routeUrl('oauth.token'),
            async () => {
                const body = new URLSearchParams({
                    grant_type: TOKEN_EXCHANGE_GRANT,
                    subject_token: subjectToken,
                    subject_token_type: subjectTokenType,
                    requested_token_type: TRANSACTION_TOKEN.TOKEN_TYPE,
                });
                if (typeof purpose === 'string') body.set('purpose', purpose);
                // `scope` is the only member of azd.
                if (scope) body.set('azd', JSON.stringify({ scope }));
                const headers: Record<string, string> = {};
                await this.applyClientAuth(clientAuth, this.clientId, body, headers, 'requestTransactionToken');
                return { body, headers };
            },
            what,
            { dpop: options?.dpop ?? false },
        );
        const answer = await readJsonBody(res);
        if (!res.ok) throw oauthErrorFromResponse(res.status, answer, what, 'TOKEN_ERROR', res.headers);
        const token = answer.access_token;
        if (typeof token !== 'string' || token === '' || answer.issued_token_type !== TRANSACTION_TOKEN.TOKEN_TYPE) {
            // The answer may hold a token: it is not put in the error.
            throw new LumoAuthValidationError(
                `Unexpected answer to a transaction token request: no token of type ${TRANSACTION_TOKEN.TOKEN_TYPE}`,
                [{ field: typeof token !== 'string' || token === '' ? 'access_token' : 'issued_token_type' }],
            );
        }
        return redacting<TransactionToken>(
            { token, expiresIn: wholeSeconds(answer.expires_in), issuedTokenType: TRANSACTION_TOKEN.TOKEN_TYPE },
            'token',
        );
    }

    // ── Cross App Access (ID-JAG) ────────────────────────────────────

    /** A client credential for an ID-JAG call, or a configuration error before any request. */
    private identityAssertionClientAuth(given: ClientAuthentication | undefined, caller: string): ClientAuthentication {
        const clientAuth = given ?? this.defaultClientAuthentication();
        if (!clientAuth || clientAuth.method === 'none') {
            throw new LumoAuthConfigError(
                `${caller}() needs a client credential: configure the client secret of the application, or pass clientAuth.`,
            );
        }
        return clientAuth;
    }

    /**
     * Exchange the user's ID token for an identity assertion (ID-JAG) that
     * names the authorization server of another application. The other
     * application's authorization server gives an access token for it, with
     * no second consent screen ({@link redeemIdentityAssertion} when that
     * server is LumoAuth).
     *
     * ```ts
     * const jag = await lumo.auth.requestIdentityAssertion(idToken, 'https://auth.wiki-app.example.com', {
     *   scopes: ['mcp:read'],
     * });
     * ```
     *
     * @param idToken The ID token of the signed-in user.
     * @param audience The issuer of the other authorization server, exactly
     *   as its discovery document publishes it (a trailing slash counts).
     * @throws {LumoAuthValidationError} before any request for an empty ID
     *   token or audience, and for an answer that holds no assertion.
     * @throws {LumoAuthConfigError} before any request when the client has no credential.
     * @throws {LumoAuthApiError} when LumoAuth refuses (`invalid_target`, `invalid_scope`, `invalid_grant`).
     */
    async requestIdentityAssertion(
        idToken: string,
        audience: string,
        options: RequestIdentityAssertionOptions = {},
    ): Promise<IdentityAssertion> {
        if (typeof idToken !== 'string' || idToken === '') {
            throw new LumoAuthValidationError("idToken is required: the user's ID token", [{ field: 'idToken' }]);
        }
        if (typeof audience !== 'string' || audience === '') {
            throw new LumoAuthValidationError('audience is required: the issuer of the other authorization server', [
                { field: 'audience' },
            ]);
        }
        const resource = options?.resource;
        if (resource !== undefined && resource !== null && (typeof resource !== 'string' || resource === '')) {
            throw new LumoAuthValidationError('resource must be a non-empty string.', [{ field: 'resource' }]);
        }
        const clientAuth = this.identityAssertionClientAuth(options?.clientAuth, 'requestIdentityAssertion');
        const scope = grantScope(options?.scopes);

        const what = 'Identity assertion request';
        const res = await this.sendForm(
            this.routeUrl('oauth.token'),
            async () => {
                const body = new URLSearchParams({
                    grant_type: TOKEN_EXCHANGE_GRANT,
                    requested_token_type: IDENTITY_ASSERTION.TOKEN_TYPE,
                    subject_token: idToken,
                    subject_token_type: TOKEN_TYPES.ID_TOKEN,
                    // As given: no trimming, and the trailing slash is kept.
                    audience,
                });
                if (scope) body.set('scope', scope);
                if (typeof resource === 'string') body.set('resource', resource);
                const headers: Record<string, string> = {};
                await this.applyClientAuth(clientAuth, this.clientId, body, headers, 'requestIdentityAssertion');
                return { body, headers };
            },
            what,
            {},
        );
        const answer = await readJsonBody(res);
        if (!res.ok) throw oauthErrorFromResponse(res.status, answer, what, 'TOKEN_ERROR', res.headers);
        const assertion = answer.access_token;
        if (typeof assertion !== 'string' || assertion === '' || answer.issued_token_type !== IDENTITY_ASSERTION.TOKEN_TYPE) {
            throw new LumoAuthValidationError(
                `Unexpected answer to an identity assertion request: no assertion of type ${IDENTITY_ASSERTION.TOKEN_TYPE}`,
                [{ field: typeof assertion !== 'string' || assertion === '' ? 'access_token' : 'issued_token_type' }],
            );
        }
        return redacting<IdentityAssertion>(
            {
                assertion,
                expiresIn: wholeSeconds(answer.expires_in),
                scope: typeof answer.scope === 'string' ? answer.scope : null,
                audience,
            },
            'assertion',
        );
    }

    /**
     * Present an identity assertion (ID-JAG) at the token endpoint of the
     * organization that this client is configured for, and get an access
     * token. The application authenticates with its own credential at this
     * organization. The assertion carries the resource and the audience, so
     * the call sends neither.
     *
     * An assertion works once: the call is never repeated after a refusal.
     * The answer never holds a refresh token. When the access token
     * expires, request a new assertion and redeem it.
     *
     * @param assertion The assertion: the string, or the result of {@link requestIdentityAssertion}.
     * @throws {LumoAuthValidationError} before any request for an empty assertion.
     * @throws {LumoAuthConfigError} before any request when the client has no credential.
     * @throws {LumoAuthApiError} when LumoAuth refuses, for example `invalid_grant` for a used or expired assertion.
     */
    async redeemIdentityAssertion(
        assertion: string | IdentityAssertion,
        options: RedeemIdentityAssertionOptions = {},
    ): Promise<TokenResponse> {
        const value = typeof assertion === 'object' && assertion !== null ? assertion.assertion : assertion;
        if (typeof value !== 'string' || value === '') {
            throw new LumoAuthValidationError('assertion is required: the identity assertion (ID-JAG)', [{ field: 'assertion' }]);
        }
        const clientAuth = this.identityAssertionClientAuth(options?.clientAuth, 'redeemIdentityAssertion');
        const scope = grantScope(options?.scopes);
        return this.postForm<TokenResponse>(
            this.routeUrl('oauth.token'),
            async () => {
                const body = new URLSearchParams({ grant_type: IDENTITY_ASSERTION.GRANT_TYPE, assertion: value });
                if (scope) body.set('scope', scope);
                const headers: Record<string, string> = {};
                await this.applyClientAuth(clientAuth, this.clientId, body, headers, 'redeemIdentityAssertion');
                return { body, headers };
            },
            'Identity assertion redemption',
            'TOKEN_ERROR',
            {},
            { dpop: options?.dpop ?? true },
        );
    }

    /**
     * How the client authenticates when a call names no `clientAuth`. In
     * this module, a public client: `client_id` only. `@lumoauth/backend`
     * uses its client secret.
     */
    protected defaultClientAuthentication(): ClientAuthentication {
        return { method: 'none' };
    }

    // ── Token Revocation ─────────────────────────────────────────────

    /**
     * Revoke a token, access or refresh (RFC 7009, `POST …/oauth/revoke`).
     * The endpoint needs client authentication, so the request carries
     * `client_id`, and `client_secret` when one is given. Revoking a refresh
     * token also revokes the access tokens issued with it.
     *
     * On sign-out, revoke the refresh token: revoking an access token leaves
     * the refresh token usable.
     *
     * Best-effort: network errors, error replies and no answer within
     * `timeoutMs` (default 5000) are ignored, so a sign-out that awaits this
     * call always goes on. `keepalive` lets the browser finish the request
     * when the page goes away.
     */
    async revokeToken(
        token: string,
        accessToken?: string,
        options: {
            clientSecret?: string;
            clientAuth?: ClientAuthentication;
            tokenTypeHint?: 'access_token' | 'refresh_token';
            timeoutMs?: number;
            keepalive?: boolean;
        } = {},
    ): Promise<void> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? REVOKE_TIMEOUT_MS);
        try {
            await this.sendForm(
                this.routeUrl('oauth.revoke'),
                async () => {
                    const headers: Record<string, string> = {};
                    const body = new URLSearchParams({ token });
                    if (options.tokenTypeHint) body.set('token_type_hint', options.tokenTypeHint);
                    if (options.clientAuth) {
                        // The application authenticates itself; no Bearer header next to it.
                        await this.applyClientAuth(options.clientAuth, this.clientId, body, headers, 'revokeToken');
                    } else {
                        if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
                        body.set('client_id', this.clientId);
                        assertCredential(options.clientSecret, 'clientSecret');
                        if (options.clientSecret) body.set('client_secret', options.clientSecret);
                    }
                    return { body, headers };
                },
                'Token revocation',
                { signal: controller.signal, keepalive: options.keepalive },
            );
        } catch {
            // Best-effort revocation — don't throw
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * The OIDC end-session URL (RP-initiated logout, `…/oauth/logout`).
     * Send the browser here to end the LumoAuth session as well.
     */
    buildEndSessionUrl(options: {
        idTokenHint?: string;
        postLogoutRedirectUri?: string;
        state?: string;
    } = {}): string {
        const url = new URL(this.routeUrl('oauth.logout'));
        if (options.idTokenHint) url.searchParams.set('id_token_hint', options.idTokenHint);
        if (options.postLogoutRedirectUri) {
            url.searchParams.set('post_logout_redirect_uri', options.postLogoutRedirectUri);
        }
        if (options.state) url.searchParams.set('state', options.state);
        return url.toString();
    }

    // ── User Info ────────────────────────────────────────────────────

    /**
     * Fetch user info from the OIDC userinfo endpoint.
     */
    async getUserInfo(accessToken: string, options: { tokenType?: string | null } = {}): Promise<UserInfo> {
        // A DPoP-bound token travels with the DPoP scheme and a proof (`ath`).
        const call = authorizedFetch({ accessToken, tokenType: options.tokenType, dpop: this.dpop, fetch: this.fetchFn });
        let res: Response;
        try {
            res = await call(this.routeUrl('oauth.userinfo'), { headers: { Accept: 'application/json' } });
        } catch (error) {
            if (error instanceof LumoAuthError) throw error;
            throw new LumoAuthNetworkError(`UserInfo request failed: ${error instanceof Error ? error.message : String(error)}`, error);
        }

        if (!res.ok) {
            throw new LumoAuthApiError(
                `UserInfo request failed: ${res.status}`,
                'USERINFO_ERROR',
                res.status,
                undefined,
                res.status === 429 || res.status >= 500 ? retryAfterSeconds(res.headers) : undefined,
            );
        }

        return (await res.json()) as UserInfo;
    }

    // ── Magic Link ───────────────────────────────────────────────────

    /**
     * Ask the server to mail a sign-in link to an address, from your own
     * sign-in form.
     *
     * The request names your application (`clientId`) and sends no cookie.
     * From a browser it must come from one of the application's allowed
     * origins. The server answers the same way whether or not the address
     * belongs to an account, and mails the link only when it does.
     *
     * The link opens a confirmation page on the LumoAuth origin. After the
     * person confirms, they are signed in there and sent to `returnTo`. This
     * method signs nobody in and returns no tokens: on that page, start the
     * normal sign-in (`buildAuthorizationUrl()`), which now completes without
     * a prompt.
     *
     * @throws {LumoAuthApiError} when the server refuses the request. `code`
     *   is the server's reason: `magic_link_disabled`, `invalid_client`,
     *   `origin_not_allowed`, `invalid_return_to`, `captcha_required`,
     *   `captcha_failed`, `rate_limited` or `invalid_request`.
     * @throws {LumoAuthNetworkError} when the server cannot be reached.
     *
     * @example
     * ```ts
     * await auth.requestMagicLink({
     *   email: 'user@example.com',
     *   returnTo: 'https://app.example.com/signed-in',
     * });
     * // Show "Check your inbox".
     * ```
     */
    async requestMagicLink(options: MagicLinkOptions): Promise<MagicLinkResult> {
        const url = this.routeUrl('web.magicLink');

        const payload: Record<string, string> = {
            email: options.email,
            client_id: this.clientId,
        };
        const returnTo = options.returnTo ?? options.redirectUri;
        if (returnTo) {
            payload.return_to = returnTo;
        }
        if (options.captchaToken) {
            payload.captcha_token = options.captchaToken;
        }

        let res: Response;
        try {
            // No `credentials`: the endpoint reads no cookie.
            res = await this.fetchFn(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify(payload),
            });
        } catch (error) {
            throw new LumoAuthNetworkError(
                `Magic link request failed: ${error instanceof Error ? error.message : String(error)}`,
                error
            );
        }

        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) {
            throw new LumoAuthApiError(
                typeof data.message === 'string' ? data.message : `Magic link request failed: ${res.status}`,
                typeof data.error === 'string' ? data.error : 'MAGIC_LINK_ERROR',
                res.status,
                data
            );
        }

        // Only the server's own answer counts. Anything else (an HTML page
        // from a proxy, an older server) is not "sent".
        return { sent: data.status === 'sent' };
    }

    // ── Email-first: the organization's sign-in methods ──────────────

    /**
     * The email-first step of your own sign-in form: ask which sign-in
     * methods the organization offers, then show the next step.
     *
     * The request names your application (`clientId`) and sends no cookie.
     * From a browser it must come from one of the application's allowed
     * origins.
     *
     * The answer is the same for every address. `exists` is `true` whenever
     * the server answered: it does not say whether the address has an
     * account, and nothing in the result does. Show the same next step to
     * everyone. An unknown address fails there in the same way as a wrong
     * password.
     *
     * Never throws: when the check is not available (network failure, rate
     * limit, a refused request such as an origin that is not allowed), every
     * flag is `false`, `exists` included. Fall back to the hosted login page.
     *
     * @example
     * ```ts
     * const methods = await auth.checkEmailExists('user@example.com');
     * if (!methods.exists) {
     *   // The check was not available: use the hosted login page.
     * } else if (methods.magicLinkEnabled) {
     *   // Offer "Email me a sign-in link".
     * } else if (methods.passwordEnabled) {
     *   // Show the password step.
     * }
     * ```
     */
    async checkEmailExists(email: string): Promise<EmailCheckResult> {
        const url = this.routeUrl('web.checkEmail');

        try {
            // No `credentials`: the endpoint reads no cookie.
            const res = await this.fetchFn(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ email, client_id: this.clientId }),
            });

            if (!res.ok) {
                return EMPTY_EMAIL_CHECK;
            }

            const data = await res.json() as Record<string, unknown>;
            // Organization-level methods only. The per-address fields stay
            // in the type for older code and are always false.
            return {
                exists: data.exists === true,
                hasPasskey: false,
                hasPushDevice: false,
                magicLinkEnabled: data.magic_link_enabled === true,
                passkeyEnabled: data.passkey_enabled === true,
                passwordEnabled: data.password_enabled === true,
            };
        } catch {
            return EMPTY_EMAIL_CHECK;
        }
    }

    /**
     * Sign in with an email and password, without leaving your app.
     *
     * This is what lets you render your own sign-in form. It authenticates and
     * establishes the session; it does NOT return tokens. On `complete`,
     * continue the normal PKCE flow — `/authorize` now issues a code without
     * showing the hosted login page, so the redirect is invisible to the user.
     *
     * From a browser, this call works only when your form is served from the
     * same origin as LumoAuth's own pages: the hosted domain, or your
     * organization's custom domain. The endpoint sets the session cookie, so
     * LumoAuth answers no cross-origin request for it. An allowed origin of
     * your application does not open it (allowed origins are for calls that
     * carry no cookie, such as the token exchange). From another origin the
     * browser blocks the request and this method returns `{ status: 'error' }`.
     * Use the hosted sign-in page, or `requestMagicLink()`, in that case.
     */
    async loginWithPassword(params: {
        email: string;
        password: string;
    }): Promise<PasswordLoginResult> {
        const url = this.routeUrl('oauth.loginJson');

        try {
            const res = await this.fetchFn(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({ email: params.email, password: params.password }),
            });
            const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
            const status = typeof data.status === 'string' ? data.status : 'error';
            return {
                status: status as PasswordLoginStatus,
                challengeUrl:
                    typeof data.challenge_url === 'string' ? data.challenge_url : undefined,
            };
        } catch {
            // Network failure is reported as its own status rather than thrown,
            // so a sign-in form can render one error path for every outcome.
            return { status: 'error' };
        }
    }

    // ── Internal ─────────────────────────────────────────────────────

    protected async postTokenRequest(body: URLSearchParams): Promise<TokenResponse> {
        return AuthModule.withAccessToken(
            await this.postForm<TokenResponse>(this.routeUrl('oauth.token'), body, 'Token request', 'TOKEN_ERROR', {}, { dpop: true }),
        );
    }

    /** A token answer without an access token is an error: no session is made or renewed from it. */
    private static withAccessToken(answer: TokenResponse): TokenResponse {
        const token: unknown = (answer as Partial<TokenResponse> | null)?.access_token;
        if (typeof token !== 'string' || token === '') {
            throw new LumoAuthValidationError('The answer of the token endpoint has no access_token.', []);
        }
        return answer;
    }

    /**
     * Add a client authentication to a form; an assertion that the SDK signs
     * (`privateKey`) gets the organization's issuer as `aud`.
     */
    protected applyClientAuth(
        auth: ClientAuthentication,
        clientId: string,
        body: URLSearchParams,
        headers: Record<string, string>,
        caller: string,
        clientIdWithBasic = false,
    ): Promise<void> {
        return applyClientAuthentication(auth, clientId, body, headers, { caller, clientIdWithBasic, audience: this.address.issuer });
    }

    /**
     * POST a form to an OAuth endpoint and return the answer. `build` makes
     * the body (and headers) for every attempt, so that a retry after a DPoP
     * `use_dpop_nonce` answer carries a new client assertion. With `dpop`
     * (`true` for the configured signer, or a signer for this call), each
     * attempt carries a new proof. `redirect` is fetch's redirect mode, for
     * a request whose body must not follow a redirect.
     */
    protected async sendForm(
        url: string,
        build: () => Promise<{ body: URLSearchParams; headers: Record<string, string> }>,
        what: string,
        options: { dpop?: boolean | DpopProofProvider; signal?: AbortSignal; redirect?: RequestRedirect; keepalive?: boolean },
    ): Promise<Response> {
        const init = async (): Promise<RequestInit> => {
            const { body, headers } = await build();
            return {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
                body,
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.redirect ? { redirect: options.redirect } : {}),
                ...(options.keepalive ? { keepalive: true } : {}),
            };
        };
        const signer = typeof options.dpop === 'object' ? options.dpop : options.dpop ? this.dpop : undefined;
        try {
            return signer ? await fetchWithDpop(this.fetchFn, url, init, signer) : await this.fetchFn(url, await init());
        } catch (error) {
            if (options.signal?.aborted) throw options.signal.reason;
            if (error instanceof LumoAuthError) throw error;
            throw new LumoAuthNetworkError(`${what} failed: ${error instanceof Error ? error.message : String(error)}`, error);
        }
    }

    /**
     * POST a form to an OAuth endpoint and read the JSON answer. An error
     * answer throws as `oauthErrorFromResponse()` says: the contract's body
     * codes and status map, else `LumoAuthApiError` with the server's `error`
     * as `code` (`defaultCode` without one); a failed request throws
     * `LumoAuthNetworkError`. `body` is a form, or a function that builds it
     * (with headers) for every attempt.
     */
    protected async postForm<T>(
        url: string,
        body: URLSearchParams | (() => Promise<{ body: URLSearchParams; headers: Record<string, string> }>),
        what: string,
        defaultCode: string,
        headers: Record<string, string> = {},
        options: { dpop?: boolean | DpopProofProvider; redirect?: RequestRedirect } = {},
    ): Promise<T> {
        const build = typeof body === 'function' ? body : async () => ({ body, headers });
        const res = await this.sendForm(url, build, what, options);
        if (!res.ok) {
            throw oauthErrorFromResponse(res.status, await readJsonBody(res), what, defaultCode, res.headers);
        }
        return (await res.json()) as T;
    }
}
