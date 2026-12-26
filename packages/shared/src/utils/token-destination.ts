import { LumoAuthValidationError } from '../errors';

/** The hosts that may be addressed with `http://`. */
export const LOOPBACK_HOSTS = /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

/** Options of a call that sends a token of the SDK to an address of the caller. */
export interface TokenDestinationOptions {
    /**
     * Other origins that may get the token, such as
     * `['https://api.example.com']`. Without it, the token goes to LumoAuth
     * only. An entry is an exact origin without a path: `https`, or `http` on
     * a loopback host. Write the list in your code, and never build it from
     * the address of the call.
     */
    allowedOrigins?: readonly string[];
}

/** `fetch` options, and the origins that may get the token. */
export interface TokenRequestInit extends RequestInit, TokenDestinationOptions {}

function listedOrigin(entry: unknown): string {
    // Only scheme, host and port: no path, query, user information or wildcard.
    if (typeof entry === 'string' && /^https?:\/\/[^/?#@\\*\s]+$/i.test(entry)) {
        try {
            const url = new URL(entry);
            if (url.protocol === 'https:' || LOOPBACK_HOSTS.test(url.hostname)) return url.origin;
        } catch {
            // The error below says what is wrong.
        }
    }
    throw new LumoAuthValidationError(
        'allowedOrigins must be a list of origins such as https://api.example.com, without a path (http only for a loopback host).',
        [{ field: 'allowedOrigins' }],
    );
}

/**
 * The full URL of a request that carries a token that the SDK holds. The
 * address often comes from a model or from the result of a tool, so an origin
 * that is neither LumoAuth's nor listed is refused before anything is sent.
 *
 * @throws {LumoAuthValidationError} for such an address, and for a list that is not valid.
 */
export function tokenDestination(address: string | URL, baseUrl: string, allowedOrigins?: readonly string[]): string {
    if (allowedOrigins !== undefined && !Array.isArray(allowedOrigins)) listedOrigin(undefined);
    const origins = (allowedOrigins ?? []).map(listedOrigin);
    let url: URL;
    try {
        url = new URL(String(address));
    } catch {
        throw new LumoAuthValidationError('A request with an access token needs a full https:// URL.', [{ field: 'url' }]);
    }
    const web = url.protocol === 'https:' || url.protocol === 'http:';
    if (web && url.username === '' && url.password === '' && (url.origin === new URL(baseUrl).origin || origins.includes(url.origin))) {
        return url.href;
    }
    throw new LumoAuthValidationError(
        'This request has an address outside LumoAuth, so it was not sent: it would carry an access token. ' +
            'List the origin in allowedOrigins when this API may get the token.',
        [{ field: 'allowedOrigins' }],
    );
}
