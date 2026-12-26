// ─── Bounded answers ──────────────────────────────────────────────────
//
// The answers of LumoAuth are JSON documents of a known size. The SDK reads
// the whole body of an answer inside the request, with a limit on its size
// (counted after decompression) and on its time, so that an answer that never
// ends cannot use up the memory or hold the caller.

import { LumoAuthNetworkError } from '../errors';
import { keepFetchMarks } from './trace';

/** The largest discovery document, key set or metadata document: 1 MiB. */
export const MAX_DOCUMENT_BYTES = 1024 * 1024;
/** The largest other answer: 32 MiB. */
export const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
/** How long one request may take, its body included, when no option says otherwise. */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** How long a request for a discovery document or a key set may take, its body included. */
export const DOCUMENT_TIMEOUT_MS = 10_000;

export interface BoundedFetchOptions {
    /** The most bytes of the body. Default: {@link MAX_ANSWER_BYTES}. */
    maxBytes?: number;
    /**
     * The most milliseconds for the request and its body. `null`: no limit
     * here, because the caller's `signal` ends the request.
     */
    timeoutMs?: number | null;
}

/** The limits of a request for a discovery document, a key set or metadata. */
export const DOCUMENT_LIMITS: Readonly<BoundedFetchOptions> = { maxBytes: MAX_DOCUMENT_BYTES, timeoutMs: DOCUMENT_TIMEOUT_MS };

function originOf(input: RequestInfo | URL): string {
    try {
        return new URL(typeof input === 'string' ? input : 'href' in input ? input.href : input.url).origin;
    } catch {
        return 'the server';
    }
}

/** Read the body of an answer, at most `maxBytes` of it. */
async function readBody(body: ReadableStream<Uint8Array>, maxBytes: number, stopped: Promise<never>): Promise<Uint8Array<ArrayBuffer>> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await Promise.race([reader.read(), stopped]);
            if (done) break;
            size += value.byteLength;
            if (size > maxBytes) {
                throw new LumoAuthNetworkError(`The answer is larger than ${maxBytes} bytes. The SDK does not read it.`);
            }
            chunks.push(value);
        }
    } catch (error) {
        void reader.cancel().catch(() => undefined);
        throw error;
    }
    const whole = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
        whole.set(chunk, at);
        at += chunk.byteLength;
    }
    return whole;
}

/**
 * A `fetch` whose answer is complete when it returns: the body was read,
 * with the limits of `options`. For requests whose answer the SDK reads
 * itself; an answer that goes to the application as it is (a delegated
 * request, `authorizedFetch()`) does not use it.
 *
 * An error answer (status 400 and above) whose body cannot be read keeps its
 * status and gets an empty body. Every other failure is thrown: the caller's
 * abort reason, or `LumoAuthNetworkError` for a timeout and for a body that
 * is too large.
 */
export function boundedFetch(fetchFn: typeof globalThis.fetch, options: BoundedFetchOptions = {}): typeof globalThis.fetch {
    const maxBytes = options.maxBytes ?? MAX_ANSWER_BYTES;
    const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;

    const bounded: typeof globalThis.fetch = async (input, init) => {
        const caller = init?.signal ?? (typeof input === 'object' && 'signal' in input ? input.signal : undefined);
        const controller = new AbortController();
        let stop: (reason: unknown) => void = () => undefined;
        const stopped = new Promise<never>((_, reject) => {
            stop = reject;
        });
        stopped.catch(() => undefined);
        const end = (reason: unknown): void => {
            stop(reason);
            controller.abort(reason);
        };
        const onAbort = (): void => end(caller?.reason);
        const timer =
            timeoutMs === null
                ? undefined
                : setTimeout(() => end(new LumoAuthNetworkError(`The request to ${originOf(input)} timed out after ${timeoutMs}ms.`)), timeoutMs);
        try {
            if (caller?.aborted) onAbort();
            else caller?.addEventListener('abort', onAbort, { once: true });

            const response = await Promise.race([fetchFn(input, { ...init, signal: controller.signal }), stopped]);
            const body = response.body as ReadableStream<Uint8Array> | null | undefined;
            // No body (204, a redirect answer), or a `fetch` that gives an answer of its own kind.
            if (!body || typeof body.getReader !== 'function') return response;

            let bytes: Uint8Array<ArrayBuffer> | null;
            try {
                bytes = await readBody(body, maxBytes, stopped);
            } catch (error) {
                if (response.ok || caller?.aborted) throw error;
                bytes = null;
            }
            // These statuses have no body, and `Response` refuses one.
            if ([204, 205, 304].includes(response.status)) bytes = null;
            const copy = new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
            Object.defineProperty(copy, 'url', { value: response.url, configurable: true });
            return copy;
        } finally {
            clearTimeout(timer);
            caller?.removeEventListener('abort', onAbort);
        }
    };
    return keepFetchMarks(bounded, fetchFn);
}
