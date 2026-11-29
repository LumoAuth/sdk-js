import { LumoAuthConfigError } from '../errors';

/**
 * The sign-out rule for an app's own sign-out route (the routes that
 * `@lumoauth/express` and `@lumoauth/nextjs` create).
 *
 * The app holds the ID token, so its sign-out route ends the LumoAuth
 * session without asking. Another site could link to it, so a GET signs out
 * at once only when the browser says the request is not cross-site; any
 * other GET gets a confirmation page with a button that POSTs to the same
 * address. A POST signs out only from the app's own origin.
 *
 * - `'sign-out'`: sign out now.
 * - `'confirm'`: answer with {@link signOutConfirmationPage}; change nothing.
 * - `'refuse'`: answer 403; change nothing.
 */
export type SignOutDecision = 'sign-out' | 'confirm' | 'refuse';

/** The parts of a sign-out request that {@link signOutDecision} looks at. */
export interface SignOutRequest {
    /** The HTTP method. HEAD counts as GET. */
    method: string;
    /** The `Sec-Fetch-Site` request header, when there is one. */
    fetchSite?: string | null;
    /** The `Origin` request header, when there is one. */
    origin?: string | null;
    /**
     * The app's own origins, as the server sees them (`https://app.example.com`).
     * `undefined` when the request names no host.
     */
    appOrigin?: string | readonly (string | undefined)[];
    /** Other origins that may POST a sign-out, from {@link signOutAllowedOrigins}. Default: none. */
    allowedOrigins?: readonly string[];
}

/**
 * Decide what a sign-out route does with a request.
 *
 * - GET (and HEAD): sign out when `Sec-Fetch-Site` is `same-origin` or
 *   `none` (an address typed in, a bookmark). `cross-site`, `same-site` or
 *   no header: the confirmation page.
 * - POST: sign out when `Origin` is the app's origin (or a listed one), or,
 *   when `Origin` is missing or `null`, when `Sec-Fetch-Site` is
 *   `same-origin` (a page with `Referrer-Policy: no-referrer` sends `Origin:
 *   null` on its own form; a page cannot forge `Sec-Fetch-Site`). Anything
 *   else is refused.
 * - Any other method is refused.
 */
export function signOutDecision(request: SignOutRequest): SignOutDecision {
    const method = request.method.toUpperCase();
    const site = request.fetchSite?.trim().toLowerCase();
    if (method === 'GET' || method === 'HEAD') {
        return site === 'same-origin' || site === 'none' ? 'sign-out' : 'confirm';
    }
    if (method !== 'POST') return 'refuse';
    const origin = request.origin?.trim();
    if (!origin || origin === 'null') return site === 'same-origin' ? 'sign-out' : 'refuse';
    const sender = originOf(origin);
    if (!sender) return 'refuse';
    const own = (Array.isArray(request.appOrigin) ? request.appOrigin : [request.appOrigin])
        .map((o) => (o ? originOf(o) : undefined))
        .filter(Boolean);
    return own.includes(sender) || (request.allowedOrigins ?? []).includes(sender) ? 'sign-out' : 'refuse';
}

/**
 * Check a list of other origins that may POST a sign-out, and normalise it
 * (lower-case host, no default port, no trailing slash). Each entry must be
 * an `http` or `https` origin without a path, query or wildcard. `undefined`
 * gives an empty list.
 */
export function signOutAllowedOrigins(list: readonly string[] | undefined, option: string): string[] {
    if (list === undefined) return [];
    if (!Array.isArray(list)) {
        throw new LumoAuthConfigError(`${option} must be a list of origins, for example ['https://portal.example.com'].`);
    }
    return list.map((entry) => {
        const origin = typeof entry === 'string' ? originOf(entry) : undefined;
        let path = '';
        try {
            const url = new URL(String(entry));
            path = url.pathname + url.search + url.hash;
        } catch {
            // originOf() already said no.
        }
        if (!origin || (path !== '' && path !== '/')) {
            throw new LumoAuthConfigError(
                `${option}: '${String(entry)}' is not an origin. Give the scheme and host only, for example 'https://portal.example.com'.`,
            );
        }
        return origin;
    });
}

/** The page that a sign-out route sends instead of signing out (see {@link signOutDecision}). */
export interface SignOutConfirmationPage {
    status: 200;
    headers: Record<string, string>;
    body: string;
}

/**
 * The confirmation page: one sentence and a button that POSTs to the address
 * of the page (so a query such as `return_to` is kept). It is never cached,
 * may not be framed (so another site cannot trick a click on the button),
 * and runs no script.
 */
export function signOutConfirmationPage(): SignOutConfirmationPage {
    return {
        status: 200,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            // No form-action: the POST answers with a redirect to LumoAuth's end-session endpoint.
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'same-origin',
        },
        body: CONFIRMATION_PAGE,
    };
}

const CONFIRMATION_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Sign out</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 16px/1.5 system-ui, sans-serif; background: Canvas; color: CanvasText; }
main { padding: 24px; text-align: center; }
button { font: inherit; padding: 8px 20px; border-radius: 6px; border: 1px solid currentColor; background: CanvasText; color: Canvas; cursor: pointer; }
</style>
</head>
<body>
<main>
<p>Do you want to sign out?</p>
<form method="post"><button type="submit">Sign out</button></form>
</main>
</body>
</html>
`;

/** `scheme://host[:port]` of an http(s) URL, normalised; `undefined` for anything else. */
function originOf(value: string): string | undefined {
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
        if (url.username || url.password) return undefined;
        return url.origin;
    } catch {
        return undefined;
    }
}
