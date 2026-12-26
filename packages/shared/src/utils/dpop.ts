/**
 * RFC 9449 DPoP transport helpers.
 *
 * This file holds the parts of DPoP that need no cryptography, so they can
 * live in the isomorphic core: the provider interface a proof signer
 * implements, the `Authorization` + `DPoP` header pair for a request, and a
 * `fetch` wrapper that retries once with a server-provided nonce
 * (`use_dpop_nonce`) and remembers the latest `DPoP-Nonce` per origin.
 *
 * Signers: `WebCryptoDpopSigner` (./dpop-signer, Web Crypto, also for edge
 * runtimes) and `DpopProofSigner` of `@lumoauth/agent` (`node:crypto`).
 */

import { serverFetch } from './redirect';
import { LumoAuthConfigError } from '../errors';
import { pinTrace } from './trace';
import { assertCredential } from './credential';

/** Input for one DPoP proof. */
export interface DpopProofRequest {
    /** HTTP method of the request the proof covers (`htm`). Any case. */
    method: string;
    /**
     * Full URL of the request. The proof carries it as `htu` without the
     * query string and fragment.
     */
    url: string;
    /**
     * The access token the proof accompanies on a resource request. When set,
     * the proof carries `ath = base64url(SHA-256(accessToken))`. Leave it out
     * on token-endpoint requests.
     */
    accessToken?: string;
    /**
     * A server-provided nonce (`DPoP-Nonce`). When omitted, a provider that
     * remembers nonces uses the latest one it saw for the URL's origin.
     */
    nonce?: string;
}

/**
 * Something that can sign DPoP proofs. `DpopProofSigner` in
 * `@lumoauth/agent` implements it; a custom implementation can wrap an HSM
 * or a Web Crypto key.
 */
export interface DpopProofProvider {
    /** Create one proof JWT (compact serialization). */
    createProof(input: DpopProofRequest): string | Promise<string>;
    /**
     * Remember the latest server-provided nonce for the origin of `url`, so
     * following proofs to that origin carry it. Optional: a provider without
     * nonce memory still works, the SDK then retries each `use_dpop_nonce`
     * answer with the nonce it was given.
     */
    setNonce?(url: string, nonce: string): void;
}

/** The authorization scheme of a DPoP-bound access token (RFC 9449 §7.1). */
export const DPOP_SCHEME = 'DPoP';

/** The response header that carries a server-provided nonce. */
export const DPOP_NONCE_HEADER = 'DPoP-Nonce';

/** The OAuth error code that asks the client to retry with a nonce. */
export const USE_DPOP_NONCE = 'use_dpop_nonce';

export interface DpopHeadersInput extends DpopProofRequest {
    /**
     * `token_type` the token endpoint returned. Anything other than `DPoP`
     * (case-insensitive) is presented with the `Bearer` scheme and without a
     * proof. Default: `DPoP`.
     */
    tokenType?: string | null;
}

/**
 * The `Authorization` and `DPoP` headers for a resource request.
 *
 * With a DPoP-bound token (`tokenType` `DPoP`, the default) the result is
 * `{ Authorization: 'DPoP <token>', DPoP: '<proof with ath>' }`. With a
 * Bearer token the result is `{ Authorization: 'Bearer <token>' }`, because a
 * proof would not bind anything.
 */
export async function buildDpopHeaders(
    provider: DpopProofProvider,
    input: DpopHeadersInput,
): Promise<Record<string, string>> {
    const { tokenType, ...proofInput } = input;
    if (!proofInput.accessToken) {
        throw new Error('buildDpopHeaders needs an accessToken');
    }
    assertCredential(proofInput.accessToken, 'accessToken');
    if (tokenType != null && tokenType.toLowerCase() !== DPOP_SCHEME.toLowerCase()) {
        return { Authorization: `Bearer ${proofInput.accessToken}` };
    }
    const proof = await provider.createProof(proofInput);
    return { Authorization: `${DPOP_SCHEME} ${proofInput.accessToken}`, DPoP: proof };
}

export interface FetchWithDpopOptions {
    /**
     * The access token to present with the `DPoP` scheme. Leave it out on
     * token-endpoint requests, where the proof carries no `ath` and the
     * request authenticates with the client's own credential.
     */
    accessToken?: string;
}

/**
 * The request of {@link fetchWithDpop}: a `RequestInit`, or a function that
 * builds it for each attempt (for a body with a single-use credential).
 */
export type DpopRequestInit = RequestInit | ((attempt: number) => RequestInit | Promise<RequestInit>);

/**
 * `fetch` with a DPoP proof.
 *
 * Adds the `DPoP` header (and `Authorization: DPoP <token>` when
 * `accessToken` is given, which replaces any `Authorization` of `init`).
 * Without `accessToken`, an HTTP Basic `Authorization` of `init` (client
 * authentication at the token endpoint) is kept; any other scheme is
 * dropped. Reads `DPoP-Nonce` from every response and hands
 * it to `provider.setNonce`. When the server asks for a nonce, with a 400
 * body `{"error":"use_dpop_nonce"}` (token endpoint) or a 401 whose
 * `WWW-Authenticate` names `use_dpop_nonce` (resource server), the request
 * is sent once more with that nonce in the proof.
 *
 * A plain `init.body` is sent again on the retry, so pass a string, a
 * `URLSearchParams` or another re-usable body, not a stream. When the body
 * carries a single-use credential (a client assertion, an attestation
 * proof), pass `init` as a function: it is called for every attempt
 * (`attempt` 0, then 1), so the retry signs a new one. The server uses up
 * the credential's `jti` on the first attempt, and the same credential
 * again would be refused with `invalid_client`.
 */
export async function fetchWithDpop(
    fetchFn: typeof globalThis.fetch,
    url: string,
    init: DpopRequestInit,
    provider: DpopProofProvider,
    options: FetchWithDpopOptions = {},
): Promise<Response> {
    let nonce: string | undefined;
    assertCredential(options.accessToken, 'accessToken');
    // The retry after `use_dpop_nonce` carries the trace ID of the first attempt.
    fetchFn = pinTrace(fetchFn);

    for (let attempt = 0; ; attempt++) {
        const current = typeof init === 'function' ? await init(attempt) : init;
        const method = (current.method ?? 'GET').toUpperCase();
        const proof = await provider.createProof({
            method,
            url,
            accessToken: options.accessToken,
            nonce,
        });
        const headers = plainHeaders(current.headers, !options.accessToken);
        headers.DPoP = proof;
        if (options.accessToken) {
            headers.Authorization = `${DPOP_SCHEME} ${options.accessToken}`;
        }

        const response = await fetchFn(url, { ...current, method, headers });

        const fresh = response.headers?.get?.(DPOP_NONCE_HEADER) ?? null;
        if (fresh) {
            provider.setNonce?.(url, fresh);
        }
        if (attempt === 0 && fresh && (await wantsNonce(response))) {
            nonce = fresh;
            continue;
        }
        return response;
    }
}

/** Options of {@link authorizedFetch}. */
export interface AuthorizedFetchOptions {
    /** The session's access token. */
    accessToken: string;
    /** `token_type` of the token endpoint: `DPoP` sends a proof with every request; anything else is `Bearer`. Default `Bearer`. */
    tokenType?: string | null;
    /** The DPoP signer the token is bound to. Required for a `DPoP` token. */
    dpop?: DpopProofProvider;
    /** Custom fetch implementation. */
    fetch?: typeof globalThis.fetch;
}

/**
 * A `fetch` for the resource calls of a session: it adds the access token,
 * with the `Bearer` scheme, or for a DPoP-bound token with the `DPoP`
 * scheme and a new proof (with `ath`) for every request, retried once on a
 * `use_dpop_nonce` answer. An `Authorization` or `DPoP` header of `init` is
 * replaced.
 *
 * @throws {LumoAuthConfigError} for a `DPoP` token without `dpop`, and for an
 *   access token that is empty or that a header cannot carry.
 */
export function authorizedFetch(options: AuthorizedFetchOptions): (input: string | URL, init?: RequestInit) => Promise<Response> {
    // The request holds a token: outside a browser page, a redirect to
    // another origin is an error.
    const fetchFn = serverFetch(options.fetch);
    if (typeof options.accessToken !== 'string' || options.accessToken === '') {
        throw new LumoAuthConfigError('The access token of the session is empty: the request is not sent.');
    }
    assertCredential(options.accessToken, 'accessToken');
    const bound = (options.tokenType ?? '').toLowerCase() === DPOP_SCHEME.toLowerCase();
    if (bound && !options.dpop) {
        throw new LumoAuthConfigError('The access token is DPoP-bound: a request needs the DPoP signer of the session.');
    }
    return (input, init = {}) => {
        const url = String(input);
        if (bound) return fetchWithDpop(fetchFn, url, init, options.dpop!, { accessToken: options.accessToken });
        const headers = plainHeaders(init.headers, false);
        headers.Authorization = `Bearer ${options.accessToken}`;
        return fetchFn(url, { ...init, headers });
    };
}

/**
 * Copy request headers into a plain record. A `DPoP` header of the caller is
 * always dropped (the proof is ours). An `Authorization` header is dropped
 * too, so that a request never carries a Bearer and a DPoP scheme together,
 * except HTTP Basic client authentication (RFC 6749 §2.3.1) on a request
 * without an access token: a token-endpoint request of a confidential client
 * keeps it next to the proof.
 */
function plainHeaders(headers: HeadersInit | undefined, keepBasic: boolean): Record<string, string> {
    const out: Record<string, string> = {};
    const add = (name: string, value: string) => {
        const lower = name.toLowerCase();
        if (lower === 'dpop') return;
        if (lower === 'authorization' && !(keepBasic && /^basic\s/i.test(value))) return;
        out[name] = value;
    };
    if (!headers) return out;
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        headers.forEach((value, name) => add(name, value));
    } else if (Array.isArray(headers)) {
        for (const [name, value] of headers) add(name, value);
    } else {
        for (const [name, value] of Object.entries(headers)) add(name, value);
    }
    return out;
}

/** Does this response ask for a retry with a fresh nonce? */
async function wantsNonce(response: Response): Promise<boolean> {
    if (response.status === 401) {
        const challenge = response.headers?.get?.('WWW-Authenticate') ?? '';
        return /use_dpop_nonce/i.test(challenge);
    }
    if (response.status === 400) {
        try {
            const body = (await response.clone().json()) as { error?: unknown };
            return body?.error === USE_DPOP_NONCE;
        } catch {
            return false;
        }
    }
    return false;
}

/**
 * The `htu` claim for a URL: scheme, host, port (when not the default) and
 * path, without query string or fragment (RFC 9449 §4.2).
 */
export function dpopHtu(url: string): string {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
}
