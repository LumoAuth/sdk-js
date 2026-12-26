// `.js`: see auth.ts.
import { NextResponse, type NextRequest } from 'next/server.js';
import { failureResponse, renewServerSession } from './refresh';
import { resolveConfig, type LumoAuthNextConfig } from './config';
import { LOGIN_PATH } from './defaults';
import { appOrigin } from './origin';
import {
    REFRESHED_SESSION_HEADER,
    cookieOptions,
    deletionOptions,
    isSessionLive,
    isTokenStale,
    readSession,
    sealSession,
    sessionCookieName,
} from './session-cookie';
import { pathMatcher } from './protect';

export interface MiddlewareOptions extends Partial<LumoAuthNextConfig> {
    /**
     * Paths requiring a session: a list of patterns and regular expressions,
     * or a predicate. Everything else is public.
     *
     * In a pattern, `:name` is one path segment (`/projects/:id/settings`),
     * `:name?` is at most one, `:name+` is one or more, `:name*` is any number
     * (`/dashboard/:path*` includes `/dashboard`), and `*` is any text. A
     * pattern that can match no path throws `LumoAuthConfigError` when the
     * middleware is created.
     */
    protect?: Array<string | RegExp> | ((req: NextRequest) => boolean);
    /**
     * Keep the access token fresh automatically. @default true
     *
     * Turning this off means `auth().getToken()` returns null once the token
     * goes stale, because nothing else in the request pipeline is able to
     * persist a refreshed one.
     */
    refresh?: boolean;
}

/**
 * Keep a response out of every cache: it sets or deletes the session cookie,
 * or sends the visitor to sign in. A shared cache that kept it would give
 * one person's cookie to others.
 */
function neverCached<T extends Response>(res: T): T {
    res.headers.set('Cache-Control', 'private, no-store');
    res.headers.set('CDN-Cache-Control', 'no-store');
    return res;
}

/**
 * Session refresh and route protection.
 *
 * ```ts
 * // middleware.ts
 * import { lumoAuthMiddleware } from '@lumoauth/nextjs/server';
 *
 * export default lumoAuthMiddleware({ protect: ['/dashboard/:path*'] });
 * export const config = { matcher: ['/((?!_next/static|_next/image).*)'] };
 * ```
 *
 * The `matcher` decides which requests reach the middleware. Do not leave out
 * paths that contain a dot: `/dashboard/report.pdf` and a dynamic route such
 * as `/users/[name]` would then be open. A page that needs a session also
 * calls `protectPage()`, which does not depend on a pattern.
 *
 * ## Why refresh belongs here
 *
 * An access token lasts about an hour; a session lasts weeks. Something has to
 * trade the refresh token for a new access token, and in Next.js that can only
 * happen where cookies are writable: middleware, route handlers, and server
 * actions. Server components cannot set cookies, so they can never persist a
 * refresh.
 *
 * That distinction is not cosmetic. LumoAuth rotates refresh tokens and revokes
 * the old one on use, so refreshing somewhere that cannot persist the result
 * would spend the token and break the session on the next request. Middleware
 * runs before the page renders and can write the response cookie, so it is the
 * correct place.
 *
 * Because middleware writes the cookie on the *response* while the page reads
 * the *request*, the fresh session is also forwarded on a request header that
 * `auth()` prefers — otherwise the refresh would not take effect until the
 * following request.
 */
export function lumoAuthMiddleware(options: MiddlewareOptions = {}) {
    const { protect = [], refresh = true, ...configOverrides } = options;
    // Checked now: a pattern that can match no path stops the start.
    const isProtectedPath = typeof protect === 'function' ? null : pathMatcher(protect);

    return async function middleware(req: NextRequest) {
        const isProtected =
            typeof protect === 'function' ? protect(req) : isProtectedPath!(req.nextUrl.pathname);

        const cfg = resolveConfig(configOverrides);
        // req.nextUrl.origin is the address Next.js listens on, which behind a
        // proxy is not the one the browser used. See appOrigin().
        const origin = appOrigin(req, cfg);
        const secure = origin.startsWith('https:');
        const { session, sent } = await readSession((name) => req.cookies.get(name)?.value, secure, cfg.secret);
        /** Delete the session cookies that the browser sent, all or those with another name than `keep`. */
        const dropCookies = (res: NextResponse, keep?: string): NextResponse => {
            for (const name of sent) {
                if (name !== keep) res.cookies.set(name, '', deletionOptions(name, secure));
            }
            return res;
        };

        // ── No live session ──────────────────────────────────────────
        if (!isSessionLive(session)) {
            if (!isProtected) {
                return sent.length > 0 ? neverCached(dropCookies(NextResponse.next())) : NextResponse.next();
            }
            const login = new URL(LOGIN_PATH, origin);
            login.searchParams.set('return_to', req.nextUrl.pathname + req.nextUrl.search);
            // Drop the cookie whenever one was sent but is unusable — expired,
            // tampered with, or sealed under a rotated secret. Keying this on a
            // successfully parsed session would skip exactly the case that
            // needs clearing, and the browser would resend it forever.
            return neverCached(dropCookies(NextResponse.redirect(login)));
        }

        // ── Live session, token still good ───────────────────────────
        if (!refresh || !isTokenStale(session)) return NextResponse.next();

        // ── Live session, stale token: refresh and persist ───────────
        if (!session.refreshToken) {
            // Nothing to refresh with. The session is only as live as the
            // access token, which has just gone stale.
            if (!isProtected) return NextResponse.next();
            const login = new URL(LOGIN_PATH, origin);
            login.searchParams.set('return_to', req.nextUrl.pathname + req.nextUrl.search);
            return neverCached(NextResponse.redirect(login));
        }

        // The shared refresh sends the client secret of a confidential client.
        const renewal = await renewServerSession(cfg, session);
        if ('failure' in renewal) {
            // LumoAuth did not answer, or it refused the client secret. The
            // refresh token was not refused, so the session cookie stays. A
            // protected route answers 503 or 502, not a redirect to sign-in:
            // the person is still signed in. Another route renders, and
            // `auth()` reports a stale token.
            return isProtected ? failureResponse(renewal.failure) : NextResponse.next();
        }
        if ('session' in renewal) {
            const sealed = await sealSession(renewal.session, cfg.secret);

            // Forward to the page rendering THIS request...
            const headers = new Headers(req.headers);
            headers.set(REFRESHED_SESSION_HEADER, sealed);
            const res = NextResponse.next({ request: { headers } });

            // ...and persist for the next one.
            const name = sessionCookieName(secure);
            res.cookies.set(name, sealed, cookieOptions(cfg.sessionMaxAge!, secure));
            // A cookie of an earlier version, with the plain name, has no use now.
            return neverCached(dropCookies(res, name));
        }
        // The refresh token was rejected — revoked, rotated away, or the
        // session ended server-side. Treat it as signed out rather than
        // leaving a cookie that can never succeed.
        const res = isProtected
            ? NextResponse.redirect(new URL(LOGIN_PATH, origin))
            : NextResponse.next();
        return neverCached(dropCookies(res));
    };
}
