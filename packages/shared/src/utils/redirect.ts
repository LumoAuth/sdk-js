// ─── Redirects ────────────────────────────────────────────────────────
//
// A request of a server-side client holds a credential: an API key, a bearer
// token, a DPoP proof, Basic credentials, or a client secret or assertion in
// its body. `fetch` follows a redirect by itself, and on the way to another
// origin it drops only the `Authorization` header: `X-API-Key`, `DPoP` and the
// body of a 307 or 308 go along. So the SDK does not let `fetch` follow. It
// follows a redirect itself when the new address has the origin of the
// request, and it throws for a redirect to another origin.
// sdk-contract/vectors/request-address.json holds the rule.

import { LumoAuthNetworkError } from '../errors';

/** The most redirects that one request follows. */
export const MAX_REDIRECTS = 5;

const GUARD = Symbol.for('lumoauth.redirect.guard');

type GuardedFetch = typeof globalThis.fetch & { [GUARD]?: true };

const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];

/** Headers that describe a body. They are dropped when a redirect turns a request into a GET. */
const BODY_HEADERS: readonly string[] = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location'];

/**
 * Whether this code runs in a browser page. There, `redirect: 'manual'`
 * gives an answer that a script cannot read, so the browser's own handling
 * of redirects stays as it is.
 */
export function isBrowser(): boolean {
    const scope = globalThis as { window?: { document?: unknown } };
    return typeof scope.window !== 'undefined' && typeof scope.window.document !== 'undefined';
}

function addressOf(input: RequestInfo | URL): string {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return (input as { url?: string }).url ?? '';
}

function isRequest(input: RequestInfo | URL): input is Request {
    return typeof Request !== 'undefined' && input instanceof Request;
}

function withoutBodyHeaders(headers: HeadersInit | undefined): HeadersInit | undefined {
    if (!headers) return headers;
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        const copy = new Headers(headers);
        for (const name of BODY_HEADERS) copy.delete(name);
        return copy;
    }
    if (Array.isArray(headers)) return headers.filter(([name]) => !BODY_HEADERS.includes(name.toLowerCase()));
    return Object.fromEntries(Object.entries(headers).filter(([name]) => !BODY_HEADERS.includes(name.toLowerCase())));
}

function discard(response: Response): void {
    // The body of a redirect answer is not read.
    void response.body?.cancel().catch(() => undefined);
}

/**
 * A `fetch` that never follows a redirect to another origin.
 *
 * - The request goes out with `redirect: 'manual'`.
 * - A 301, 302, 303, 307 or 308 answer whose `Location` has the origin of
 *   the request is followed, at most {@link MAX_REDIRECTS} times. As `fetch`
 *   does, a POST becomes a GET without a body after 301 and 302, every
 *   method but GET and HEAD becomes a GET after 303, and 307 and 308 keep
 *   the method and the body.
 * - A `Location` with another origin throws `LumoAuthNetworkError`. The
 *   message names the two origins and nothing else of the request. No
 *   request goes to the other origin.
 * - A request whose `redirect` option the caller set to `'error'` or
 *   `'manual'` is passed on as it is.
 *
 * A `fetch` that is already wrapped is returned as it is. In a browser page
 * use the plain `fetch`: see {@link serverFetch}.
 */
export function sameOriginRedirects(fetchFn: typeof globalThis.fetch): typeof globalThis.fetch {
    if ((fetchFn as GuardedFetch)[GUARD]) return fetchFn;

    const guarded: GuardedFetch = async (input, init) => {
        const chosen = init?.redirect ?? (isRequest(input) ? input.redirect : undefined);
        if (chosen !== undefined && chosen !== 'follow') return fetchFn(input, init);

        let url = addressOf(input);
        let target: RequestInfo | URL = input;
        let method = (init?.method ?? (isRequest(input) ? input.method : 'GET')).toUpperCase();
        let next: RequestInit = { ...init, redirect: 'manual' };

        for (let followed = 0; ; followed += 1) {
            const response = await fetchFn(target, next);
            if (response.type === 'opaqueredirect') {
                throw new LumoAuthNetworkError(
                    'The request was answered with a redirect that this runtime does not show. The SDK does not follow it, because the request holds a credential.',
                );
            }
            if (!REDIRECT_STATUSES.includes(response.status)) return response;
            const location = response.headers.get('location');
            if (location === null || location === '') return response;

            let from: URL;
            let to: URL;
            try {
                from = new URL(url);
                to = new URL(location, from);
            } catch {
                discard(response);
                throw new LumoAuthNetworkError('The request was answered with a redirect to an address that is not a URL. The SDK does not follow it.');
            }
            if (to.origin !== from.origin || to.username !== '' || to.password !== '') {
                discard(response);
                // The origins only: a path or a query can hold data of the request.
                throw new LumoAuthNetworkError(
                    `The request to ${from.origin} was answered with a redirect to another origin (${to.origin}). ` +
                        'The SDK does not follow it, because the request holds a credential. ' +
                        'Check the base URL of the client: it must be the address that answers, with the right scheme and host.',
                );
            }
            if (followed >= MAX_REDIRECTS) {
                discard(response);
                throw new LumoAuthNetworkError(`The request to ${from.origin} was redirected more than ${MAX_REDIRECTS} times.`);
            }

            const toGet =
                ((response.status === 301 || response.status === 302) && method === 'POST') ||
                (response.status === 303 && method !== 'GET' && method !== 'HEAD');
            let headers: HeadersInit | undefined = next.headers ?? (isRequest(input) ? new Headers(input.headers) : undefined);
            let body: BodyInit | null | undefined = next.body;
            if (toGet) {
                method = 'GET';
                body = undefined;
                headers = withoutBodyHeaders(headers);
            } else if (
                method !== 'GET' &&
                method !== 'HEAD' &&
                ((isRequest(input) && init?.body === undefined && input.body !== null) ||
                    (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream))
            ) {
                // A body that was read once cannot be sent a second time.
                discard(response);
                throw new LumoAuthNetworkError(`The request to ${from.origin} was redirected, and its body cannot be sent a second time.`);
            }
            discard(response);
            url = to.href;
            target = url;
            next = { ...next, method, headers, body, redirect: 'manual' };
            if (isRequest(input) && next.signal === undefined) next.signal = input.signal;
        }
    };
    guarded[GUARD] = true;
    return guarded;
}

/**
 * The `fetch` of a client outside a browser page: `fetchFn` (or the global
 * `fetch`) behind {@link sameOriginRedirects}. In a browser page the result
 * is `fetchFn` itself.
 */
export function serverFetch(fetchFn?: typeof globalThis.fetch): typeof globalThis.fetch {
    const plain = fetchFn ?? globalThis.fetch.bind(globalThis);
    return isBrowser() ? plain : sameOriginRedirects(plain);
}

/** @internal Whether `fetchFn` is behind {@link sameOriginRedirects}. */
export function followsOnlySameOrigin(fetchFn: unknown): boolean {
    return typeof fetchFn === 'function' && (fetchFn as GuardedFetch)[GUARD] === true;
}

/** @internal Mark a wrapper of a guarded `fetch` as guarded, so that it is not wrapped a second time. */
export function keepRedirectGuard<T extends typeof globalThis.fetch>(wrapper: T, inner: typeof globalThis.fetch): T {
    if ((inner as GuardedFetch)[GUARD]) (wrapper as GuardedFetch)[GUARD] = true;
    return wrapper;
}
