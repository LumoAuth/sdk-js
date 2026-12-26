// ─── W3C Trace Context ────────────────────────────────────────────────
//
// The `traceparent` header on the requests of a server-side client, so that
// LumoAuth's audit entries carry the trace ID of the work that caused them.
// sdk-contract/vectors/trace-context.json holds the rules.
//
// `traceFetch()` is the one place that adds the header. The server-side
// clients (`LumoAgent`, `LumoAuthBackend`, `BackendAuthModule`) wrap their
// `fetch` with it once, and every request that they send goes through that
// `fetch`. Browser code never wraps its `fetch`, so it sends no header: a
// browser would need a CORS preflight that allows it.
//
// Isomorphic: Web Crypto for the random IDs, no `node:*`, no import of
// OpenTelemetry. The OpenTelemetry API is read through the global that the
// API package registers, and only when the application has loaded it.

import { keepRedirectGuard, sameOriginRedirects } from './redirect';

/** The name of the header. */
export const TRACEPARENT_HEADER = 'traceparent';

/**
 * A function that returns the `traceparent` of the caller's current work,
 * or nothing. It is called for each request. An invalid value is ignored.
 */
export type TraceparentProvider = () => string | null | undefined;

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/**
 * A `traceparent` value in the form that is sent (trimmed, lower case), or
 * `undefined` when the value is not valid: another shape, version `ff`, a
 * trace ID of zeros or a parent ID of zeros.
 */
function normalizeTraceparent(value: unknown): { value: string; traceId: string } | undefined {
    if (typeof value !== 'string') return undefined;
    const m = TRACEPARENT.exec(value.trim().toLowerCase());
    if (!m || m[1] === 'ff' || /^0+$/.test(m[2]) || /^0+$/.test(m[3])) return undefined;
    return { value: m[0], traceId: m[2] };
}

/** `true` when `value` is a valid W3C `traceparent` header value. */
export function isValidTraceparent(value: unknown): value is string {
    return normalizeTraceparent(value) !== undefined;
}

/** The trace ID (32 lower-case hex characters) of a `traceparent` value, or `null` when the value is not valid. */
export function traceIdOf(value: unknown): string | null {
    return normalizeTraceparent(value)?.traceId ?? null;
}

function randomHex(bytes: number): string {
    const buffer = new Uint8Array(bytes);
    for (;;) {
        globalThis.crypto.getRandomValues(buffer);
        if (buffer.some((b) => b !== 0)) break;
    }
    let out = '';
    for (const b of buffer) out += b.toString(16).padStart(2, '0');
    return out;
}

/**
 * Start a trace: a `traceparent` value with a random trace ID, a random
 * parent ID and the flags `00` (nothing records the span, so it is not
 * marked as sampled). Pass the value to several SDK calls to give their
 * audit entries one trace ID.
 */
export function newTraceparent(): string {
    return `00-${randomHex(16)}-${randomHex(8)}-00`;
}

/**
 * The `traceparent` of the current OpenTelemetry span, or `undefined`. Reads
 * the global that `@opentelemetry/api` registers; when the application has
 * not loaded that package, or no valid span is active, there is no value.
 * The value is built here (version `00`, trace ID, span ID, `01` when the
 * span is sampled), never by the configured propagator.
 */
export function traceparentFromOpenTelemetry(): string | undefined {
    try {
        const api = (globalThis as Record<symbol, unknown>)[Symbol.for('opentelemetry.js.api.1')] as
            | { context?: { active?: () => { getValue?: (key: symbol) => unknown } } }
            | undefined;
        const active = api?.context?.active?.();
        const span = active?.getValue?.(Symbol.for('OpenTelemetry Context Key SPAN')) as
            | { spanContext?: () => { traceId?: unknown; spanId?: unknown; traceFlags?: unknown } }
            | undefined;
        const ctx = span?.spanContext?.();
        if (!ctx || typeof ctx.traceId !== 'string' || typeof ctx.spanId !== 'string') return undefined;
        const sampled = typeof ctx.traceFlags === 'number' && (ctx.traceFlags & 1) === 1;
        return normalizeTraceparent(`00-${ctx.traceId}-${ctx.spanId}-${sampled ? '01' : '00'}`)?.value;
    } catch {
        return undefined;
    }
}

/**
 * The value for one request, from the first source that gives a valid one:
 * the caller's value for the call, the client's provider function, the
 * current OpenTelemetry span, a new trace.
 */
export function resolveTraceparent(callValue?: unknown, provider?: TraceparentProvider): string {
    const fromCall = normalizeTraceparent(callValue);
    if (fromCall) return fromCall.value;
    if (typeof provider === 'function') {
        let provided: unknown;
        try {
            provided = provider();
        } catch {
            provided = undefined;
        }
        const fromProvider = normalizeTraceparent(provided);
        if (fromProvider) return fromProvider.value;
    }
    return traceparentFromOpenTelemetry() ?? newTraceparent();
}

/** Options of {@link traceFetch}. */
export interface TraceFetchOptions {
    /** Returns the `traceparent` of the caller's current work. Asked before OpenTelemetry. */
    traceparentProvider?: TraceparentProvider;
    /**
     * The origin of LumoAuth (the base URL or the custom domain). When set,
     * only requests to this origin get the header: a request to another
     * server, such as the token endpoint of another authorization server,
     * gets none.
     */
    origin?: string;
}

const TRACE_SOURCE = Symbol.for('lumoauth.traceparent.source');

type TracedFetch = typeof globalThis.fetch & { [TRACE_SOURCE]?: { resolve(callValue?: unknown): string; applies(url: string): boolean } };

function hasHeader(headers: HeadersInit | undefined, name: string): boolean {
    if (!headers) return false;
    if (typeof Headers !== 'undefined' && headers instanceof Headers) return headers.has(name);
    if (Array.isArray(headers)) return headers.some(([key]) => key.toLowerCase() === name);
    return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function withHeader(headers: HeadersInit | undefined, name: string, value: string): HeadersInit {
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        const copy = new Headers(headers);
        copy.set(name, value);
        return copy;
    }
    if (Array.isArray(headers)) return [...headers, [name, value]];
    return { ...(headers ?? {}), [name]: value };
}

function requestUrl(input: RequestInfo | URL): string {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return (input as { url?: string }).url ?? '';
}

function sameOrigin(url: string, origin: string | undefined): boolean {
    if (!origin) return true;
    try {
        return new URL(url).origin === new URL(origin).origin;
    } catch {
        return false;
    }
}

function tracing(fetchFn: typeof globalThis.fetch, source: NonNullable<TracedFetch[typeof TRACE_SOURCE]>): typeof globalThis.fetch {
    const traced: TracedFetch = (input, init) => {
        const url = requestUrl(input);
        // A header that the caller set is kept as it is.
        const set =
            hasHeader(init?.headers, TRACEPARENT_HEADER) ||
            (typeof Request !== 'undefined' && input instanceof Request && input.headers.has(TRACEPARENT_HEADER));
        if (set || !source.applies(url)) return fetchFn(input, init);
        return fetchFn(input, { ...init, headers: withHeader(init?.headers, TRACEPARENT_HEADER, source.resolve()) });
    };
    traced[TRACE_SOURCE] = source;
    return keepRedirectGuard(traced, fetchFn);
}

/**
 * A `fetch` that adds `traceparent` to each request that has none. For
 * server-side clients only. The result also never follows a redirect to
 * another origin: see `sameOriginRedirects()`.
 *
 * A `fetch` that is already wrapped is returned as it is, so that the
 * modules of one client share one source. Without `fetchFn` the global
 * `fetch` is wrapped.
 */
export function traceFetch(
    fetchFn: typeof globalThis.fetch | undefined,
    options: TraceFetchOptions = {},
): typeof globalThis.fetch {
    fetchFn ??= globalThis.fetch.bind(globalThis);
    if ((fetchFn as TracedFetch)[TRACE_SOURCE]) return fetchFn;
    // The requests of a server-side client hold a credential: a redirect to
    // another origin is never followed (utils/redirect.ts).
    fetchFn = sameOriginRedirects(fetchFn);
    const provider = options.traceparentProvider;
    const origin = options.origin;
    return tracing(fetchFn, {
        resolve: (callValue) => resolveTraceparent(callValue, provider),
        applies: (url) => sameOrigin(url, origin),
    });
}

/** @internal Give a wrapper of `inner` its marks: it is not wrapped a second time, and `pinTrace()` finds its source. */
export function keepFetchMarks<T extends typeof globalThis.fetch>(wrapper: T, inner: typeof globalThis.fetch): T {
    const source = (inner as TracedFetch)[TRACE_SOURCE];
    if (source) (wrapper as TracedFetch)[TRACE_SOURCE] = source;
    return keepRedirectGuard(wrapper, inner);
}

/**
 * A `fetch` that sends one trace ID on every request: the calls of one
 * public SDK call (`approvals.require()`, `enroll()`, a retry after
 * `use_dpop_nonce`) use it. `callValue` is the caller's `traceparent` for
 * the call; when it is missing or not valid, the value comes from the
 * client's sources, once.
 *
 * A `fetch` that `traceFetch()` did not wrap is returned as it is: browser
 * code sends no `traceparent`.
 */
export function pinTrace(fetchFn: typeof globalThis.fetch, callValue?: unknown): typeof globalThis.fetch {
    const source = (fetchFn as TracedFetch)[TRACE_SOURCE];
    if (!source) return fetchFn;
    const value = source.resolve(callValue);
    return tracing(fetchFn, { resolve: () => value, applies: source.applies });
}
