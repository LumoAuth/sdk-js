// `.js`: see auth.ts.
import { NextResponse, type NextRequest } from 'next/server.js';
import { failureResponse, renewServerSession } from './refresh';
import { resolveConfig, type LumoAuthNextConfig } from './config';
import { LOGIN_PATH } from './defaults';
import { appOrigin } from './origin';
import {
    SESSION_COOKIE,
    REFRESHED_SESSION_HEADER,
    cookieOptions,
    isSessionLive,
    isTokenStale,
    seal,
    unseal,
    type ServerSession,
} from './session-cookie';

export interface MiddlewareOptions extends Partial<LumoAuthNextConfig> {
    /**
     * Paths requiring a session. Accepts globs (`/dashboard/:path*`), regexes,
     * or a predicate. Everything else is public.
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

/** Turn `/dashboard/:path*` into a RegExp. */
function toMatcher(pattern: string | RegExp): RegExp {
    if (pattern instanceof RegExp) return pattern;
    const source = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\/:path\*/g, '(?:/.*)?')
        .replace(/\*/g, '.*');
    return new RegExp(`^${source}$`);
}

/**
 * Session refresh and route protection.
 *
 * ```ts
 * // middleware.ts
 * import { lumoAuthMiddleware } from '@lumoauth/nextjs/server';
 *
 * export default lumoAuthMiddleware({ protect: ['/dashboard/:path*'] });
 * export const config = { matcher: ['/((?!_next|.*\\..*).*)'] };
 * ```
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

    return async function middleware(req: NextRequest) {
        const isProtected =
            typeof protect === 'function'
                ? protect(req)
                : protect.map(toMatcher).some((m) => m.test(req.nextUrl.pathname));

        const cfg = resolveConfig(configOverrides);
        // req.nextUrl.origin is the address Next.js listens on, which behind a
        // proxy is not the one the browser used. See appOrigin().
        const origin = appOrigin(req, cfg);
        const rawCookie = req.cookies.get(SESSION_COOKIE)?.value;
        const session = await unseal<ServerSession>(rawCookie, cfg.secret);

        // ── No live session ──────────────────────────────────────────
        if (!isSessionLive(session)) {
            if (!isProtected) {
                if (!rawCookie) return NextResponse.next();
                const res = NextResponse.next();
                res.cookies.delete(SESSION_COOKIE);
                return res;
            }
            const login = new URL(LOGIN_PATH, origin);
            login.searchParams.set('return_to', req.nextUrl.pathname + req.nextUrl.search);
            const res = NextResponse.redirect(login);
            // Drop the cookie whenever one was sent but is unusable — expired,
            // tampered with, or sealed under a rotated secret. Keying this on a
            // successfully parsed session would skip exactly the case that
            // needs clearing, and the browser would resend it forever.
            if (rawCookie) res.cookies.delete(SESSION_COOKIE);
            return res;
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
            return NextResponse.redirect(login);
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
            const sealed = await seal(renewal.session, cfg.secret);

            // Forward to the page rendering THIS request...
            const headers = new Headers(req.headers);
            headers.set(REFRESHED_SESSION_HEADER, sealed);
            const res = NextResponse.next({ request: { headers } });

            // ...and persist for the next one.
            const opts = cookieOptions(cfg.sessionMaxAge!, origin.startsWith('https:'));
            res.cookies.set(SESSION_COOKIE, sealed, opts);
            return res;
        }
        // The refresh token was rejected — revoked, rotated away, or the
        // session ended server-side. Treat it as signed out rather than
        // leaving a cookie that can never succeed.
        const res = isProtected
            ? NextResponse.redirect(new URL(LOGIN_PATH, origin))
            : NextResponse.next();
        res.cookies.delete(SESSION_COOKIE);
        return res;
    };
}
