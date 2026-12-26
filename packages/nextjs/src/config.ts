import { LumoAuthAddress, assertCredentialGiven, checkAuthorizationDetails, normalizeCustomDomain, pickEnv, signOutAllowedOrigins, type AuthorizationDetail, type ClientAuthentication, type DpopProofProvider, type JwsPrivateKey } from '@lumoauth/shared';
import { DEFAULT_DOMAIN } from './defaults';
import { checkAllowedLoginParams, checkSignInParams, type LoginLinkParam, type SignInParams } from './authorization-params';

export interface LumoAuthNextConfig {
    /**
     * Base URL of the LumoAuth region of the organization.
     * @default 'https://app.lumoauth.dev' (US). EU: 'https://eu.app.lumoauth.dev'.
     *
     * With a `customDomain`, the resolved config holds the custom domain here.
     */
    domain: string;
    /**
     * The organization's custom domain: a host name or an `https://` origin,
     * for example `auth.acme.com`. When set, every request and redirect
     * uses it, `domain` is not used, and `orgId` is not needed.
     */
    customDomain?: string;
    /** Organization slug. Not needed with `customDomain`. */
    orgId: string;
    /** OAuth client id. */
    clientId: string;
    /** Client secret, for confidential clients. Public + PKCE clients omit it. */
    clientSecret?: string;
    /** Secret used to seal the session cookie. At least 32 characters. */
    secret: string;
    /**
     * Absolute redirect URI registered with the OAuth client.
     *
     * Optional. By default each sign-in uses `{origin}/api/auth/callback`,
     * where `{origin}` is the public address of the request (the
     * `X-Forwarded-Host` / `Host` header), so the same build works on
     * localhost, on preview deployments and in production. Set it only to pin
     * the app to one address; its origin then also becomes the origin of
     * every redirect back to the app.
     */
    redirectUri?: string;
    /** Where to send a signed-out user. @default '/' */
    afterSignOutUrl?: string;
    /**
     * Where to send a person whose sign-in failed or who declined: a path of
     * this app that needs no sign-in. The reason is added as
     * `?sign_in_error=<code>`, one of the fixed codes of `SignInErrorCode`
     * (`access_denied` when the person declined). A session that the person
     * already had stays. @default the `afterSignOutUrl`, with the same parameter
     */
    signInErrorUrl?: string;
    /**
     * Other origins whose pages may sign the person out with a POST to
     * `{basePath}/logout`, for example `['https://portal.example.com']`.
     * @default [] (none)
     *
     * The logout route is protected against other sites: a GET signs out at
     * once only when the browser reports a same-origin request
     * (`Sec-Fetch-Site: same-origin`) or an address typed in (`none`). Any
     * other GET gets a small confirmation page whose button POSTs to the same
     * address. A POST signs out only when its `Origin` is the app's own
     * origin (or one listed here), or, without `Origin` (or with `Origin: null`), when
     * `Sec-Fetch-Site` is `same-origin`; anything else gets 403. The
     * provider's `signOut()` is a same-origin request, so it signs out at once.
     */
    signOutAllowedOrigins?: string[];
    /** Where to send a freshly signed-in user. @default '/' */
    afterSignInUrl?: string;
    /** OAuth scopes. @default 'openid profile email' */
    scope?: string;
    /**
     * Parameters for each sign-in: `organization`, `login_hint`,
     * `acr_values`, `prompt`, `max_age` and `ui_locales`. An object, or a
     * function of the login request (called on each `GET {basePath}/login`).
     * They win over the parameters of the login link. An object is checked
     * when the config is read; another name throws.
     */
    authorizationParams?: SignInParams | ((request: Request) => SignInParams | undefined | Promise<SignInParams | undefined>);
    /**
     * Parameters that a link to `{basePath}/login` may carry, for example
     * `['login_hint', 'organization']` for `/api/auth/login?login_hint=…`:
     * any of `organization`, `login_hint`, `acr_values` and `prompt`. A
     * parameter that `authorizationParams` sets is never replaced, and
     * `acr_values` counts only from a page of this app
     * (`Sec-Fetch-Site: same-origin`), so that a link from elsewhere cannot
     * ask for a weaker sign-in. @default [] (none)
     */
    allowedLoginParams?: LoginLinkParam[];
    /**
     * RFC 9396 authorization details for each sign-in: what the person
     * authorizes beyond the scope, for example `[{ type:
     * 'payment_initiation', actions: ['initiate'], identifier: 'order-4711'
     * }]`. A list, or a function of the login request (called on
     * each `GET {basePath}/login`; `undefined` asks for none). Each object
     * needs a `type` that the application may request; LumoAuth checks the
     * rest. Sent as the `authorization_details` parameter, in the pushed
     * request with `usePar`, or as an array claim of the request object. The
     * granted details are sealed into the session: `auth().authorizationDetails`.
     * They count toward the session cookie's size (about 4 KB with the tokens).
     */
    authorizationDetails?: AuthorizationDetail[] | ((request: Request) => AuthorizationDetail[] | undefined | Promise<AuthorizationDetail[] | undefined>);
    /** Session cookie lifetime in seconds. @default 30 days */
    sessionMaxAge?: number;
    /**
     * Serve `GET {basePath}/session`, which hands the current access token to
     * page scripts for `<LumoAuthNextProvider>` and its hooks. The refresh
     * token and the ID token never leave the server. Set `false` when the
     * browser does not call LumoAuth itself (only `auth()`, `currentUser()`,
     * `protectPage()` and the middleware): the route then answers 404 and no
     * token reaches JavaScript. @default true
     */
    sessionRoute?: boolean;
    /**
     * Push the authorization request to LumoAuth first (RFC 9126 pushed
     * authorization requests): `GET {basePath}/login` sends the parameters
     * to LumoAuth directly, with `clientSecret` when one is set, and
     * redirects the browser with only `client_id` and the `request_uri` of
     * the answer. Needed when the application has "Require PAR" or a FAPI
     * profile. A refused push throws, so Next.js answers 500 and logs the
     * error. @default false
     */
    usePar?: boolean;
    /**
     * How LumoAuth returns the authorization response. `'query'` sends `code`
     * and `state`. `'jwt'` or `'query.jwt'` asks for a signed response
     * (JARM): the callback then accepts only a `response` parameter that is
     * verified against the organization's keys (signature, issuer, audience
     * = `clientId`, expiry) before the code is used. Needed for a FAPI 2.0
     * Advanced application. `form_post.jwt` and `fragment.jwt` cannot reach
     * the callback route and are refused. @default 'query'
     */
    responseMode?: 'query' | 'jwt' | 'query.jwt';
    /**
     * How the application authenticates, instead of `clientSecret`, on the
     * pushed request, the code exchange, the refresh and the revocation. The
     * usual way is the environment: `LUMOAUTH_CLIENT_PRIVATE_KEY` (PKCS#8 PEM,
     * or a private JWK as JSON) and `LUMOAUTH_CLIENT_KEY_ID` give
     * `private_key_jwt`, with a new assertion signed for every request. Or
     * pass `clientAuth` (for example an attestation with a function for the
     * headers). Refused: next to a client secret, a fixed assertion string,
     * a fixed attestation pair.
     */
    clientAuth?: ClientAuthentication;
    /** The application's private key for `private_key_jwt` and request objects. Default: `LUMOAUTH_CLIENT_PRIVATE_KEY`. */
    clientPrivateKey?: JwsPrivateKey;
    /** `kid` of the registered public key. Default: `LUMOAUTH_CLIENT_KEY_ID`. */
    clientKeyId?: string;
    /**
     * Sign every sign-in into a request object (JAR, RFC 9101) with the
     * application's private key. With `usePar` only the signed object is
     * pushed. A FAPI 2.0 Advanced application needs it. @default false
     */
    requestObject?: boolean;
    /**
     * DPoP proof signer (RFC 9449). The usual way is the environment:
     * `LUMOAUTH_DPOP_PRIVATE_KEY` (PKCS#8 PEM, or a private JWK as JSON). The
     * pushed request, the code exchange and the refresh then carry a proof,
     * the session's tokens are DPoP-bound, and `auth().fetch()` and
     * `currentUser()` send a proof with every request. Signing uses Web
     * Crypto, so the middleware can refresh on the edge runtime. Use the same
     * key on every instance, for as long as the sessions.
     */
    dpop?: DpopProofProvider;
    /** The DPoP key. Default: `LUMOAUTH_DPOP_PRIVATE_KEY`. */
    dpopPrivateKey?: JwsPrivateKey;
}

/** Response modes that deliver the response to the GET callback route. */
const RESPONSE_MODES = ['query', 'jwt', 'query.jwt'];

/** A key from the environment: PKCS#8 PEM, or a JWK as JSON. */
function keyFromEnv(value: string | undefined, name: string): JwsPrivateKey | undefined {
    const raw = value?.trim();
    if (!raw) return undefined;
    if (raw.startsWith('{')) {
        let jwk: JsonWebKey;
        try {
            jwk = JSON.parse(raw) as JsonWebKey;
        } catch {
            throw new Error(`@lumoauth/nextjs: ${name} is not valid JSON. Give a private JWK, or PKCS#8 PEM (-----BEGIN PRIVATE KEY-----).`);
        }
        if (typeof jwk.d !== 'string') throw new Error(`@lumoauth/nextjs: ${name} must be a PRIVATE key (the JWK has no "d").`);
        return jwk;
    }
    // Hosting dashboards often store a PEM with literal "\n".
    const pem = raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
    if (!/^-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----$/.test(pem)) {
        throw new Error(
            `@lumoauth/nextjs: ${name} must be PKCS#8 PEM (-----BEGIN PRIVATE KEY-----) or a private JWK as JSON. ` +
                'Convert another PEM form with: openssl pkcs8 -topk8 -nocrypt -in key.pem',
        );
    }
    return pem;
}

/**
 * The application's client authentication, request-object signing and DPoP
 * key, from the overrides and the environment, with the refusals:
 * a client secret next to a key or another `clientAuth`; a fixed assertion
 * string or attestation pair (each works for one request); `requestObject`
 * without a private key.
 */
function applyKeyConfig(cfg: LumoAuthNextConfig, overrides: Partial<LumoAuthNextConfig>, env: NodeJS.ProcessEnv): void {
    cfg.clientPrivateKey = overrides.clientPrivateKey ?? keyFromEnv(env.LUMOAUTH_CLIENT_PRIVATE_KEY, 'LUMOAUTH_CLIENT_PRIVATE_KEY');
    cfg.clientKeyId = overrides.clientKeyId || env.LUMOAUTH_CLIENT_KEY_ID || undefined;
    cfg.dpop = overrides.dpop;
    cfg.dpopPrivateKey = overrides.dpopPrivateKey ?? keyFromEnv(env.LUMOAUTH_DPOP_PRIVATE_KEY, 'LUMOAUTH_DPOP_PRIVATE_KEY');
    if (cfg.dpop !== undefined && typeof (cfg.dpop as { createProof?: unknown }).createProof !== 'function') {
        throw new Error('@lumoauth/nextjs: dpop must be a DPoP proof signer with createProof().');
    }

    const auth = overrides.clientAuth;
    if (auth) {
        if (auth.method === 'private_key_jwt' && 'clientAssertion' in auth && typeof auth.clientAssertion === 'string') {
            throw new Error('@lumoauth/nextjs: clientAuth: a fixed client assertion works for one request only. Give the private key (LUMOAUTH_CLIENT_PRIVATE_KEY) or a function.');
        }
        if (auth.method === 'attest_jwt_client_auth' && typeof auth.attestationHeaders !== 'function') {
            throw new Error('@lumoauth/nextjs: clientAuth: an attestation proof works for one request only. Pass attestationHeaders as a function.');
        }
        cfg.clientAuth = auth;
    } else if (cfg.clientPrivateKey !== undefined) {
        cfg.clientAuth = { method: 'private_key_jwt', privateKey: cfg.clientPrivateKey, kid: cfg.clientKeyId };
    }
    if (cfg.clientAuth && cfg.clientSecret) {
        throw new Error(
            '@lumoauth/nextjs: a client secret and a private key (or another clientAuth) are both set. The application authenticates with one credential: ' +
                'remove LUMOAUTH_CLIENT_SECRET, or the key.',
        );
    }
    if (cfg.requestObject && cfg.clientPrivateKey === undefined && !(cfg.clientAuth?.method === 'private_key_jwt' && 'privateKey' in cfg.clientAuth)) {
        throw new Error('@lumoauth/nextjs: requestObject needs the application\'s private key (LUMOAUTH_CLIENT_PRIVATE_KEY).');
    }
}

/** Environment variable behind each required value, for the error message. */
const REQUIRED: Array<[keyof LumoAuthNextConfig, string]> = [
    ['orgId', 'NEXT_PUBLIC_LUMOAUTH_ORG_ID'],
    ['clientId', 'NEXT_PUBLIC_LUMOAUTH_CLIENT_ID'],
    ['secret', 'LUMOAUTH_SECRET'],
];

/**
 * Resolve config from the environment.
 *
 * The public values are read from `NEXT_PUBLIC_*` so the same names work in
 * both the client provider and the server. `LUMOAUTH_SECRET` and
 * `LUMOAUTH_CLIENT_SECRET` are deliberately NOT public — a `NEXT_PUBLIC_`
 * prefix would inline them into the browser bundle.
 *
 * An empty variable counts as unset: hosting dashboards and app builders
 * often create a variable with an empty value.
 */
export function resolveConfig(overrides: Partial<LumoAuthNextConfig> = {}): LumoAuthNextConfig {
    const env = process.env;
    // A malformed value throws here, with the option's name.
    const customDomain = normalizeCustomDomain(overrides.customDomain || env.NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN);
    // A secret that the app passed and that is empty never gives way to the environment's.
    assertCredentialGiven(overrides.clientSecret, '@lumoauth/nextjs: clientSecret');
    const cfg: LumoAuthNextConfig = {
        // A custom domain wins over the region's base URL.
        domain:
            customDomain ??
            (overrides.domain || pickEnv('NEXT_PUBLIC_LUMOAUTH_URL', env.NEXT_PUBLIC_LUMOAUTH_URL, ['NEXT_PUBLIC_LUMOAUTH_DOMAIN', env.NEXT_PUBLIC_LUMOAUTH_DOMAIN]) || DEFAULT_DOMAIN).replace(/\/+$/, ''),
        customDomain,
        orgId: overrides.orgId || env.NEXT_PUBLIC_LUMOAUTH_ORG_ID || '',
        clientId: overrides.clientId || env.NEXT_PUBLIC_LUMOAUTH_CLIENT_ID || '',
        clientSecret: overrides.clientSecret || pickEnv('LUMOAUTH_CLIENT_SECRET', env.LUMOAUTH_CLIENT_SECRET, ['LUMO_CLIENT_SECRET', env.LUMO_CLIENT_SECRET]),
        secret: overrides.secret || env.LUMOAUTH_SECRET || '',
        // Literal accesses, so that Next.js can put the public value in a
        // bundle. NEXT_PUBLIC_REDIRECT_URI is the earlier name.
        redirectUri:
            overrides.redirectUri ||
            pickEnv('NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI', process.env.NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI, [
                'NEXT_PUBLIC_REDIRECT_URI',
                process.env.NEXT_PUBLIC_REDIRECT_URI,
            ]),
        afterSignOutUrl: overrides.afterSignOutUrl ?? '/',
        signOutAllowedOrigins: signOutAllowedOrigins(overrides.signOutAllowedOrigins, '@lumoauth/nextjs: signOutAllowedOrigins'),
        signInErrorUrl: overrides.signInErrorUrl,
        afterSignInUrl: overrides.afterSignInUrl ?? '/',
        // As below: an object is checked here, a function's result on each sign-in.
        authorizationParams:
            typeof overrides.authorizationParams === 'function'
                ? overrides.authorizationParams
                : checkSignInParams(overrides.authorizationParams),
        allowedLoginParams: checkAllowedLoginParams(overrides.allowedLoginParams),
        scope: overrides.scope ?? 'openid profile email',
        // A list is checked here; a function's result on each sign-in.
        authorizationDetails:
            typeof overrides.authorizationDetails === 'function'
                ? overrides.authorizationDetails
                : checkAuthorizationDetails(overrides.authorizationDetails, '@lumoauth/nextjs: authorizationDetails'),
        sessionMaxAge: overrides.sessionMaxAge ?? 60 * 60 * 24 * 30,
        usePar: overrides.usePar === true,
        responseMode: overrides.responseMode ?? 'query',
        requestObject: overrides.requestObject === true,
    };
    applyKeyConfig(cfg, overrides, env);
    const dpopOn = cfg.dpop !== undefined || cfg.dpopPrivateKey !== undefined;
    if (overrides.sessionRoute === true && dpopOn) {
        throw new Error(
            '@lumoauth/nextjs: sessionRoute cannot be on with DPoP: a DPoP-bound token is of no use to page scripts, which do not hold the key. ' +
                'Call LumoAuth or your API from server code with auth().fetch().',
        );
    }
    // With DPoP the session route is off unless asked for (it is refused above).
    cfg.sessionRoute = overrides.sessionRoute ?? !dpopOn;
    if (!RESPONSE_MODES.includes(cfg.responseMode!)) {
        throw new Error(
            `@lumoauth/nextjs: responseMode must be one of ${RESPONSE_MODES.join(', ')}. form_post and fragment modes cannot reach the callback route.`,
        );
    }

    // On a custom domain no address carries the organization slug.
    const missing = REQUIRED.filter(([key]) => !cfg[key] && !(key === 'orgId' && customDomain));
    if (missing.length) {
        throw new Error(
            `@lumoauth/nextjs is missing required config: ${missing.map(([, name]) => name).join(', ')}. ` +
                'Set NEXT_PUBLIC_LUMOAUTH_ORG_ID, NEXT_PUBLIC_LUMOAUTH_CLIENT_ID and LUMOAUTH_SECRET ' +
                '(NEXT_PUBLIC_LUMOAUTH_URL only for the EU region: https://eu.app.lumoauth.dev), ' +
                'or pass them to createRouteHandler({ ... }).',
        );
    }
    if (cfg.signInErrorUrl !== undefined && !/^\/(?![\/\\])/.test(cfg.signInErrorUrl)) {
        throw new Error('@lumoauth/nextjs: signInErrorUrl must be a path of this app, such as /sign-in-error.');
    }
    if (cfg.redirectUri && !isAbsoluteHttpUrl(cfg.redirectUri)) {
        throw new Error(
            `@lumoauth/nextjs: NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI must be an absolute URL such as ` +
                `https://app.example.com/api/auth/callback. Leave it unset to use the address of each request.`,
        );
    }
    return withSafeDebugForm(cfg);
}

/** The members of a resolved config that a log may show. Every other member is a secret, a key or a function. */
const PUBLIC_MEMBERS: ReadonlyArray<keyof LumoAuthNextConfig> = [
    'domain',
    'customDomain',
    'orgId',
    'clientId',
    'redirectUri',
    'afterSignOutUrl',
    'afterSignInUrl',
    'signInErrorUrl',
    'signOutAllowedOrigins',
    'scope',
    'allowedLoginParams',
    'sessionMaxAge',
    'sessionRoute',
    'usePar',
    'responseMode',
    'clientKeyId',
];

/**
 * Give the config its debug form: `JSON.stringify(config)` and
 * `console.log(config)` show the public members and the names of the others,
 * and never the session secret, the client secret or a private key. The
 * members themselves stay as they are, also for `{ ...config }`.
 */
function withSafeDebugForm(cfg: LumoAuthNextConfig): LumoAuthNextConfig {
    const summary = (): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(cfg)) {
            if (value === undefined) continue;
            out[key] = (PUBLIC_MEMBERS as readonly string[]).includes(key) ? value : '[redacted]';
        }
        return out;
    };
    Object.defineProperty(cfg, 'toJSON', { value: summary, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(cfg, Symbol.for('nodejs.util.inspect.custom'), {
        value: () => `LumoAuthNextConfig ${JSON.stringify(summary())}`,
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return cfg;
}

/**
 * Where the organization of a resolved config is served. Every address that
 * this package builds itself comes from here.
 */
export function addressOf(cfg: LumoAuthNextConfig): LumoAuthAddress {
    return new LumoAuthAddress({ baseUrl: cfg.domain, orgId: cfg.orgId, customDomain: cfg.customDomain });
}

function isAbsoluteHttpUrl(value: string): boolean {
    try {
        const { protocol } = new URL(value);
        return protocol === 'https:' || protocol === 'http:';
    } catch {
        return false;
    }
}
