/**
 * Express middleware for LumoAuth.
 *
 * Wires three routes onto the host app — `/auth/login`, `/auth/callback`,
 * `/auth/logout` (the prefix is configurable) — and exposes:
 *
 *   - `lumoAuthMiddleware(opts)`   — must be `app.use()`'d for the routes
 *                                    to register; also populates `req.user`
 *                                    on every request from the session.
 *   - `requireAuth([opts])`        — gate handler that 401s when there's
 *                                    no `req.user`, with optional scope /
 *                                    permission checks.
 *   - `poppySession(opts)`         — gate handler for routes that personal
 *                                    agents call (Personal Agent Protocol);
 *                                    sets `req.poppy`. It needs no session
 *                                    middleware. See ./poppy.ts.
 *
 * Sessions are stored via Express's session middleware (the host app is
 * expected to mount `express-session` before this middleware). The PKCE
 * verifier and `state` for an in-flight authorization round-trip live on
 * the session under `__lumoAuth.flow` so they survive the redirect to the
 * IDP and back without exposing them to the URL or local storage.
 */
import {
    AuthModule,
    LumoAuthAddress,
    type TokenRequestInit,
    type TokenResponse,
    type UserInfo,
    LumoAuthConfigError,
    LumoAuthValidationError,
    authorizedFetch,
    checkAuthorizationDetails,
    checkClientAuthentication,
    signOutAllowedOrigins,
    tokenDestination,
    signOutConfirmationPage,
    signOutDecision,
    logLumoAuthFailure,
    lumoAuthFailureAnswer,
    refusedByInvalidGrant,
    tokenRequestFailureAnswer,
    type AuthorizationDetail,
    type ClientAuthentication,
    type DpopProofProvider,
    type JwsAlgorithm,
    type LumoAuthCredentialOwner,
    type LumoAuthFailureAnswer,
    type LumoAuthFailureLogger,
    assertCredential,
    assertCredentialGiven,
} from '@lumoauth/shared';
import { BackendAuthModule, type ServerSigningKey } from '@lumoauth/backend';
import { EndedSignIns, replaceEndedSession, signInStillStored, storeSession } from './session-end';
import { pathOf, recordLumoAuthFailure, recordedLumoAuthFailure, sendLumoAuthFailure } from './failure';

// What the caller gets when LumoAuth gave no decision: the error handler
// for the application, and the table behind it.
export { lumoAuthErrorHandler, type LumoAuthErrorHandlerOptions } from './failure';
export {
    lumoAuthFailureAnswer,
    type LumoAuthFailureAnswer,
    type LumoAuthFailureOptions,
    type LumoAuthFailureLogger,
    type LumoAuthCredentialOwner,
} from '@lumoauth/shared';

// Bearer authentication for an API: access tokens verified in this process.
export { requireAccessToken, type RequireAccessTokenOptions } from './access-token';
export {
    AccessTokenError,
    type AccessTokenAuthOptions,
    type AccessTokenPrincipal,
    type AccessTokenClaims,
} from '@lumoauth/agent';

// Re-exported so an Express app needs only this one install: the server
// client for imperative checks inside handlers, and the shared error
// taxonomy for instanceof checks in error middleware.
export {
    LumoAuthBackend,
    type LumoAuthBackendConfig,
    LumoAuthError,
    LumoAuthApiError,
    LumoAuthAuthenticationError,
    LumoAuthAuthError,
    LumoAuthPermissionDeniedError,
    LumoAuthNotFoundError,
    LumoAuthRateLimitError,
    LumoAuthValidationError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthApprovalNotDeliveredError,
    LumoAuthBudgetExceededError,
    LumoAuthLimitExceededError,
    LumoAuthTooManyPendingApprovalsError,
    // FAPI 2: the DPoP signer for the `dpop` option (Web Crypto) and the
    // client authentication type of `clientAuth`.
    WebCryptoDpopSigner,
    type ClientAuthentication,
    // RFC 9396: the type of `authorizationDetails`.
    type AuthorizationDetail,
    // Personal Agent Protocol: the namespace behind `lumo.poppy`, for apps
    // that verify a request themselves.
    PoppyModule,
    buildPoppyVerifyBody,
    buildPoppyRelay,
    type PoppyModuleConfig,
    type PoppyVerification,
    type PoppyVerified,
    type PoppyRefused,
    type PoppySession,
    type PoppyAccount,
    type PoppySessionStatus,
    type PoppyEndSessionResult,
    type PoppyVerifyOptions,
} from '@lumoauth/backend';
import type { PoppyVerified } from '@lumoauth/shared';

export {
    poppySession,
    relayPoppyRefusal,
    type PoppySessionOptions,
    type PoppyVerifier,
} from './poppy';

// Express types are loose to avoid a direct dependency on @types/express —
// callers bring their own types. We only need the subset we use.
type Req = {
  url: string;
  path?: string;
  method?: string;
  query: Record<string, string | string[] | undefined>;
  session?: Record<string, unknown> & {
    __lumoAuth?: LumoAuthSessionState;
  };
  user?: SessionUser | undefined;
  lumoAuth?: LumoAuthRequestContext;
  // express-style helpers we touch
  [key: string]: unknown;
};

type Res = {
  redirect(url: string): unknown;
  status(code: number): Res;
  json(payload: unknown): unknown;
  send(payload: unknown): unknown;
  setHeader(name: string, value: string): unknown;
};

type Next = (err?: unknown) => void;

/**
 * Structural match for express's `RequestHandler`. The exported middleware
 * factories are annotated with this so `app.use(lumoAuthMiddleware(...))` and
 * `app.get(path, requireAuth(), handler)` typecheck for TypeScript consumers
 * without this package taking a hard dependency on `@types/express`. Express's
 * own `Request`/`Response` are assignable to `any`, so the handler is accepted
 * by `app.use()`/`app.get()`/`app.METHOD()` overloads.
 */
export type LumoAuthRequestHandler = (
  req: any, // eslint-disable-line @typescript-eslint/no-explicit-any
  res: any, // eslint-disable-line @typescript-eslint/no-explicit-any
  next: (err?: unknown) => void,
) => void | Promise<void>;

declare global {
  // Augment express's Request so `req.user` is typed for consumers using
  // lumoAuthMiddleware(), and `req.poppy` for consumers using poppySession().
  // Merges with @types/express when present; harmless (creates the
  // namespace) otherwise.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
      /**
       * The signed-in session's token for resource calls, set by
       * lumoAuthMiddleware(): `req.lumoAuth.fetch(url, init)` sends the
       * access token (with a DPoP proof when the token is DPoP-bound).
       */
      lumoAuth?: LumoAuthRequestContext;
      /**
       * Who a request from a personal agent is from. Set by `poppySession()`
       * on a verified request: `req.poppy.clientId`, `req.poppy.userId`,
       * `req.poppy.session.id`, `req.poppy.account`.
       */
      poppy?: PoppyVerified;
    }
  }
}

/** `req.lumoAuth` of a signed-in request. */
export interface LumoAuthRequestContext {
  /** `DPoP` for a DPoP-bound session token, otherwise `Bearer`. */
  tokenType: string;
  /**
   * `fetch` with the session's access token: `Authorization: Bearer`, or for
   * a DPoP-bound token `Authorization: DPoP` and a new proof (with `ath`) for
   * every request, retried once on `use_dpop_nonce`. The token goes to
   * LumoAuth only, unless `init.allowedOrigins` lists the origin of your API;
   * another origin rejects with `LumoAuthValidationError`.
   */
  fetch(input: string | URL, init?: TokenRequestInit): Promise<Response>;
  /**
   * RFC 9396: the authorization details that LumoAuth granted with the
   * session's tokens (see the `authorizationDetails` option), as it sent
   * them. `undefined` when the sign-in asked for none.
   */
  authorizationDetails?: AuthorizationDetail[];
}

/** The request-object signing of `requestObject`. */
export interface RequestObjectSigning {
  /** The application's private key: PEM, a Node `KeyObject`, a private JWK or a Web Crypto key. */
  key: ServerSigningKey;
  /** `kid` of the registered public key. */
  kid?: string;
  /** Default: the key's natural algorithm (ES256/ES384/ES512 by curve, PS256 for RSA). */
  alg?: JwsAlgorithm;
  /** Seconds until `exp`, 1–600. Default 300. */
  lifetime?: number;
}

export interface LumoAuthMiddlewareOptions {
  /** e.g. "https://app.lumoauth.dev". Required unless `customDomain` is set. */
  baseUrl?: string;
  /**
   * The organization slug that owns the OAuth client. Required on the
   * LumoAuth host. Not needed with `customDomain`.
   */
  organization?: string;
  /**
   * The organization's custom domain: a host name or an `https://` origin,
   * for example `auth.acme.com`. When set, sign-in, the token exchange and
   * sign-out use it, `baseUrl` is not used, and no address carries the
   * `/orgs/{organization}` segment.
   */
  customDomain?: string;
  /** OAuth client id registered for this app. */
  clientId: string;
  /**
   * Confidential clients require a secret on the token exchange. Public
   * (browser-facing) clients should omit this and rely on PKCE. Not with
   * `clientAuth`.
   */
  clientSecret?: string;
  /**
   * How the application authenticates, instead of `clientSecret`, on the
   * pushed request, the code exchange, the refresh and the revocation:
   * `{ method: 'private_key_jwt', privateKey, kid }` (the middleware signs a
   * new assertion for every request), `{ method: 'private_key_jwt',
   * clientAssertion: () => … }` (a new assertion per call), or
   * attestation-based authentication with a function for the headers
   * (`lumo.auth.clientAttestationAuth(…)`). A FAPI 2 application needs a key.
   * Refused when the middleware is created: next to `clientSecret`, a fixed
   * assertion string or a fixed attestation pair (each works for one
   * request only).
   */
  clientAuth?: ClientAuthentication;
  /**
   * Sign every sign-in into a request object (JAR, RFC 9101). `true` signs
   * with the `privateKey` of `clientAuth`; or pass `{ key, kid, alg }`. With
   * `usePar` only the signed object is pushed; without it the authorization
   * URL carries `client_id` and `request`. A FAPI 2.0 Advanced application
   * needs it.
   */
  requestObject?: boolean | RequestObjectSigning;
  /**
   * DPoP proof signer (RFC 9449), for example
   * `await WebCryptoDpopSigner.create(process.env.LUMOAUTH_DPOP_PRIVATE_KEY)` (from
   * this package) or `DpopProofSigner` of `@lumoauth/agent`. The pushed
   * request, the code exchange and the refresh carry a proof (a
   * `use_dpop_nonce` answer is retried with a new assertion), the session's
   * tokens come back DPoP-bound, and UserInfo and `req.lumoAuth.fetch()`
   * send a proof with every request. Keep the key for as long as the
   * sessions: load it from your secret store, the same on every instance.
   */
  dpop?: DpopProofProvider;
  /**
   * Path under which the three auth routes mount. Default: `/auth`.
   * Resulting routes: `/auth/login`, `/auth/callback`, `/auth/logout`.
   */
  prefix?: string;
  /**
   * Where to redirect the user after sign-in. Default: `/`.
   */
  postLoginRedirect?: string;
  /**
   * Where to redirect the user after sign-out. Default: `/`.
   *
   * A path such as `/` is resolved against the request's origin, the same
   * origin that the callback address uses (Express's `trust proxy` setting
   * decides whether `X-Forwarded-Proto` and `X-Forwarded-Host` count). The
   * resulting absolute URL must be registered as a post-logout redirect URI
   * on the OAuth client: sign-out ends the LumoAuth session too (see
   * `endSessionOnLogout`), and LumoAuth sends the user back only to a
   * registered address.
   */
  postLogoutRedirect?: string;
  /**
   * Refresh the session's access token when it expires in less than 60
   * seconds and a refresh token is stored. When LumoAuth refuses the
   * refresh token, the session ends and the request is treated as signed
   * out. When LumoAuth does not answer, the session stays: the request
   * goes on while the access token is valid, and after that `requireAuth`
   * answers 503 until LumoAuth answers again. When LumoAuth refuses the
   * application's own credential (a wrong client secret), the session stays
   * too, and `requireAuth` answers 502. Default: `true`.
   */
  autoRefresh?: boolean;
  /**
   * Where the reason of a LumoAuth failure is written, one line each and
   * without a credential (sign-in callback, session renewal). Default:
   * `console.warn`.
   */
  logger?: LumoAuthFailureLogger;
  /**
   * On sign-out, redirect through the OIDC end-session endpoint, so the
   * LumoAuth session ends too. This step needs an absolute
   * `postLogoutRedirect`. Set `false` to sign the person out of this app
   * only: the next sign-in then needs no password. Sign-out revokes the
   * session's tokens (RFC 7009) with both values. Default: `true`.
   */
  endSessionOnLogout?: boolean;
  /**
   * Other origins whose pages may sign the person out with a POST to
   * `/auth/logout`, for example `['https://portal.example.com']`. Default:
   * none.
   *
   * Sign-out is protected against other sites: a GET signs out at once only
   * when the browser reports a same-origin request (`Sec-Fetch-Site:
   * same-origin`) or an address typed in (`none`). Any other GET gets a
   * small confirmation page whose button POSTs to the same route. A POST
   * signs out only when its `Origin` is the app's own origin (or one listed
   * here), or, without `Origin` (or with `Origin: null`), when `Sec-Fetch-Site` is `same-origin`;
   * anything else gets 403. A link from a listed origin still shows the
   * page, because a browser sends no `Origin` with a link.
   */
  logoutAllowedOrigins?: string[];
  /**
   * OAuth scopes to request. Default: `'openid profile email'`.
   */
  scope?: string;
  /**
   * More parameters for the authorization request, for example
   * `{ organization: 'acme-eu' }`, `login_hint` or `prompt`. Either an
   * object or a function of the request (called on each `/auth/login`). A
   * value of `undefined` is left out.
   *
   * The parameters that the middleware sets itself are refused with
   * `LumoAuthConfigError`: `response_type`, `client_id`, `redirect_uri`,
   * `scope` (use the `scope` option), `state`, `code_challenge`,
   * `code_challenge_method`, and `response_mode` (the callback reads the
   * query string). An object is checked when the middleware is created; the
   * result of a function on each sign-in, where the error goes to the app's
   * error handler.
   */
  authorizationParams?: AuthorizationParams | ((req: any) => AuthorizationParams); // eslint-disable-line @typescript-eslint/no-explicit-any
  /**
   * RFC 9396 authorization details for each sign-in: what the person
   * authorizes beyond the scope, for example `[{ type: 'payment_initiation',
   * actions: ['initiate'], identifier: 'order-4711' }]`. A list, or a
   * function of the request (called on each `/auth/login`; `undefined` asks
   * for none). Each object needs a `type` that the application may request;
   * LumoAuth checks the rest. Sent as the `authorization_details` parameter,
   * in the pushed request with `usePar`, or as an array claim of the request
   * object. The granted details are kept with the session's tokens:
   * `req.lumoAuth.authorizationDetails`. A list is checked when the
   * middleware is created; the result of a function on each sign-in, where
   * the error goes to the app's error handler.
   */
  authorizationDetails?: AuthorizationDetail[] | ((req: any) => AuthorizationDetail[] | undefined); // eslint-disable-line @typescript-eslint/no-explicit-any
  /**
   * Push the authorization request to LumoAuth first (RFC 9126 pushed
   * authorization requests). `/auth/login` then sends the parameters to
   * LumoAuth directly, with `clientSecret` when one is set, and redirects
   * the browser with only `client_id` and the `request_uri` of the answer.
   * Needed when the application has "Require PAR" or a FAPI profile. A
   * refused push goes to the app's error handler. Default: `false`.
   */
  usePar?: boolean;
  /**
   * How LumoAuth returns the authorization response. `'query'` (the
   * default) sends `code` and `state` in the query string. `'jwt'` or
   * `'query.jwt'` asks for a signed response (JARM): the callback then gets
   * one `response` parameter, which the middleware verifies against the
   * organization's keys (signature, issuer, audience = `clientId`, expiry)
   * before it uses the code; a plain `code` is then refused. Needed for a
   * FAPI 2.0 Advanced application. `form_post.jwt` and `fragment.jwt` are
   * refused: they cannot reach the callback route (a cross-site POST carries
   * no `SameSite=Lax` session cookie, and a fragment never reaches the
   * server).
   */
  responseMode?: 'query' | 'jwt' | 'query.jwt';
  /**
   * Optional fetch override (for tests, instrumentation, custom proxies).
   */
  fetch?: typeof globalThis.fetch;
}

/** Extra parameters of the authorization request; `undefined` values are left out. */
export type AuthorizationParams = Record<string, string | undefined>;

/**
 * Authorization request parameters that the middleware sets itself. A caller
 * value would replace the PKCE challenge, the CSRF `state` or the callback
 * address, so `authorizationParams` may not name them.
 */
/** Response modes that deliver the response to the GET callback route. */
const RESPONSE_MODES = ['query', 'jwt', 'query.jwt'] as const;

const RESERVED_AUTHORIZATION_PARAMS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
  'response_mode',
] as const;

function checkAuthorizationParams(params: AuthorizationParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(params ?? {})) {
    if (value === undefined) continue;
    if ((RESERVED_AUTHORIZATION_PARAMS as readonly string[]).includes(name)) {
      throw new LumoAuthConfigError(
        `authorizationParams may not set "${name}": the middleware sets it` +
          (name === 'scope' ? '. Use the scope option.' : name === 'response_mode' ? '. Use the responseMode option.' : '.'),
      );
    }
    if (typeof value !== 'string') {
      throw new LumoAuthConfigError(`authorizationParams.${name} must be a string.`);
    }
    out[name] = value;
  }
  return out;
}

export interface SessionUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  [key: string]: unknown;
}

interface LumoAuthSessionState {
  flow?: {
    codeVerifier: string;
    state: string;
    redirectUri: string;
    returnTo: string;
    /** `jwt` or `query.jwt` when the request asked for a signed response. */
    responseMode?: string;
  };
  tokens?: {
    access_token: string;
    refresh_token?: string;
    id_token?: string;
    token_type: string;
    expires_at: number; // epoch seconds
    scope?: string;
    /** RFC 9396: the granted authorization details, when the sign-in asked for some. */
    authorization_details?: AuthorizationDetail[];
  };
  user?: SessionUser;
}

export interface RequireAuthOptions {
  /** Optional list of scopes that must all be present in the session token. */
  scopes?: string[];
  /**
   * Hook for programmatic checks (e.g. role / permission lookup against the
   * AuthorizationModule). Return the boolean `true` to let the request
   * through. Every other value denies it, and an error goes to the app's
   * error handler.
   */
  authorize?: (user: SessionUser, req: Req) => boolean | Promise<boolean>;
  /**
   * Status code to return when unauthorized. Default 401 for missing user,
   * 403 for an `authorize` hook that returns false.
   */
  unauthorizedStatus?: number;
  /**
   * Whose credential the `authorize` hook sends to LumoAuth. It decides the
   * answer when the hook throws a LumoAuth error with status 401 or 403.
   * `'application'` (default): an API key or a client secret; the caller
   * gets 502, because the application is at fault. `'caller'`: the signed-in
   * person's own access token; 401 stays 401 and 403 stays 403. An outage
   * is 503 in both cases.
   */
  credential?: LumoAuthCredentialOwner;
  /** Where the reason of a LumoAuth failure is written, one line each. Default: `console.warn`. */
  logger?: LumoAuthFailureLogger;
}

/**
 * Mount the LumoAuth Express middleware. Call this once on the app —
 * subsequent requests will:
 *
 *   1. Hit the three auth routes (login/callback/logout) under the prefix.
 *   2. Populate `req.user` from the session for every other request.
 */
export function lumoAuthMiddleware(opts: LumoAuthMiddlewareOptions): LumoAuthRequestHandler {
  const prefix = (opts.prefix ?? '/auth').replace(/\/+$/, '');
  const postLoginRedirect = opts.postLoginRedirect ?? '/';
  const postLogoutRedirect = opts.postLogoutRedirect ?? '/';
  const scope = opts.scope ?? 'openid profile email';
  const autoRefresh = opts.autoRefresh ?? true;
  const endSessionOnLogout = opts.endSessionOnLogout ?? true;
  const logoutAllowedOrigins = signOutAllowedOrigins(opts.logoutAllowedOrigins, 'logoutAllowedOrigins');
  // A list is checked now; a function's result on each sign-in.
  const authorizationDetails: (req: Req) => AuthorizationDetail[] | undefined =
    typeof opts.authorizationDetails === 'function'
      ? (req) => checkAuthorizationDetails((opts.authorizationDetails as (r: Req) => unknown)(req), 'authorizationDetails')
      : ((fixed) => () => fixed)(checkAuthorizationDetails(opts.authorizationDetails, 'lumoAuthMiddleware: authorizationDetails'));
  // An object is checked now, so a wrong option fails at start-up.
  const authorizationParams: (req: Req) => Record<string, string> =
    typeof opts.authorizationParams === 'function'
      ? (req) => checkAuthorizationParams((opts.authorizationParams as (r: Req) => AuthorizationParams)(req))
      : ((fixed) => () => fixed)(checkAuthorizationParams(opts.authorizationParams ?? {}));

  // One refresh per refresh token at a time. Parallel requests on the same
  // session share it, so a rotating refresh token is redeemed only once.
  const inflight = new Map<string, Promise<TokenResponse>>();
  const ended = new EndedSignIns();
  const refresh = (refreshToken: string): Promise<TokenResponse> => {
    let pending = inflight.get(refreshToken);
    if (!pending) {
      pending = auth
        .refreshToken(refreshToken, credential)
        .finally(() => inflight.delete(refreshToken));
      inflight.set(refreshToken, pending);
    }
    return pending;
  };

  assertCredentialGiven(opts.clientSecret, 'clientSecret');
  assertCredential(opts.clientSecret, 'clientSecret');
  // Throws LumoAuthConfigError now for a malformed `customDomain`, and when
  // neither it nor `baseUrl` is set. The backend's auth module, so that a
  // pushed request (`usePar`) authenticates with the client secret.
  const auth = new BackendAuthModule({
    baseUrl: opts.baseUrl,
    customDomain: opts.customDomain,
    orgId: opts.organization,
    clientId: opts.clientId,
    clientSecret: opts.clientSecret,
    fetch: opts.fetch,
    dpop: opts.dpop,
  });
  const lumoAuthUrl = new LumoAuthAddress({ baseUrl: opts.baseUrl, customDomain: opts.customDomain }).baseUrl;
  const usePar = opts.usePar === true;
  const { clientAuth, requestObjectSigning } = checkClientOptions(opts);
  // The application's credential for the code exchange, the refresh and the revocation.
  const credential: { clientAuth: ClientAuthentication } | { clientSecret?: string } = clientAuth
    ? { clientAuth }
    : { clientSecret: opts.clientSecret };
  const responseMode = opts.responseMode ?? 'query';
  if (!(RESPONSE_MODES as readonly string[]).includes(responseMode)) {
    throw new LumoAuthConfigError(
      `responseMode must be one of ${RESPONSE_MODES.join(', ')}. form_post and fragment modes cannot reach the callback route.`,
    );
  }

  // The host app is expected to mount this middleware once on app.use(),
  // so it runs on EVERY request. We hand-route the three auth paths and
  // pass everything else through after attaching `req.user`.
  return async function lumoAuth(req: Req, res: Res, next: Next): Promise<void> {
    if (!req.session) {
      // Hard fail with a clear message — silently letting requests through
      // when the host forgot to mount express-session would mask bugs at
      // the moment users try to sign in.
      res.status(500).json({
        error: 'session_middleware_missing',
        error_description:
          'lumoAuthMiddleware requires express-session (or compatible) to be mounted before it.',
      });
      return;
    }

    let sessionState: LumoAuthSessionState = (req.session.__lumoAuth ?? {}) as LumoAuthSessionState;
    if (ended.has(req, sessionState.tokens)) sessionState = dropEndedSignIn(req, sessionState);
    const path = req.path ?? req.url.split('?')[0];
    const isAuthRoute =
      path === `${prefix}/login` || path === `${prefix}/callback` || path === `${prefix}/logout`;

    // Refresh a token that is about to expire before anything reads it.
    // `true` when LumoAuth gave no new token and did not refuse the refresh
    // token, and the access token has expired: the session stays, and this
    // one request has no user. `requireAuth` then answers 503 or 502, not 401.
    let renewalOutage = false;
    if (autoRefresh && !isAuthRoute) {
      const outcome = await refreshIfNeeded(req, sessionState, refresh, ended, opts.logger);
      renewalOutage = outcome === 'outage';
      if (typeof outcome === 'object') {
        // The person signed out while the renewal ran. Nobody uses the new
        // tokens, so they are revoked, and this request has no user.
        sessionState = dropEndedSignIn(req, sessionState);
        await revoke(auth, outcome.unused, credential);
      }
    }

    // Restore `req.user` from session so downstream handlers always see it.
    if (sessionState.user && !renewalOutage) {
      req.user = sessionState.user;
    }
    const tokens = renewalOutage ? undefined : sessionState.tokens;
    if (tokens?.access_token) {
      req.lumoAuth = {
        tokenType: tokens.token_type ?? 'Bearer',
        fetch: async (input, { allowedOrigins, ...init } = {}) =>
          authorizedFetch({ accessToken: tokens.access_token, tokenType: tokens.token_type, dpop: opts.dpop, fetch: opts.fetch })(
            tokenDestination(input, lumoAuthUrl, allowedOrigins),
            init,
          ),
        ...(tokens.authorization_details ? { authorizationDetails: tokens.authorization_details } : {}),
      };
    }

    if (req.method === 'GET' && path === `${prefix}/login`) {
      let extraParams: Record<string, string>;
      let details: AuthorizationDetail[] | undefined;
      try {
        extraParams = authorizationParams(req);
        details = authorizationDetails(req);
      } catch (err) {
        next(err);
        return;
      }
      try {
        await handleLogin(req, res, auth, prefix, scope, sessionState, postLoginRedirect, extraParams, usePar, responseMode, clientAuth, requestObjectSigning, details);
      } catch (err) {
        // A refused pushed request (or LumoAuth out of reach): no flow is
        // stored. The caller gets 503 or 502, not LumoAuth's status; an
        // error that is not LumoAuth's goes to the app's error handler.
        if (!answerFailure(req, res, err, 'sign-in', opts.logger)) next(err);
      }
      return;
    }
    if (req.method === 'GET' && path === `${prefix}/callback`) {
      await handleCallback(req, res, next, auth, sessionState, credential, opts.clientId, opts.logger);
      return;
    }
    if (
      (req.method === 'GET' || req.method === 'POST') &&
      path === `${prefix}/logout`
    ) {
      // Another site must not sign the person out (see logoutAllowedOrigins).
      const decision = signOutDecision({
        method: req.method,
        fetchSite: requestHeader(req, 'sec-fetch-site'),
        origin: requestHeader(req, 'origin'),
        appOrigin: requestOrigin(req),
        allowedOrigins: logoutAllowedOrigins,
      });
      if (decision === 'confirm') {
        const page = signOutConfirmationPage();
        for (const [name, value] of Object.entries(page.headers)) res.setHeader(name, value);
        res.status(page.status).send(page.body);
        return;
      }
      if (decision === 'refuse') {
        res.setHeader('Cache-Control', 'no-store');
        res.status(403).json({ error: 'forbidden', error_description: 'Sign-out must come from a page of this app.' });
        return;
      }
      await handleLogout(req, res, auth, sessionState, postLogoutRedirect, {
        endSession: endSessionOnLogout,
        credential,
        ended,
      });
      return;
    }

    next();
  };
}

async function handleLogin(
  req: Req,
  res: Res,
  auth: BackendAuthModule,
  prefix: string,
  scope: string,
  sessionState: LumoAuthSessionState,
  defaultReturnTo: string,
  extraParams: Record<string, string>,
  usePar: boolean,
  responseMode: string,
  clientAuth: ClientAuthentication | undefined,
  requestObjectSigning: RequestObjectSigning | undefined,
  authorizationDetails: AuthorizationDetail[] | undefined,
): Promise<void> {
  const redirectUri = absoluteUrl(req, `${prefix}/callback`);
  const returnTo = sanitizeReturnTo(req.query.return_to, defaultReturnTo);
  const signedResponse = responseMode !== 'query';

  // With `usePar` the parameters are pushed first, with `clientAuth` or the
  // module's default (the client secret, or client_id only).
  const flow = await auth.buildAuthorizationUrl({
    redirectUri,
    scope,
    extraParams: signedResponse ? { ...extraParams, response_mode: responseMode } : extraParams,
    usePar,
    clientAuth,
    authorizationDetails,
    requestObject: requestObjectSigning ? (params) => auth.createRequestObject(params, requestObjectSigning) : undefined,
  });

  // Persist what we'll need on callback. SameSite session cookie is the
  // canonical store; never reflect any of this in the URL.
  sessionState.flow = {
    codeVerifier: flow.codeVerifier,
    state: flow.state,
    redirectUri,
    returnTo,
    ...(signedResponse ? { responseMode } : {}),
  };
  saveSession(req, sessionState);

  // The address holds this browser's state, and the answer sets its cookie.
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(flow.url);
}

async function handleCallback(
  req: Req,
  res: Res,
  next: Next,
  auth: AuthModule,
  sessionState: LumoAuthSessionState,
  credential: { clientAuth: ClientAuthentication } | { clientSecret?: string },
  clientId: string,
  logger?: LumoAuthFailureLogger,
): Promise<void> {
  const flow = sessionState.flow;
  let code = stringQuery(req.query.code);
  let state = stringQuery(req.query.state);
  let oauthError = stringQuery(req.query.error);
  let errorDescription = stringQuery(req.query.error_description);

  // JARM: the request asked for a signed response, so only a verified
  // `response` counts. A plain `code` or `error` would be a response whose
  // signature was stripped on the way.
  if (flow?.responseMode) {
    const signed = stringQuery(req.query.response);
    if (!signed) {
      res.status(400).json({ error: 'invalid_request', error_description: 'Expected a signed authorization response (response)' });
      return;
    }
    try {
      const verified = await auth.verifyAuthorizationResponse(signed, { clientId });
      code = typeof verified.code === 'string' ? verified.code : undefined;
      state = typeof verified.state === 'string' ? verified.state : undefined;
      oauthError = typeof verified.error === 'string' ? verified.error : undefined;
      errorDescription = typeof verified.error_description === 'string' ? verified.error_description : undefined;
    } catch (err) {
      if (err instanceof LumoAuthValidationError) {
        // The SDK's own sentence about the response that the caller sent.
        res.status(400).json({ error: 'invalid_response', error_description: err.message });
      } else if (!answerFailure(req, res, err, 'sign-in callback', logger)) {
        // The organization's keys could not be read (503 above), or an
        // error of this process: nothing was verified.
        next(err);
      }
      return;
    }
  }

  if (oauthError) {
    res.status(400).json({
      error: oauthError,
      error_description: errorDescription ?? '',
    });
    return;
  }
  if (!code || !state) {
    res.status(400).json({ error: 'invalid_request', error_description: 'Missing code or state' });
    return;
  }
  if (!flow) {
    res.status(400).json({ error: 'invalid_request', error_description: 'No login in progress' });
    return;
  }
  if (state !== flow.state) {
    res.status(400).json({ error: 'invalid_state', error_description: 'CSRF state mismatch' });
    return;
  }

  let signedIn: LumoAuthSessionState;
  try {
    const tokens: TokenResponse = await auth.exchangeCodeForTokens({
      code,
      redirectUri: flow.redirectUri,
      codeVerifier: flow.codeVerifier,
      ...credential,
    });

    const user = await fetchUserInfo(auth, tokens.access_token, tokens.token_type);

    signedIn = {
      tokens: {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        id_token: tokens.id_token,
        token_type: tokens.token_type ?? 'Bearer',
        expires_at: nowSeconds() + (tokens.expires_in ?? 3600),
        scope: tokens.scope,
        ...(tokens.authorization_details ? { authorization_details: tokens.authorization_details } : {}),
      },
      user,
    };
  } catch (err) {
    // The answer never copies LumoAuth's status or message. A refused code
    // (`invalid_grant`) came from the caller: 400. Every other failure is
    // 503 (LumoAuth did not answer) or 502 (the application is at fault,
    // for example a wrong client secret). Nobody is signed in.
    if (err instanceof LumoAuthConfigError) {
      next(err);
      return;
    }
    if (refusedByInvalidGrant(err)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(400).json({
        error: 'invalid_grant',
        error_description: 'This sign-in could not be completed. Start the sign-in again.',
      });
      return;
    }
    if (!answerFailure(req, res, err, 'sign-in callback', logger)) {
      // Not an error of the SDK (an answer that could not be read as JSON,
      // for example): still no sign-in, and still not LumoAuth's status.
      const failure: LumoAuthFailureAnswer = tokenRequestFailureAnswer(err);
      logLumoAuthFailure(failure, `sign-in callback ${pathOf(req)}`, logger);
      sendLumoAuthFailure(res, failure);
    }
    return;
  }

  // Session fixation defence: the signed-in state goes only into a session
  // with a new ID. Wait for the store, then write to the new `req.session`.
  // When the store fails, nobody is signed in and the error goes to the
  // app's error handler.
  try {
    await regenerateSession(req);
  } catch (err) {
    next(err);
    return;
  }
  saveSession(req, signedIn);

  res.setHeader('Cache-Control', 'no-store');
  res.redirect(flow.returnTo);
}

async function handleLogout(
  req: Req,
  res: Res,
  auth: AuthModule,
  sessionState: LumoAuthSessionState,
  postLogoutRedirect: string,
  options: { endSession: boolean; credential: { clientAuth: ClientAuthentication } | { clientSecret?: string }; ended: EndedSignIns },
): Promise<void> {
  const tokens = sessionState.tokens;
  // First: a request of this session that is still running then knows it.
  options.ended.add(req, tokens);

  // Wipe LumoAuth-specific state. The app's own data on the session stays,
  // because it may have nothing to do with the sign-in. Hosts that want
  // a hard logout should call `req.session.destroy()` themselves.
  delete sessionState.user;
  delete sessionState.tokens;
  delete sessionState.flow;
  saveSession(req, sessionState);
  req.user = undefined;

  // A new session ID. The store forgets the old one, so a request that
  // started before the sign-out cannot find its sign-in there again.
  const { cookie: _cookie, __lumoAuth: _state, ...appData } = { ...req.session } as Record<string, unknown>;
  try {
    await regenerateSession(req);
  } catch {
    // The store did not answer. The session of this request holds no sign-in either way.
  }
  if (req.session) Object.assign(req.session, appData);

  // Revoke the refresh token (this also revokes the access tokens issued
  // with it), also when the LumoAuth session stays: this app has just
  // dropped its only copy, and a token that nobody holds must not stay
  // valid. Best-effort: a failure must not block sign-out.
  await revoke(auth, tokens, options.credential);

  res.setHeader('Cache-Control', 'no-store');
  if (!options.endSession) {
    res.redirect(postLogoutRedirect);
    return;
  }

  // End the LumoAuth session too. Otherwise the next /authorize signs the
  // user straight back in. The end-session endpoint needs an absolute
  // post-logout redirect URI: a path is resolved against the request's
  // origin. Only when the request names no host does a path stay local.
  const origin = requestOrigin(req);
  const postLogoutRedirectUri = isAbsoluteHttpUrl(postLogoutRedirect)
    ? postLogoutRedirect
    : origin
      ? new URL(postLogoutRedirect, `${origin}/`).toString()
      : undefined;
  if (!postLogoutRedirectUri) {
    res.redirect(postLogoutRedirect);
    return;
  }
  res.redirect(
    auth.buildEndSessionUrl({
      idTokenHint: tokens?.id_token,
      postLogoutRedirectUri,
    }),
  );
}

/** Revoke the tokens of a sign-in. Best effort: a failure is not reported. */
async function revoke(
  auth: AuthModule,
  tokens: { access_token: string; refresh_token?: string } | undefined,
  credential: { clientAuth: ClientAuthentication } | { clientSecret?: string },
): Promise<void> {
  const revocable = tokens?.refresh_token ?? tokens?.access_token;
  if (!revocable) return;
  try {
    await auth.revokeToken(revocable, undefined, {
      ...credential,
      tokenTypeHint: tokens?.refresh_token ? 'refresh_token' : 'access_token',
    });
  } catch {
    // ignored
  }
}

/** The state of a request whose sign-in has ended: no user and no tokens. */
function dropEndedSignIn(req: Req, sessionState: LumoAuthSessionState): LumoAuthSessionState {
  req.user = undefined;
  if (replaceEndedSession(req)) return {};
  delete sessionState.user;
  delete sessionState.tokens;
  saveSession(req, sessionState);
  return sessionState;
}

/** Seconds before expiry at which the access token is refreshed. */
const REFRESH_LEEWAY_SECONDS = 60;

/**
 * Renew the session's tokens when the access token is about to expire.
 *
 * @returns `'outage'` when LumoAuth gave no new token and did not refuse the
 *   refresh token, and the access token has expired. `{ unused }`, the new
 *   tokens, when the person signed out while the renewal ran. Else `'done'`.
 */
async function refreshIfNeeded(
  req: Req,
  sessionState: LumoAuthSessionState,
  refresh: (refreshToken: string) => Promise<TokenResponse>,
  ended: EndedSignIns,
  logger: LumoAuthFailureLogger | undefined,
): Promise<'done' | 'outage' | { unused: TokenResponse }> {
  const tokens = sessionState.tokens;
  if (!tokens?.refresh_token) return 'done';
  if (tokens.expires_at - nowSeconds() >= REFRESH_LEEWAY_SECONDS) return 'done';

  let renewed = false;
  try {
    const fresh = await refresh(tokens.refresh_token);
    if (ended.has(req, tokens) || !(await signInStillStored(req))) return { unused: fresh };
    renewed = true;
    sessionState.tokens = {
      access_token: fresh.access_token,
      // Keep the old refresh token when the server does not rotate it.
      refresh_token: fresh.refresh_token ?? tokens.refresh_token,
      id_token: fresh.id_token ?? tokens.id_token,
      token_type: fresh.token_type ?? tokens.token_type ?? 'Bearer',
      expires_at: nowSeconds() + (fresh.expires_in ?? 3600),
      scope: fresh.scope ?? tokens.scope,
      // RFC 9396 §7: a refresh answer without them keeps the granted ones.
      ...(fresh.authorization_details ?? tokens.authorization_details
        ? { authorization_details: fresh.authorization_details ?? tokens.authorization_details }
        : {}),
    };
  } catch (err) {
    if (!refusedByInvalidGrant(err)) {
      // LumoAuth did not answer (503), or it refused the application's own
      // credential or request (502: a wrong client secret, for example). The
      // refresh token was not refused, so the session stays. While the
      // access token is still valid the request goes on with it. After
      // that, this request has no user, and a guard answers 503 or 502.
      const failure = tokenRequestFailureAnswer(err);
      logLumoAuthFailure(failure, `session renewal ${req.method ?? ''} ${pathOf(req)}`, logger);
      if (tokens.expires_at > nowSeconds()) return 'done';
      recordLumoAuthFailure(req, failure);
      req.user = undefined;
      return 'outage';
    }
    // The refresh token is no longer good: treat the request as signed out.
    delete sessionState.user;
    delete sessionState.tokens;
    req.user = undefined;
  }
  saveSession(req, sessionState);
  // Written now and not at the end of the response: a sign-out that comes
  // while the app's handler runs must find these tokens, and must be last.
  // When the store fails here, express-session writes again at the end.
  if (renewed) await storeSession(req).catch(() => undefined);
  return 'done';
}

/**
 * Check `clientAuth`, `requestObject` and `dpop` when the middleware is
 * created. Refused: a client secret next to another client authentication
 * (two credentials, and the secret would be the weaker one); a fixed
 * assertion string or a fixed attestation pair (each works for one request,
 * and the middleware makes many); `requestObject: true` without a private
 * key; a `dpop` without `createProof()`.
 */
function checkClientOptions(opts: LumoAuthMiddlewareOptions): {
  clientAuth: ClientAuthentication | undefined;
  requestObjectSigning: RequestObjectSigning | undefined;
} {
  const clientAuth = opts.clientAuth;
  if (clientAuth) {
    if (opts.clientSecret) {
      throw new LumoAuthConfigError('Pass clientSecret or clientAuth, not both: the application authenticates with one credential.');
    }
    if (clientAuth.method === 'private_key_jwt' && 'clientAssertion' in clientAuth && typeof clientAuth.clientAssertion === 'string') {
      throw new LumoAuthConfigError(
        'clientAuth: a fixed client assertion works for one request only. Pass privateKey (the middleware signs a new assertion for every request) or a function.',
      );
    }
    if (clientAuth.method === 'attest_jwt_client_auth' && typeof clientAuth.attestationHeaders !== 'function') {
      throw new LumoAuthConfigError(
        'clientAuth: an attestation proof works for one request only. Pass attestationHeaders as a function, for example lumo.auth.clientAttestationAuth(…).',
      );
    }
    checkClientAuthentication(clientAuth, opts.clientId, 'lumoAuthMiddleware');
  }
  let requestObjectSigning: RequestObjectSigning | undefined;
  if (opts.requestObject === true) {
    if (!clientAuth || clientAuth.method !== 'private_key_jwt' || !('privateKey' in clientAuth)) {
      throw new LumoAuthConfigError('requestObject: true signs with the privateKey of clientAuth; pass clientAuth with privateKey, or requestObject: { key, kid }.');
    }
    requestObjectSigning = { key: clientAuth.privateKey, kid: clientAuth.kid, alg: clientAuth.alg };
  } else if (opts.requestObject) {
    if (!opts.requestObject.key) {
      throw new LumoAuthConfigError('requestObject needs the key that signs the request object: { key, kid }.');
    }
    requestObjectSigning = opts.requestObject;
  }
  if (opts.dpop !== undefined && typeof (opts.dpop as { createProof?: unknown })?.createProof !== 'function') {
    throw new LumoAuthConfigError('dpop must be a DPoP proof signer with createProof(), for example WebCryptoDpopSigner.create(key).');
  }
  return { clientAuth, requestObjectSigning };
}

function isAbsoluteHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/**
 * Gate handler that requires a logged-in `req.user`. Combine with optional
 * scope / authorize hooks for finer-grained access control.
 */
export function requireAuth(options: RequireAuthOptions = {}): LumoAuthRequestHandler {
  return async function requireAuthHandler(req: Req, res: Res, next: Next): Promise<void> {
    const user = req.user;
    if (!user) {
      // The session's tokens could not be renewed, and the refresh token was
      // not refused: the person is still signed in, and this is not their 401.
      const outage = recordedLumoAuthFailure(req);
      if (outage) {
        sendLumoAuthFailure(res, outage);
        return;
      }
      res.status(options.unauthorizedStatus ?? 401).json({ error: 'unauthenticated' });
      return;
    }

    if (options.scopes?.length) {
      const session = (req.session?.__lumoAuth ?? {}) as LumoAuthSessionState;
      const granted = (session.tokens?.scope ?? '').split(/\s+/).filter(Boolean);
      const missing = options.scopes.filter((s) => !granted.includes(s));
      if (missing.length) {
        res
          .status(options.unauthorizedStatus ?? 403)
          .json({ error: 'insufficient_scope', error_description: `Missing: ${missing.join(', ')}` });
        return;
      }
    }

    if (options.authorize) {
      // Only the boolean `true` lets the request through. Another value (a
      // string, an object, a promise that was not awaited) is a denial.
      let ok: unknown;
      try {
        ok = await options.authorize(user, req);
      } catch (err) {
        // A hook that asked LumoAuth and got no decision: the caller gets
        // 503 or 502, never LumoAuth's own status (Express would copy
        // `err.statusCode`). Every other error, and a configuration error,
        // goes to the app's error handler. The request does not pass.
        const answer = lumoAuthFailureAnswer(err, { credential: options.credential });
        if (answer === null) {
          next(err);
          return;
        }
        logLumoAuthFailure(answer, `requireAuth ${req.method ?? ''} ${pathOf(req)}`, options.logger);
        sendLumoAuthFailure(res, answer);
        return;
      }
      if (ok !== true) {
        res.status(options.unauthorizedStatus ?? 403).json({ error: 'forbidden' });
        return;
      }
    }

    next();
  };
}

// ── helpers ──────────────────────────────────────────────────────────────

/**
 * Answer a failed request to LumoAuth by the table (503 or 502), and write
 * the reason to the log once. Returns `false`, and sends nothing, for an
 * error that is not LumoAuth's and for a configuration error.
 */
function answerFailure(req: Req, res: Res, err: unknown, where: string, logger: LumoAuthFailureLogger | undefined): boolean {
  if (lumoAuthFailureAnswer(err) === null) return false;
  const answer = tokenRequestFailureAnswer(err);
  logLumoAuthFailure(answer, `${where} ${pathOf(req)}`, logger);
  sendLumoAuthFailure(res, answer);
  return true;
}

async function fetchUserInfo(auth: AuthModule, accessToken: string, tokenType: string | undefined): Promise<SessionUser> {
  // We hit the OIDC `/userinfo` endpoint. AuthModule exposes `getUserInfo`
  // which is the canonical wrapper; a DPoP-bound token gets a proof.
  const info: UserInfo = await auth.getUserInfo(accessToken, { tokenType });
  if (typeof info?.sub !== 'string' || info.sub === '') {
    // Nobody is signed in without a user.
    throw new LumoAuthValidationError('The UserInfo answer names no user.', []);
  }
  return { ...info } as SessionUser;
}

function absoluteUrl(req: Req, path: string): string {
  return `${requestOrigin(req) ?? `${requestProtocol(req)}://`}${path}`;
}

type ExpressLikeRequest = Req & {
  protocol?: string;
  get?: (header: string) => string | undefined;
  app?: { get?: (setting: string) => unknown };
  socket?: { remoteAddress?: string };
  connection?: { remoteAddress?: string };
};

/** A request header: Express's `req.get()`, else the raw `req.headers`. */
function requestHeader(req: Req, name: string): string | undefined {
  const r = req as ExpressLikeRequest;
  if (typeof r.get === 'function') return r.get(name);
  const value = (req.headers as Record<string, string | string[] | undefined> | undefined)?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function requestProtocol(req: Req): string {
  // Express's `req.protocol` already honours `X-Forwarded-Proto` when
  // `trust proxy` trusts the peer.
  return (req as ExpressLikeRequest).protocol ?? 'https';
}

/**
 * The origin that the browser used, by Express's rule: the `Host` header,
 * or the first `X-Forwarded-Host` value when the app's `trust proxy`
 * setting trusts the peer (as Express 5's `req.host`; Express 4's
 * `req.hostname` follows the same rule but drops the port). An app behind a
 * proxy sets `app.set('trust proxy', …)`, so that the callback and
 * post-logout addresses match the registered ones. `undefined` when the
 * request names no host.
 */
function requestOrigin(req: Req): string | undefined {
  const r = req as ExpressLikeRequest;
  let host = r.get?.('host');
  const forwarded = r.get?.('x-forwarded-host');
  const trust = r.app?.get?.('trust proxy fn');
  const peer = (r.socket ?? r.connection)?.remoteAddress;
  if (forwarded && typeof trust === 'function' && trust(peer, 0)) {
    host = forwarded.split(',')[0].trim();
  }
  return host ? `${requestProtocol(req)}://${host}` : undefined;
}

function sanitizeReturnTo(raw: unknown, fallback: string): string {
  // Open-redirect defence: only allow same-origin paths beginning with `/`
  // and not starting with `//` (protocol-relative). Browsers read a
  // backslash as a slash and drop tabs and line breaks, so a path with one of
  // them is refused as well.
  if (typeof raw !== 'string') return fallback;
  if (!raw.startsWith('/') || raw.startsWith('//') || /[\\\x00-\x1f]/.test(raw)) return fallback;
  return raw;
}

function stringQuery(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function saveSession(req: Req, state: LumoAuthSessionState): void {
  if (!req.session) return;
  req.session.__lumoAuth = state;
  // express-session writes on response end; we don't force a flush here.
}

/**
 * Give the session a new ID (express-session's `regenerate(cb)`). The store
 * destroys the old session and `req.session` becomes a new, empty object
 * when the callback runs, so the caller must wait before it writes. Data
 * that the app kept on the old session does not carry over. A session
 * without `regenerate` (for example cookie-session, which has no ID) is
 * left as it is.
 */
function regenerateSession(req: Req): Promise<void> {
  const sess = req.session as unknown as { regenerate?: (cb: (err?: unknown) => void) => void };
  if (typeof sess?.regenerate !== 'function') return Promise.resolve();
  return new Promise((resolve, reject) => {
    sess.regenerate!((err) => (err ? reject(err) : resolve()));
  });
}
