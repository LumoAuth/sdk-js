import { serverFetch } from './redirect';
import { INSPECT, debugText } from './debug';
import {
    LumoAuthError,
    LumoAuthApiError,
    LumoAuthAuthenticationError,
    LumoAuthPermissionDeniedError,
    LumoAuthNotFoundError,
    LumoAuthRateLimitError,
    LumoAuthNetworkError,
    LumoAuthConfigError,
    LumoAuthValidationError,
    errorFromBodyCode,
    retryAfterSeconds,
} from '../errors';
import { sha256HexOfText } from './tool-calls';
import { LumoAuthAddress, type RouteName } from '../routes';
import { fetchWithDpop, type DpopProofProvider } from './dpop';
import { pinTrace, traceFetch, type TraceparentProvider } from './trace';
import { boundedFetch } from './bounded-fetch';
import { assertCredential } from './credential';

// ─── Types ────────────────────────────────────────────────────────────

/** A credential value, or a function that returns one per request. */
export type CredentialSource = string | (() => string | undefined | null | Promise<string | undefined | null>);

/** Prefix of an organization API key. */
export const ORGANIZATION_API_KEY_PREFIX = 'lmk_';

export interface HttpClientConfig {
    /** The LumoAuth host. Required unless `customDomain` is set. */
    baseUrl?: string;
    /**
     * The organization's custom domain, for example `auth.acme.com`. When
     * set, every request goes to it, `baseUrl` is not used, and no path
     * carries the `/orgs/{orgId}` segment.
     */
    customDomain?: string;
    /**
     * The organization slug of the client. The transport never adds it to a
     * path. It is used for one thing: on a custom domain, a path that the
     * caller wrote with this organization's `/orgs/…` segment loses it.
     */
    orgId?: string;
    /**
     * Bearer credential: a user access token, a machine access token or an
     * agent credential (`agk_…`). A value that starts with `lmk_` is an
     * organization API key; it is sent in `X-API-Key` instead, because
     * LumoAuth does not accept API keys as bearer tokens.
     */
    token?: CredentialSource;
    /**
     * Organization API key (`lmk_…`), sent in the `X-API-Key` header. When a
     * `token` is also configured and returns a value, the bearer token is
     * sent instead and the API key is not.
     */
    apiKey?: CredentialSource;
    /** Default timeout in milliseconds, for the request and the body of its answer (30 000 ms). */
    timeout?: number;
    /** Custom fetch implementation (defaults to global `fetch`). */
    fetch?: typeof globalThis.fetch;
    /** Additional default headers merged into every request. */
    headers?: Record<string, string>;
    /**
     * DPoP proof signer (RFC 9449). When set, the bearer `token` is treated
     * as DPoP-bound: it travels as `Authorization: DPoP <token>` with a
     * `DPoP` proof that carries `ath`, and a `use_dpop_nonce` answer is
     * retried once. Set it when the token was obtained with the same signer.
     */
    dpop?: DpopProofProvider;
    /**
     * HTTP Basic credentials (RFC 7617) for endpoints that authenticate a
     * confidential application with its client id and client secret. The
     * header is `Authorization: Basic base64(username ":" password)` with the
     * raw values, encoded as UTF-8.
     *
     * When set, it is the only credential of every request: `token`, `apiKey`
     * and `dpop` are not used, an `Authorization`, `X-API-Key` or `DPoP`
     * entry of `headers` is dropped, and a redirect is an error, so that the
     * credentials never follow one.
     */
    basic?: { username: string; password: string };
    /**
     * Send a W3C `traceparent` header with every request, for server-side
     * clients: `true`, or a function that returns the `traceparent` of the
     * caller's current work. Without a function (and when it returns nothing
     * valid) the value is the current OpenTelemetry span, else a new trace.
     * Leave it out in browser code. A `fetch` that `traceFetch()` wrapped
     * already sends the header.
     */
    traceparent?: boolean | TraceparentProvider;
}

/** Per-request options of {@link HttpClient.post}. */
export interface HttpRequestOptions {
    /**
     * The only success status that the endpoint documents. Another 2xx
     * status throws a `LumoAuthError`, so that it is never read as a result.
     */
    expectStatus?: number;
    /**
     * Send the request with no credential: no `Authorization`, no API key
     * and no DPoP proof, also when the client holds one. For the routes
     * that LumoAuth serves without a credential, such as agent enrollment.
     */
    anonymous?: boolean;
    /**
     * A token that is the only credential of this one request, sent as
     * `Authorization: Bearer <token>`. The client's own credential, its API
     * key and its DPoP proof stay out of the request. For a call that
     * presents a token of another party, such as a JIT token at
     * `jit.redeem`. The request goes to LumoAuth's own origin like every
     * other request of the client.
     */
    bearer?: string;
    /**
     * @internal The credential of this one request, read before with
     * {@link HttpClient.resolveCredential}. The request then carries
     * exactly the credential whose digest the caller holds, also when the
     * client's credential is a function that returns a new value per call.
     */
    credential?: ResolvedCredential;
}

/**
 * @internal A credential that was read once, for one request. `digest` is
 * the SHA-256 of what the request carries, in lower-case hex, and `scope`
 * names the address of LumoAuth and the organization of the client. The
 * credential itself is not a member: no text form of this object shows it.
 */
export interface ResolvedCredential {
    readonly digest: string;
    readonly scope: string;
}

/** @internal The issue code of the validation error for a complete 2xx answer whose body is not JSON. */
export const NOT_JSON = 'not_json';

type CredentialOfRequest ={ headers: Record<string, string>; dpopToken?: string };

/** The credential behind each {@link ResolvedCredential}, and the client that read it. */
const RESOLVED = new WeakMap<ResolvedCredential, { credential: CredentialOfRequest; headers: Record<string, string> | undefined }>();

interface RequestOptions extends HttpRequestOptions {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    body?: unknown;
    signal?: AbortSignal;
    headers?: Record<string, string>;
}

/** Header names that carry a credential. Compared in lower case. */
const CREDENTIAL_HEADERS = ['authorization', 'x-api-key', 'dpop'];

function withoutCredentialHeaders(headers: Record<string, string> | undefined): Record<string, string> {
    const kept: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers ?? {})) {
        if (!CREDENTIAL_HEADERS.includes(name.toLowerCase())) kept[name] = value;
    }
    return kept;
}

/** `Basic base64(username ":" password)`, UTF-8, without `Buffer` (isomorphic). */
export function basicAuthorization(username: string, password: string): string {
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(`${username}${password}`)) {
        throw new LumoAuthConfigError(
            'The client ID or the client secret holds a control character. Remove it, for example a line break at the end of a file.',
        );
    }
    const bytes = new TextEncoder().encode(`${username}:${password}`);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return `Basic ${btoa(binary)}`;
}

// ─── HTTP Client ──────────────────────────────────────────────────────

/**
 * Thin HTTP transport layer used internally by every SDK module.
 * Framework-agnostic — works with any `fetch`-compatible runtime.
 */
export class HttpClient {
    /**
     * Where the organization is served. The modules ask it for the path of
     * each route, so the choice between the platform form and the custom
     * domain form is made in one place.
     */
    readonly address: LumoAuthAddress;
    private baseUrl: string;
    private tokenProvider: () => string | undefined | null | Promise<string | undefined | null>;
    private apiKeyProvider: () => string | undefined | null | Promise<string | undefined | null>;
    private timeout: number;
    private fetchFn: typeof globalThis.fetch;
    private defaultHeaders: Record<string, string>;
    private dpop: DpopProofProvider | undefined;
    private basic: string | undefined;

    constructor(config: HttpClientConfig) {
        // Normalise trailing slash; a custom domain wins over the base URL.
        this.address = new LumoAuthAddress(config).required();
        this.baseUrl = this.address.baseUrl;
        this.timeout = config.timeout ?? 30_000;
        // Outside a browser page, a redirect to another origin is an error:
        // `fetch` would take `X-API-Key` and `DPoP` along.
        // The timer of `send()` covers the body, because the body is read here.
        this.fetchFn = boundedFetch(serverFetch(config.fetch), { timeoutMs: null });
        if (config.traceparent) {
            this.fetchFn = traceFetch(this.fetchFn, {
                traceparentProvider: typeof config.traceparent === 'function' ? config.traceparent : undefined,
                origin: this.baseUrl,
            });
        }
        this.defaultHeaders = config.headers ?? {};
        this.dpop = config.dpop;
        if (config.basic) {
            this.basic = basicAuthorization(config.basic.username, config.basic.password);
            this.dpop = undefined;
        }

        // Normalise both credentials to provider functions
        // A value that no header can carry is an error now; a function is checked per request.
        if (typeof config.token !== 'function') assertCredential(config.token, 'token');
        if (typeof config.apiKey !== 'function') assertCredential(config.apiKey, 'apiKey');
        this.tokenProvider = HttpClient.provider(config.token);
        this.apiKeyProvider = HttpClient.provider(config.apiKey);
    }

    /** What `JSON.stringify()` and `console.log()` show: public values, and never a secret, a key or a token. */
    toJSON(): Record<string, unknown> {
        return {
            baseUrl: this.baseUrl,
            orgId: this.address.orgId,
            authentication: this.basic ? 'basic' : 'token',
            dpop: this.dpop !== undefined,
        };
    }

    /** @internal */
    [INSPECT](): string {
        return debugText('HttpClient', this.toJSON());
    }

    private static provider(
        source: CredentialSource | undefined,
    ): () => string | undefined | null | Promise<string | undefined | null> {
        if (typeof source === 'function') return source;
        return () => source;
    }

    /**
     * The credential for one request. A bearer token wins over an API key;
     * an `lmk_` value always travels in `X-API-Key`. A DPoP-bound access
     * token (a `dpop` signer is configured) is returned as `dpopToken`, so
     * the request can carry the `DPoP` scheme and a proof.
     *
     * A token that is an empty string is an error. Only a token that is
     * missing (`undefined` or `null`) leaves the request to the API key.
     */
    private async credential(): Promise<{ headers: Record<string, string>; dpopToken?: string }> {
        if (this.basic) {
            return { headers: { Authorization: this.basic } };
        }
        const token = await this.tokenProvider();
        assertCredential(token, 'token');
        if (token) {
            if (token.startsWith(ORGANIZATION_API_KEY_PREFIX)) {
                return { headers: { 'X-API-Key': token } };
            }
            if (this.dpop) {
                return { headers: {}, dpopToken: token };
            }
            return { headers: { Authorization: `Bearer ${token}` } };
        }
        const apiKey = token === '' ? undefined : await this.apiKeyProvider();
        assertCredential(apiKey, 'apiKey');
        if (apiKey) {
            return { headers: { 'X-API-Key': apiKey } };
        }
        throw new LumoAuthAuthenticationError('No access token or API key provided.');
    }

    /**
     * @internal Read the credential of the next request once, and return a
     * handle with the SHA-256 of what that request carries. Pass the handle
     * as `credential` in the request options: the request then carries this
     * credential and no later value of a credential function.
     *
     * The digest covers every value of the request that says who asks: the
     * `Authorization` and `X-API-Key` headers (also from the default headers
     * of the client), a `Cookie` default header, and a DPoP-bound token.
     */
    async resolveCredential(): Promise<ResolvedCredential> {
        const credential = await this.credential();
        const carried: Array<[string, string]> = [];
        const sent = this.basic
            ? credential.headers
            : { ...credential.headers, ...this.defaultHeaders };
        for (const [name, value] of Object.entries(sent)) {
            const lower = name.toLowerCase();
            if (lower === 'authorization' || lower === 'x-api-key' || lower === 'cookie') carried.push([lower, String(value)]);
        }
        if (credential.dpopToken !== undefined) carried.push(['dpop-token', credential.dpopToken]);
        carried.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        const handle: ResolvedCredential = Object.freeze({
            digest: sha256HexOfText(JSON.stringify(carried)),
            scope: JSON.stringify([this.baseUrl, this.address.orgId ?? null]),
        });
        RESOLVED.set(handle, { credential, headers: this.defaultHeaders });
        return handle;
    }

    // ── Public helpers ──────────────────────────────────────────────────

    /** `true` when the requests go to the organization's custom domain. */
    get isCustomDomain(): boolean {
        return this.address.isCustomDomain;
    }

    /**
     * The path of a registry route for this client: with the
     * `/orgs/{orgId}` segment on the platform host, without it on a custom
     * domain (where `orgId` is not needed).
     */
    path(route: RouteName, params: Record<string, string | number> = {}): string {
        return this.address.path(route, params);
    }

    /**
     * This client with one trace ID for every request that is made through
     * the result: the requests of one public call (create and polls) share
     * it. `traceparent` is the caller's value for the call; when it is
     * missing or not valid, the value comes from the client's sources. A
     * client that sends no `traceparent` (browser code) is returned as it is.
     */
    traced(traceparent?: unknown): HttpClient {
        const pinned = pinTrace(this.fetchFn, traceparent);
        if (pinned === this.fetchFn) return this;
        const copy = Object.create(this) as HttpClient;
        copy.fetchFn = pinned;
        return copy;
    }

    async get<T>(path: string, signal?: AbortSignal): Promise<T> {
        return this.request<T>({ method: 'GET', path, signal });
    }

    async post<T>(
        path: string,
        body?: unknown,
        signal?: AbortSignal,
        headers?: Record<string, string>,
        options?: HttpRequestOptions,
    ): Promise<T> {
        return this.request<T>({ method: 'POST', path, body, signal, headers, ...options });
    }

    /**
     * POST and return the answer with its HTTP status, for an endpoint
     * whose success statuses mean different things (201 and 202 of
     * `approvals.create`).
     */
    async postWithStatus<T>(
        path: string,
        body?: unknown,
        signal?: AbortSignal,
        headers?: Record<string, string>,
        options?: HttpRequestOptions,
    ): Promise<{ status: number; data: T }> {
        return this.send<T>({ method: 'POST', path, body, signal, headers, ...options });
    }

    async put<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
        return this.request<T>({ method: 'PUT', path, body, signal });
    }

    async delete<T>(path: string, signal?: AbortSignal): Promise<T> {
        return this.request<T>({ method: 'DELETE', path, signal });
    }

    // ── Core request ────────────────────────────────────────────────────

    private async request<T>(opts: RequestOptions): Promise<T> {
        return (await this.send<T>(opts)).data;
    }

    private async send<T>(opts: RequestOptions): Promise<{ status: number; data: T }> {
        // A token of this one request replaces the client's own credential:
        // the two never travel together.
        const bearer = opts.bearer;
        if (bearer !== undefined) {
            if (typeof bearer !== 'string' || bearer.trim() === '') {
                throw new LumoAuthValidationError('The token of this request is empty.', [{ field: 'bearer' }]);
            }
            assertCredential(bearer, 'The token of this request');
        }
        const anonymous = opts.anonymous === true || bearer !== undefined;
        // A path from `path()` is already in the right form. A path that the
        // caller wrote with its own organization's segment is fixed here.
        // Checked before the credential is read: this client sends its
        // credential to LumoAuth's own origin and to no other.
        const url = this.address.requestUrl(opts.path);
        let resolved: CredentialOfRequest | undefined;
        if (opts.credential !== undefined && !anonymous) {
            const known = RESOLVED.get(opts.credential);
            // Only a handle of this client is used: its digest was made with this client's headers.
            if (!known || known.headers !== this.defaultHeaders) {
                throw new LumoAuthConfigError('The credential of this request was not read by this client.');
            }
            resolved = known.credential;
        }
        const credential: CredentialOfRequest = anonymous
            ? { headers: bearer !== undefined ? { Authorization: `Bearer ${bearer}` } : {} }
            : resolved ?? (await this.credential());

        // Create an abort controller for timeout
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.timeout);

        // If the caller also passed a signal, link them
        if (opts.signal) {
            opts.signal.addEventListener('abort', () => controller.abort());
        }

        // With Basic credentials, no other credential header may travel
        // next to them, whatever the caller configured.
        const headers: Record<string, string> = anonymous
            ? {
                  'Content-Type': 'application/json',
                  Accept: 'application/json',
                  ...withoutCredentialHeaders(this.defaultHeaders),
                  ...withoutCredentialHeaders(opts.headers),
                  ...credential.headers,
              }
            : this.basic
            ? {
                  'Content-Type': 'application/json',
                  Accept: 'application/json',
                  ...withoutCredentialHeaders(this.defaultHeaders),
                  ...withoutCredentialHeaders(opts.headers),
                  ...credential.headers,
              }
            : {
                  ...credential.headers,
                  'Content-Type': 'application/json',
                  Accept: 'application/json',
                  ...this.defaultHeaders,
                  ...opts.headers,
              };

        try {
            const init: RequestInit = {
                method: opts.method,
                headers,
                body: opts.body != null ? JSON.stringify(opts.body) : undefined,
                signal: controller.signal,
            };
            if (this.basic && !anonymous) {
                init.redirect = 'error';
            }
            const response =
                this.dpop && credential.dpopToken
                    ? await fetchWithDpop(this.fetchFn, url, init, this.dpop, { accessToken: credential.dpopToken })
                    : await this.fetchFn(url, init);

            clearTimeout(timeoutId);

            if (!response.ok) {
                const text = await response.text().catch(() => '');
                let parsedBody: unknown;
                try {
                    parsedBody = JSON.parse(text);
                } catch {
                    parsedBody = text;
                }

                const errorMessage =
                    refusalMessage(parsedBody) ?? `LumoAuth API error: ${response.status} ${response.statusText}`;

                // A body code of the contract's `body_code_map` wins over the
                // status (429 `budget_exceeded` is the budget error).
                const byBodyCode = errorFromBodyCode(
                    response.status,
                    parsedBody,
                    errorMessage,
                    retryAfterSeconds(response.headers),
                );
                if (byBodyCode) throw byBodyCode;

                // Map well-known statuses to the typed error taxonomy.
                switch (response.status) {
                    case 401: {
                        // LumoAuth's own sentence says why, for example that the
                        // token was issued for another API. Without one, the
                        // class's default message is used.
                        const why =
                            typeof parsedBody === 'object' && parsedBody !== null
                                ? (parsedBody as Record<string, unknown>).error_description
                                : undefined;
                        throw new LumoAuthAuthenticationError(typeof why === 'string' && why !== '' ? why : undefined, parsedBody);
                    }
                    case 403:
                        throw new LumoAuthPermissionDeniedError(errorMessage, parsedBody);
                    case 404:
                        throw new LumoAuthNotFoundError(errorMessage, parsedBody);
                    case 429:
                        throw new LumoAuthRateLimitError(errorMessage, retryAfterSeconds(response.headers), parsedBody);
                }

                const errorCode =
                    typeof parsedBody === 'object' && parsedBody !== null && 'code' in parsedBody
                        ? String((parsedBody as Record<string, unknown>).code)
                        : 'API_ERROR';

                throw new LumoAuthApiError(
                    errorMessage,
                    errorCode,
                    response.status,
                    parsedBody,
                    response.status >= 500 ? retryAfterSeconds(response.headers) : undefined,
                );
            }

            if (opts.expectStatus !== undefined && response.status !== opts.expectStatus) {
                throw new LumoAuthError(
                    `LumoAuth answered ${opts.path} with status ${response.status}; the SDK reads only status ${opts.expectStatus}.`,
                    'LUMOAUTH_ERROR',
                );
            }

            // Some endpoints may return 204 No Content
            if (response.status === 204) {
                return { status: 204, data: undefined as T };
            }

            // Read the whole body first: a connection that ends here is a
            // network error, and a complete body that is not JSON is an
            // answer that cannot be read (the caller of an application then
            // gets 502, not 503).
            const text = await response.text();
            try {
                return { status: response.status, data: JSON.parse(text) as T };
            } catch {
                throw new LumoAuthValidationError(
                    `LumoAuth answered ${opts.path} with status ${response.status} and a body that is not JSON.`,
                    [{ code: NOT_JSON, path: [] }],
                );
            }
        } catch (error) {
            clearTimeout(timeoutId);

            // Re-throw SDK errors as-is
            if (error instanceof LumoAuthError) {
                throw error;
            }

            // Wrap fetch / network errors
            if (error instanceof DOMException && error.name === 'AbortError') {
                throw new LumoAuthNetworkError(
                    `Request to ${opts.path} timed out after ${this.timeout}ms`,
                    error
                );
            }

            throw new LumoAuthNetworkError(
                `Network request to ${opts.path} failed: ${error instanceof Error ? error.message : String(error)}`,
                error
            );
        }
    }
}

/**
 * The message of an error answer: the server's `error` code, then the
 * server's own sentence about the reason when the body has one, for example
 * `insufficient_scope: The token does not hold the scope agents:ask.`
 */
function refusalMessage(body: unknown): string | undefined {
    if (typeof body !== 'object' || body === null) return undefined;
    const answer = body as Record<string, unknown>;
    const why = [answer.error_description, answer.message, answer.detail].find(
        (value): value is string => typeof value === 'string' && value !== '',
    );
    if (!('error' in answer)) return why;
    const code = String(answer.error);
    return why === undefined || why === code ? code : `${code}: ${why}`;
}
