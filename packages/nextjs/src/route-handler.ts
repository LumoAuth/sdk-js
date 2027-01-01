import {
    AuthModule,
    LumoAuthValidationError,
    checkAuthorizationDetails,
    logLumoAuthFailure,
    lumoAuthFailureAnswer,
    refusedByInvalidGrant,
    signOutConfirmationPage,
    signOutDecision,
    tokenRequestFailureAnswer,
} from '@lumoauth/shared';
import { clientAuthOf, credentialOf, dpopOf, requestObjectSigningOf } from './client-auth';
import { addressOf, resolveConfig, type LumoAuthNextConfig } from './config';
import { signInParams } from './authorization-params';
import { appOrigin, callbackUrl } from './origin';
import { failureResponse, renewServerSession } from './refresh';
import { authorizationErrorCode, signInErrorLocation, type SignInErrorCode } from './sign-in-error';
import {
    SESSION_COOKIE,
    REFRESHED_SESSION_HEADER,
    cookieOptions,
    deletionOptions,
    isSessionLive,
    isTokenStale,
    pkceCookieName,
    readSession,
    seal,
    sealSession,
    sessionCookieName,
    unseal,
    type PkceState,
    type ServerSession,
} from './session-cookie';

/**
 * Backend-for-frontend route handlers.
 *
 * Mount once, at `app/api/auth/[...lumoauth]/route.ts`:
 *
 * ```ts
 * import { createRouteHandler } from '@lumoauth/nextjs/server';
 * export const { GET, POST } = createRouteHandler();
 * ```
 *
 * Register `{app origin}/api/auth/callback` as a redirect URI of the
 * application, for every address the app runs on (localhost, previews,
 * production). The handler builds that URL from each request, so no
 * environment variable names it.
 *
 * The server owns the whole OAuth exchange, so tokens live in an httpOnly
 * cookie and never reach JavaScript. That is what makes `auth()` work in a
 * server component — and therefore what makes a signed-in page render
 * server-side with no loading flash.
 */

// Next 15 types route context params as a Promise and validates the handler
// signature against it, so the union form is rejected at build time. Typed as
// Next 15 expects; Next 14 passes a plain object, which `await` handles too.
type Ctx = { params: Promise<{ lumoauth?: string[] }> };

async function authModule(cfg: LumoAuthNextConfig): Promise<AuthModule> {
    return new AuthModule({
        baseUrl: cfg.domain,
        customDomain: cfg.customDomain,
        orgId: cfg.orgId,
        clientId: cfg.clientId,
        dpop: await dpopOf(cfg),
        // Server-side code: the requests carry `traceparent`.
        traceparent: true,
    });
}

/**
 * A request to LumoAuth failed during the sign-in callback. Returns
 * `temporarily_unavailable` when LumoAuth did not answer (no connection, a
 * timeout, 5xx, 429, keys that could not be read), else `undefined`. The
 * reason goes to the log once, without a credential. A refused code and a
 * signed response that did not verify came from the caller, and are not
 * logged as a failure of LumoAuth.
 */
function signInFailure(cause: unknown, where: 'sign-in callback' | 'sign-in callback (signed response)'): SignInErrorCode | undefined {
    if (where !== 'sign-in callback' && cause instanceof LumoAuthValidationError) return undefined;
    if (refusedByInvalidGrant(cause)) return undefined;
    const answer = tokenRequestFailureAnswer(cause);
    logLumoAuthFailure(answer, where);
    return answer.status === 503 ? 'temporarily_unavailable' : undefined;
}

/** Same-origin relative paths only — never trust a caller-supplied absolute URL. */
function safeReturnTo(raw: string | null, fallback: string): string {
    if (!raw) return fallback;
    // eslint-disable-next-line no-control-regex
    if (!raw.startsWith('/') || /[\u0000-\u001f\u007f\\]/.test(raw)) return fallback;
    try {
        // Through URL, so that the value is valid in a Location header: it
        // percent-encodes a character outside ASCII.
        const app = new URL('http://app.invalid');
        const target = new URL(raw, app);
        if (target.origin !== app.origin || target.pathname.startsWith('//')) return fallback;
        return `${target.pathname}${target.search}${target.hash}`;
    } catch {
        return fallback;
    }
}

/**
 * The session of a request. When the middleware renewed the tokens during
 * this same request, the header has the new session; the refresh token of the
 * cookie is then spent.
 */
async function sessionOf(request: Request, secure: boolean, secret: string): Promise<{ session: ServerSession | null; sent: string[] }> {
    const fromCookies = await readSession((name) => readCookie(request, name), secure, secret);
    const renewed = await unseal<ServerSession>(request.headers.get(REFRESHED_SESSION_HEADER) ?? undefined, secret);
    return renewed ? { ...fromCookies, session: renewed } : fromCookies;
}

export function createRouteHandler(overrides: Partial<LumoAuthNextConfig> = {}) {
    const getCfg = () => resolveConfig(overrides);

    async function segments(context: Ctx): Promise<string[]> {
        const p = await context.params;
        return p?.lumoauth ?? [];
    }

    async function GET(request: Request, context: Ctx): Promise<Response> {
        const cfg = getCfg();
        const action = (await segments(context))[0];
        const url = new URL(request.url);
        // The address that the browser used, not the one that Next.js
        // listens on. See appOrigin().
        const origin = appOrigin(request, cfg);
        const secure = origin.startsWith('https:');

        if (action === 'login') {
            const redirectUri = callbackUrl(origin, cfg);
            // With `usePar` the parameters are pushed first and the URL
            // carries only client_id and request_uri. A refused push throws.
            const signedResponse = cfg.responseMode !== undefined && cfg.responseMode !== 'query';
            const mod = await authModule(cfg);
            const signing = requestObjectSigningOf(cfg);
            const authorizationDetails =
                typeof cfg.authorizationDetails === 'function'
                    ? checkAuthorizationDetails(await cfg.authorizationDetails(request), '@lumoauth/nextjs: authorizationDetails')
                    : cfg.authorizationDetails;
            const extraParams = {
                ...(await signInParams(cfg, request)),
                ...(signedResponse ? { response_mode: cfg.responseMode! } : {}),
            };
            let built: Awaited<ReturnType<AuthModule['buildAuthorizationUrl']>>;
            try {
                built = await mod.buildAuthorizationUrl({
                    redirectUri,
                    scope: cfg.scope!,
                    authorizationDetails,
                    usePar: cfg.usePar === true,
                    clientAuth: clientAuthOf(cfg),
                    extraParams,
                    ...(signing ? { requestObject: (params: Record<string, string>) => mod.createRequestObject(params, signing) } : {}),
                });
            } catch (cause) {
                // A pushed request that LumoAuth refused or did not answer:
                // no sign-in starts, and the visitor gets 502 or 503, never
                // LumoAuth's status or message. An option that the SDK
                // refused before any request is thrown as before.
                if (cause instanceof LumoAuthValidationError || lumoAuthFailureAnswer(cause) === null) throw cause;
                const failure = tokenRequestFailureAnswer(cause);
                logLumoAuthFailure(failure, 'sign-in');
                return failureResponse(failure);
            }
            const { url: authorizeUrl, codeVerifier, state } = built;

            const pkce: PkceState = {
                codeVerifier,
                state,
                returnTo: safeReturnTo(url.searchParams.get('return_to'), cfg.afterSignInUrl!),
                // The token request must repeat the redirect_uri of the
                // authorization request exactly, so keep the one that was sent.
                redirectUri,
                ...(signedResponse ? { responseMode: cfg.responseMode } : {}),
            };

            const res = Response.redirect(authorizeUrl, 302);
            // Response.redirect() produces an immutable Response, so rebuild it
            // to attach the cookie.
            return withCookie(
                res,
                `${pkceCookieName(secure)}=${await seal(pkce, cfg.secret)}; ${serialize(cookieOptions(600, secure))}`,
            );
        }

        if (action === 'callback') {
            const pkce = await unseal<PkceState>(readCookie(request, pkceCookieName(secure)), cfg.secret);
            // A fixed code, never text of the URL; a session that the person
            // already had stays as it is.
            const failed = (reason: SignInErrorCode) =>
                redirectTo(signInErrorLocation(origin, cfg, reason), [clearCookie(pkceCookieName(secure), secure)]);
            if (!pkce) {
                // The callback loaded again (the Back button, a reload) after a
                // sign-in that worked: nothing failed.
                if (isSessionLive((await sessionOf(request, secure, cfg.secret)).session)) {
                    return redirectTo(origin + cfg.afterSignInUrl!, []);
                }
                return failed('sign_in_expired');
            }
            let code = url.searchParams.get('code');
            let returnedState = url.searchParams.get('state');
            let error: unknown = url.searchParams.get('error');
            // JARM: the request asked for a signed response, so only a
            // verified `response` counts; a plain code would be a response
            // whose signature was stripped.
            if (pkce.responseMode) {
                const signed = url.searchParams.get('response');
                let keysOutOfReach = false;
                const verified = signed
                    ? await (await authModule(cfg)).verifyAuthorizationResponse(signed).catch((cause: unknown) => {
                          // The organization's keys could not be read: nothing was
                          // verified, and the person may try again. Every other
                          // failure is a response that did not verify.
                          keysOutOfReach = signInFailure(cause, 'sign-in callback (signed response)') === 'temporarily_unavailable';
                          return null;
                      })
                    : null;
                if (!verified) return failed(keysOutOfReach ? 'temporarily_unavailable' : 'invalid_response');
                code = typeof verified.code === 'string' ? verified.code : null;
                returnedState = typeof verified.state === 'string' ? verified.state : null;
                error = verified.error;
            }

            // CSRF: the state we issued must match the one that came back,
            // also for an error to count.
            if (returnedState !== pkce.state) return failed('invalid_state');
            if (error || !code) return failed(authorizationErrorCode(error));

            try {
                const tokens = await (await authModule(cfg)).exchangeCodeForTokens({
                    code,
                    codeVerifier: pkce.codeVerifier,
                    redirectUri: pkce.redirectUri ?? callbackUrl(origin, cfg),
                    ...credentialOf(cfg),
                });
                const session: ServerSession = {
                    accessToken: tokens.access_token,
                    refreshToken: tokens.refresh_token ?? null,
                    idToken: tokens.id_token ?? null,
                    // Access-token expiry: short, refreshed in the background.
                    expiresAt: Date.now() + tokens.expires_in * 1000,
                    // Session expiry: long. The user stays signed in until this
                    // passes, however many access tokens come and go.
                    sessionExpiresAt: Date.now() + cfg.sessionMaxAge! * 1000,
                    tokenType: tokens.token_type ?? 'Bearer',
                    ...(tokens.authorization_details ? { authorizationDetails: tokens.authorization_details } : {}),
                };
                return redirectTo(origin + pkce.returnTo, [
                    ...(await sessionCookies(session, request, secure, cfg)),
                    clearCookie(pkceCookieName(secure), secure),
                ]);
            } catch (cause) {
                // The person lands on the application's own page with a fixed
                // code: never LumoAuth's status or message. An outage is
                // `temporarily_unavailable`; everything else is `exchange_failed`.
                return failed(signInFailure(cause, 'sign-in callback') ?? 'exchange_failed');
            }
        }

        if (action === 'session') {
            // Switched off: no token reaches page scripts.
            if (cfg.sessionRoute === false) return new Response('Not found', { status: 404 });
            // Read endpoint for `cookieStorageAdapter`. Returns the access token
            // only: the refresh token and the ID token never leave the server
            // (the sign-out goes through the logout route, which has both).
            const { session, sent } = await sessionOf(request, secure, cfg.secret);
            // Judged on the SESSION, not the access token: reporting "no
            // session" for a merely stale token would sign the client out every
            // hour despite a perfectly good session.
            if (!isSessionLive(session)) {
                return Response.json({ accessToken: null, expiresAt: null }, { headers: { 'Cache-Control': 'no-store' } });
            }
            // A stale token is refreshed here, so that the browser never gets
            // a token that has run out (it has no refresh token of its own).
            if (isTokenStale(session) && session.refreshToken) {
                const renewal = await renewServerSession(cfg, session);
                if ('failure' in renewal) {
                    // LumoAuth did not answer (503) or refused the client
                    // secret (502): the session cookie stays.
                    return failureResponse(renewal.failure);
                }
                const fresh = 'session' in renewal ? renewal.session : null;
                if (!fresh) {
                    // The refresh token was refused: the session has ended.
                    const headers = new Headers({ 'Cache-Control': 'no-store' });
                    for (const name of sent) headers.append('Set-Cookie', clearCookie(name, secure));
                    return Response.json({ accessToken: null, expiresAt: null }, { headers });
                }
                const headers = new Headers({ 'Cache-Control': 'no-store' });
                for (const cookie of await sessionCookies(fresh, request, secure, cfg)) headers.append('Set-Cookie', cookie);
                return Response.json({ accessToken: fresh.accessToken, expiresAt: fresh.expiresAt }, { headers });
            }
            return Response.json(
                { accessToken: session.accessToken, expiresAt: session.expiresAt },
                { headers: { 'Cache-Control': 'no-store' } },
            );
        }

        if (action === 'logout') return doLogout(cfg, origin, request, secure, url.searchParams.get('return_to'));

        return new Response('Not found', { status: 404 });
    }

    async function POST(request: Request, context: Ctx): Promise<Response> {
        const cfg = getCfg();
        const action = (await segments(context))[0];
        const origin = appOrigin(request, cfg);
        // The confirmation page's button posts to its own address, return_to included.
        if (action === 'logout') {
            return doLogout(cfg, origin, request, origin.startsWith('https:'), new URL(request.url).searchParams.get('return_to'));
        }
        return new Response('Not found', { status: 404 });
    }

    async function doLogout(
        cfg: LumoAuthNextConfig,
        origin: string,
        request: Request,
        secure: boolean,
        returnTo: string | null = null,
    ): Promise<Response> {
        // Another site must not sign the person out (see signOutAllowedOrigins).
        const decision = signOutDecision({
            method: request.method,
            fetchSite: request.headers.get('sec-fetch-site'),
            origin: request.headers.get('origin'),
            // The configured origin (a pinned redirectUri) when there is one,
            // else the public address from Host / X-Forwarded-Host /
            // X-Forwarded-Proto (appOrigin()), never request.url, which holds
            // the address that Next.js listens on. Another site's page cannot
            // set those headers.
            appOrigin: origin,
            allowedOrigins: cfg.signOutAllowedOrigins,
        });
        if (decision === 'confirm') {
            const page = signOutConfirmationPage();
            return new Response(page.body, { status: page.status, headers: page.headers });
        }
        if (decision === 'refuse') {
            return Response.json(
                { error: 'forbidden', error_description: 'Sign-out must come from a page of this app.' },
                { status: 403, headers: { 'Cache-Control': 'no-store' } },
            );
        }
        const { session, sent } = await sessionOf(request, secure, cfg.secret);

        // Best-effort revoke before dropping the cookie. A failure here must not
        // block sign-out — the local session is going away regardless. The
        // refresh token when there is one (it ends the whole grant), with the
        // application's credential.
        const revocable = session?.refreshToken ?? session?.accessToken;
        if (revocable) {
            await (await authModule(cfg))
                .revokeToken(revocable, undefined, {
                    ...credentialOf(cfg),
                    tokenTypeHint: session?.refreshToken ? 'refresh_token' : 'access_token',
                })
                .catch(() => {});
        }

        // End the IdP session too, otherwise the next /authorize silently
        // re-issues a code and the user is never really signed out.
        const logout = new URL(addressOf(cfg).url('oauth.logout'));
        // `?return_to=/path` (same-origin paths only) picks another registered
        // post-logout address, as `<LumoAuthNextProvider>`'s signOut() sends.
        logout.searchParams.set('post_logout_redirect_uri', origin + safeReturnTo(returnTo, cfg.afterSignOutUrl!));
        if (session?.idToken) logout.searchParams.set('id_token_hint', session.idToken);

        const names = new Set([sessionCookieName(secure), ...sent]);
        return redirectTo(logout.toString(), [...names].map((name) => clearCookie(name, secure)));
    }

    /**
     * The sign-in callback alone, for a redirect URI on another path than
     * `/api/auth/callback`. Pin that address with
     * `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI`, and mount this function there:
     *
     * ```ts
     * // app/auth/callback/route.ts
     * import { createRouteHandler } from '@lumoauth/nextjs/server';
     * export const GET = createRouteHandler().callback;
     * ```
     *
     * The login, session and logout routes stay at `/api/auth/…`.
     */
    const callback = (request: Request): Promise<Response> => GET(request, { params: Promise.resolve({ lumoauth: ['callback'] }) });

    return { GET, POST, callback };
}

// ── Small cookie/response helpers ────────────────────────────────────

function serialize(o: ReturnType<typeof cookieOptions>): string {
    return [
        `Path=${o.path}`,
        `Max-Age=${o.maxAge}`,
        `SameSite=${o.sameSite === 'lax' ? 'Lax' : o.sameSite}`,
        o.httpOnly ? 'HttpOnly' : '',
        o.secure ? 'Secure' : '',
    ]
        .filter(Boolean)
        .join('; ');
}

function clearCookie(name: string, secure: boolean): string {
    return `${name}=; ${serialize(deletionOptions(name, secure))}`;
}

/** The `Set-Cookie` values that store a session. A cookie of an earlier version, with the plain name, is deleted. */
async function sessionCookies(session: ServerSession, request: Request, secure: boolean, cfg: LumoAuthNextConfig): Promise<string[]> {
    const cookies = [`${sessionCookieName(secure)}=${await sealSession(session, cfg.secret)}; ${serialize(cookieOptions(cfg.sessionMaxAge!, secure))}`];
    if (secure && readCookie(request, SESSION_COOKIE) !== undefined) cookies.push(clearCookie(SESSION_COOKIE, secure));
    return cookies;
}

function readCookie(request: Request, name: string): string | undefined {
    const header = request.headers.get('cookie');
    if (!header) return undefined;
    const hit = header.split('; ').find((c) => c.startsWith(`${name}=`));
    return hit?.slice(name.length + 1);
}

function redirectTo(location: string, cookies: string[]): Response {
    // These answers set and delete cookies: no cache may keep one.
    const headers = new Headers({ Location: location, 'Cache-Control': 'private, no-store' });
    cookies.forEach((c) => headers.append('Set-Cookie', c));
    return new Response(null, { status: 302, headers });
}

function withCookie(res: Response, cookie: string): Response {
    const headers = new Headers(res.headers);
    headers.append('Set-Cookie', cookie);
    headers.set('Cache-Control', 'private, no-store');
    return new Response(res.body, { status: res.status, headers });
}
