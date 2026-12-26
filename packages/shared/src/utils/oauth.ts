// ─── OAuth request building and error mapping ─────────────────────────
//
// The parts that every OAuth call of the SDK shares, whatever package makes
// it: how a client authenticates (RFC 6749 §2.3, RFC 7523, attestation-based
// client authentication), how an error answer becomes an SDK error, and the
// polling loop of the device and CIBA grants. Isomorphic: no `node:*`, no
// `window`. A client secret is only formatted here, never stored.

import {
    LumoAuthApiError,
    LumoAuthAuthenticationError,
    LumoAuthNotFoundError,
    LumoAuthPermissionDeniedError,
    LumoAuthRateLimitError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthValidationError,
    errorFromBodyCode,
    retryAfterSeconds,
    type LumoAuthError,
} from '../errors';
import { basicAuthorization } from './http';
import { assertCredential } from './credential';
import { defaultJwsAlgorithm, randomJwtId, signJws, type JwsAlgorithm, type JwsPrivateKey } from './jose';

const JWT_BEARER_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/** The pair of request headers of attestation-based client authentication. */
export interface ClientAttestationHeaders {
    /** The client attestation JWT, as the attester issued it. */
    'OAuth-Client-Attestation': string;
    /** The proof of possession, signed with the instance key (single use). */
    'OAuth-Client-Attestation-PoP': string;
}

/** A value, or a function that returns a new one for each request. */
export type PerRequest<T> = T | (() => T | Promise<T>);

/**
 * How an application authenticates at an OAuth endpoint (token, PAR,
 * device authorization, CIBA, introspection).
 *
 * - `none`: a public client; only `client_id` is sent.
 * - `client_secret_post` / `client_secret_basic`: the client secret in the
 *   body, or in an HTTP Basic header (RFC 6749 §2.3.1). Server code only.
 * - `private_key_jwt`: an RFC 7523 client assertion. Give `privateKey` (the
 *   SDK then signs a new assertion for every request: `typ:
 *   client-authentication+jwt`, `iss` = `sub` = the client ID, `aud` = the
 *   organization's issuer, one minute, a random `jti`), or `clientAssertion`
 *   as a function, for example `() => signer.create(clientId, issuer)` of
 *   `@lumoauth/agent`. A fixed assertion string works for one request only.
 * - `attest_jwt_client_auth`: the attestation header pair, for example from
 *   `auth.clientAttestationHeaders()`. Pass a function: the proof is single
 *   use too. `client_id` is sent in the body as well.
 */
export type ClientAuthentication =
    | { method: 'none' }
    | { method: 'client_secret_post'; clientSecret: string }
    | { method: 'client_secret_basic'; clientSecret: string }
    | { method: 'private_key_jwt'; clientAssertion: PerRequest<string> }
    | {
          method: 'private_key_jwt';
          /** The application's private key: PKCS#8 PEM, a private JWK or a Web Crypto key. Its public key is registered on the application. */
          privateKey: JwsPrivateKey;
          /** `kid` of the registered public key. */
          kid?: string;
          /** Default: the key's natural algorithm (ES256/ES384/ES512 by curve, PS256 for RSA). */
          alg?: JwsAlgorithm;
          /** Seconds until the assertion's `exp`, 1–600. Default 60. */
          lifetime?: number;
      }
    | { method: 'attest_jwt_client_auth'; attestationHeaders: PerRequest<ClientAttestationHeaders> };

/** Options of {@link applyClientAuthentication}. */
export interface ApplyClientAuthenticationOptions {
    /** The SDK method, for the error messages. */
    caller: string;
    /**
     * Send `client_id` in the body with HTTP Basic too. The device
     * authorization endpoint reads the client from the body.
     */
    clientIdWithBasic?: boolean;
    /** The `aud` of an assertion that the SDK signs (`privateKey`): the organization's issuer identifier. */
    audience?: string;
}

/** The `typ` of a client assertion (RFC 7523 as updated by RFC 10070). */
const CLIENT_ASSERTION_TYP = 'client-authentication+jwt';

/** Sign one client assertion with a private key (the `privateKey` form of `private_key_jwt`). */
async function signClientAssertion(
    auth: { privateKey: JwsPrivateKey; kid?: string; alg?: JwsAlgorithm; lifetime?: number },
    clientId: string,
    audience: string,
    caller: string,
): Promise<string> {
    const alg = auth.alg ?? defaultJwsAlgorithm(auth.privateKey);
    if (!alg) throw new LumoAuthConfigError(`${caller}(): pass alg for the private key of private_key_jwt.`);
    const now = Math.floor(Date.now() / 1000);
    const header: Record<string, unknown> = { typ: CLIENT_ASSERTION_TYP };
    if (auth.kid) header.kid = auth.kid;
    return signJws(
        header,
        { iss: clientId, sub: clientId, aud: audience, iat: now, exp: now + (auth.lifetime ?? 60), jti: randomJwtId() },
        auth.privateKey,
        alg,
    );
}

async function provided<T>(value: PerRequest<T>): Promise<T> {
    return typeof value === 'function' ? (value as () => T | Promise<T>)() : value;
}

/**
 * Check a client authentication before any request: the client ID and the
 * value that the method needs are present (a function-valued assertion or
 * attestation is not called). A polling loop calls it first, so that a
 * missing secret fails at once rather than after the first wait.
 *
 * @throws {LumoAuthConfigError} as {@link applyClientAuthentication}.
 */
export function checkClientAuthentication(auth: ClientAuthentication, clientId: string, caller: string): void {
    if (!clientId) {
        throw new LumoAuthConfigError(`${caller}() needs the application's clientId.`);
    }
    switch (auth?.method) {
        case 'none':
            return;
        case 'client_secret_post':
        case 'client_secret_basic':
            if (!auth.clientSecret) throw new LumoAuthConfigError(`${caller}() with '${auth.method}' needs clientSecret.`);
            assertCredential(auth.clientSecret, 'clientSecret');
            return;
        case 'private_key_jwt': {
            if ('privateKey' in auth && auth.privateKey) {
                const lifetime = auth.lifetime ?? 60;
                if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 600) {
                    throw new LumoAuthConfigError(`${caller}(): the lifetime of a client assertion must be 1 to 600 seconds.`);
                }
                return;
            }
            if (!('clientAssertion' in auth) || !auth.clientAssertion) {
                throw new LumoAuthConfigError(`${caller}() with 'private_key_jwt' needs privateKey or clientAssertion.`);
            }
            return;
        }
        case 'attest_jwt_client_auth':
            if (!auth.attestationHeaders) {
                throw new LumoAuthConfigError(
                    `${caller}() with 'attest_jwt_client_auth' needs attestationHeaders (OAuth-Client-Attestation and OAuth-Client-Attestation-PoP).`,
                );
            }
            return;
        default:
            throw new LumoAuthConfigError(`${caller}(): unknown client authentication method '${String((auth as { method?: unknown })?.method)}'.`);
    }
}

/**
 * Add one client authentication to a form request: body members and, for
 * HTTP Basic and attestation, headers. Called for every request, so a
 * function-valued assertion or attestation is asked again each time.
 *
 * @throws {LumoAuthConfigError} without a client ID, or without the value
 *   that the method needs; for an unknown method.
 */
export async function applyClientAuthentication(
    auth: ClientAuthentication,
    clientId: string,
    body: URLSearchParams,
    headers: Record<string, string>,
    options: ApplyClientAuthenticationOptions,
): Promise<void> {
    const { caller } = options;
    checkClientAuthentication(auth, clientId, caller);
    switch (auth.method) {
        case 'none':
            body.set('client_id', clientId);
            return;
        case 'client_secret_post':
        case 'client_secret_basic': {
            if (auth.method === 'client_secret_post') {
                body.set('client_id', clientId);
                body.set('client_secret', auth.clientSecret);
            } else {
                // The raw id and secret: the server base64-decodes the header
                // without URL-decoding.
                headers.Authorization = basicAuthorization(clientId, auth.clientSecret);
                if (options.clientIdWithBasic) body.set('client_id', clientId);
            }
            return;
        }
        case 'private_key_jwt': {
            let assertion: string;
            if ('privateKey' in auth && auth.privateKey) {
                if (!options.audience) {
                    throw new LumoAuthConfigError(`${caller}(): signing a client assertion needs the issuer as audience.`);
                }
                assertion = await signClientAssertion(auth, clientId, options.audience, caller);
            } else {
                assertion = await provided((auth as { clientAssertion: PerRequest<string> }).clientAssertion);
            }
            if (!assertion) {
                throw new LumoAuthConfigError(`${caller}() with 'private_key_jwt' needs clientAssertion.`);
            }
            body.set('client_id', clientId);
            body.set('client_assertion_type', JWT_BEARER_ASSERTION_TYPE);
            body.set('client_assertion', assertion);
            return;
        }
        case 'attest_jwt_client_auth': {
            const pair = await provided(auth.attestationHeaders);
            const attestation = pair?.['OAuth-Client-Attestation'];
            const pop = pair?.['OAuth-Client-Attestation-PoP'];
            if (!attestation || !pop) {
                throw new LumoAuthConfigError(
                    `${caller}() with 'attest_jwt_client_auth' needs attestationHeaders (OAuth-Client-Attestation and OAuth-Client-Attestation-PoP).`,
                );
            }
            headers['OAuth-Client-Attestation'] = attestation;
            headers['OAuth-Client-Attestation-PoP'] = pop;
            body.set('client_id', clientId);
            return;
        }
    }
}

/** Space-separated scope values from a string or a list; `undefined` when empty. */
export function scopeParameter(scope: string | string[] | undefined): string | undefined {
    const value = Array.isArray(scope) ? scope.filter(Boolean).join(' ') : scope?.trim();
    return value ? value : undefined;
}

/**
 * The SDK error for an OAuth error answer (RFC 6749 §5.2), by the contract
 * (`errors.json`). The message is `error_description`. First the
 * `body_code_map`, whatever the status (see `errorFromBodyCode()`):
 * `invalid_client` is `LumoAuthAuthenticationError`, `unauthorized_client`
 * and `access_denied` are `LumoAuthPermissionDeniedError`, `budget_exceeded`
 * is the budget error. Then the `http_status_map`: 401, 403, 404 and 429
 * (with `retryAfter`) get their classes. Any other answer, such as a 400
 * `invalid_grant`, is a `LumoAuthApiError` whose `code` is the server's
 * `error` (or `defaultCode`). The answer stays in `body`.
 */
export function oauthErrorFromResponse(
    status: number,
    body: unknown,
    what: string,
    defaultCode: string,
    headers?: { get(name: string): string | null },
): LumoAuthError {
    const data = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const error = typeof data.error === 'string' && data.error !== '' ? data.error : undefined;
    const description = typeof data.error_description === 'string' && data.error_description !== '' ? data.error_description : undefined;
    const message = description ?? error ?? `${what} failed: ${status}`;
    const retryAfter = retryAfterSeconds(headers);
    const byBodyCode = errorFromBodyCode(status, body, message, retryAfter);
    if (byBodyCode) return byBodyCode;
    // The contract's http_status_map for every other answer.
    switch (status) {
        case 401:
            return new LumoAuthAuthenticationError(message, body);
        case 403:
            return new LumoAuthPermissionDeniedError(message, body);
        case 404:
            return new LumoAuthNotFoundError(message, body);
        case 429:
            return new LumoAuthRateLimitError(message, retryAfter, body);
        default:
            return new LumoAuthApiError(message, error ?? defaultCode, status, body, status >= 500 ? retryAfter : undefined);
    }
}

/** POST a form, mapping a transport failure to `LumoAuthNetworkError`. */
export async function postFormRequest(
    fetchFn: typeof globalThis.fetch,
    url: string,
    body: URLSearchParams,
    headers: Record<string, string>,
    what: string,
    signal?: AbortSignal,
): Promise<Response> {
    try {
        return await fetchFn(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
            body,
            ...(signal ? { signal } : {}),
        });
    } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw new LumoAuthNetworkError(`${what} failed: ${error instanceof Error ? error.message : String(error)}`, error);
    }
}

/** The JSON body of an answer, or `{}` when it has none. */
export async function readJsonBody(res: Response): Promise<Record<string, unknown>> {
    const data = await res.json().catch(() => ({}));
    return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
}

// ─── Polling (RFC 8628 §3.4–3.5, CIBA Core §7.3 / §11) ────────────────

/** Default polling interval in seconds (RFC 8628 §3.5). */
export const DEFAULT_POLL_INTERVAL_SECONDS = 5;
/** What `slow_down` adds to the interval, in seconds (RFC 8628 §3.5). */
export const SLOW_DOWN_SECONDS = 5;

/** Options of a token polling loop (device and CIBA grants). */
export interface TokenPollingOptions {
    /** Seconds between requests, from the start answer. Default 5. */
    interval?: number;
    /**
     * Seconds until the request expires, from the start answer. The loop
     * stops (`LumoAuthApprovalTimeoutError`) when the next poll would come
     * later. Without it, the loop runs until the server answers.
     */
    expiresIn?: number;
    /** Stops the loop; the promise rejects with the signal's reason. */
    signal?: AbortSignal;
    /**
     * Called after each answer that says "not yet", with the server's
     * `error_description` when it sent one: for example whether the request
     * waits for the user or for a reviewer. An error that it throws is ignored.
     */
    onPending?: (state: { slowDown: boolean; description?: string }) => void;
    /** Clock in epoch milliseconds. For tests. */
    now?: () => number;
    /** Wait for `ms` milliseconds. For tests. */
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Poll the token endpoint until it issues tokens. `send` makes one token
 * request (with a fresh client authentication). The loop waits `interval`
 * seconds before each request, keeps polling on `authorization_pending`,
 * adds 5 seconds for good on `slow_down`, and stops at the deadline.
 *
 * @throws {LumoAuthApprovalDeniedError} on `access_denied`.
 * @throws {LumoAuthApprovalTimeoutError} on `expired_token`, or when the deadline passes.
 * @throws {LumoAuthApiError} for any other error answer, with the server's code.
 * @throws {LumoAuthValidationError} for a 2xx answer without an access token.
 */
export async function pollTokenEndpoint<T>(
    send: (signal?: AbortSignal) => Promise<Response>,
    options: TokenPollingOptions,
    what: string,
): Promise<T> {
    const now = options.now ?? (() => Date.now());
    const sleep = options.sleep ?? abortableSleep;
    const signal = options.signal;
    const given = Number(options.interval);
    let interval = Number.isFinite(given) && given > 0 ? given : DEFAULT_POLL_INTERVAL_SECONDS;
    const lifetime = Number(options.expiresIn);
    const deadline = Number.isFinite(lifetime) && lifetime > 0 ? now() + lifetime * 1000 : undefined;

    for (;;) {
        if (signal?.aborted) throw signal.reason;
        if (deadline !== undefined && now() + interval * 1000 > deadline) {
            throw new LumoAuthApprovalTimeoutError(`${what}: the request expired before the user answered.`);
        }
        await sleep(interval * 1000, signal);
        if (signal?.aborted) throw signal.reason;

        const res = await send(signal);
        const body = await readJsonBody(res);
        if (signal?.aborted) throw signal.reason;
        if (res.ok) {
            // A 2xx answer without a token is not an approval.
            if (typeof body.access_token !== 'string' || body.access_token === '') {
                throw new LumoAuthValidationError(`${what}: the answer holds no access token.`, [{ field: 'access_token' }]);
            }
            return body as T;
        }

        const description = typeof body.error_description === 'string' ? body.error_description : undefined;
        switch (body.error) {
            case 'authorization_pending':
            case 'slow_down':
                if (body.error === 'slow_down') interval += SLOW_DOWN_SECONDS;
                try {
                    options.onPending?.({ slowDown: body.error === 'slow_down', description });
                } catch {
                    // A progress callback never ends the wait.
                }
                continue;
            case 'access_denied':
                throw new LumoAuthApprovalDeniedError(description ?? 'The user denied the request.', body);
            case 'expired_token':
                throw new LumoAuthApprovalTimeoutError(description ?? 'The request expired before the user answered.', body);
            default:
                throw oauthErrorFromResponse(res.status, body, what, 'TOKEN_ERROR', res.headers);
        }
    }
}
