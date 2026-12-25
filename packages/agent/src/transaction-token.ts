// ─── Transaction token verification (internal services) ───────────────
//
// An entry service exchanges the token of an incoming request for a
// transaction token (`auth.requestTransactionToken()`), and passes it to the
// internal services behind it. An internal service checks it here, locally.
// sdk-contract/vectors/transaction-tokens.json holds the rules.

import { TRANSACTION_TOKEN } from '@lumoauth/shared';
import { AccessTokenError, trustedIssuer, verifySignedJwt, type JwksCache } from './access-token';
import type { AAuthJwk } from './keys';

/** The claims of a verified transaction token. */
export interface TransactionTokenClaims {
    /** The ID of the transaction: the same for every service of one call chain. */
    txn: string;
    /** The user (or agent) that the request is for. */
    sub: string;
    /** What the request is for, when the entry service named a purpose. */
    purp?: string;
    /** The authorization of the transaction: `scope` is one space-separated string. */
    azd: { scope?: string; [member: string]: unknown };
    /** The requesting workload (`req_wl`) and, when known, the address of the caller (`req_ip`). */
    req_ctx: { req_wl?: string; req_ip?: string; [member: string]: unknown };
    iat: number;
    exp: number;
    iss: string;
    aud: string;
    [claim: string]: unknown;
}

export interface VerifyTransactionTokenOptions {
    /**
     * The organization's issuer, for example
     * `https://app.lumoauth.dev/orgs/acme/api/v1`. Required unless
     * `customDomain` is set.
     */
    issuer?: string;
    /** The organization's custom domain. The issuer is then the bare domain. */
    customDomain?: string;
    /** The organization's key set, when you have it already (no request). */
    jwks?: { keys: AAuthJwk[] };
    /** Custom fetch implementation, for the key set. */
    fetch?: typeof globalThis.fetch;
    /** A key set cache of your own. Default: the one that access token verification uses. */
    jwksCache?: JwksCache;
}

const TYPES: ReadonlySet<string> = new Set([TRANSACTION_TOKEN.TYP]);
/** The most that a clock may differ, in seconds. */
const LEEWAY_SECONDS = 60;

/**
 * Verify a transaction token in an internal service and return its claims.
 *
 * ```ts
 * const claims = await verifyTransactionToken(request.headers.get('txn-token'), {
 *   issuer: 'https://app.lumoauth.dev/orgs/acme/api/v1',
 * });
 * if (!claims.azd.scope?.split(' ').includes('calendar:read')) return forbidden();
 * ```
 *
 * Every check runs, and none can be skipped: the token has three parts;
 * `typ` is exactly `txn_token+jwt`, so an access token is refused; `alg` is
 * an asymmetric algorithm; the signature verifies with a key of the
 * organization; `iss` is the issuer; `aud` is exactly the issuer followed by
 * `/txn`, as one string; `exp` is in the future, and `iat` and `nbf` are not
 * in the future (60 seconds of leeway).
 *
 * @throws AccessTokenError (`invalid_token`) for a token that fails a
 *   check; no claims are returned. `jwks_fetch_failed` when the keys cannot be read.
 */
export async function verifyTransactionToken(token: string, options: VerifyTransactionTokenOptions): Promise<TransactionTokenClaims> {
    const issuer = trustedIssuer(options ?? {});
    const { claims } = await verifySignedJwt(token, issuer, TYPES, options);

    // One string: a list of audiences is refused, also when it holds the right one.
    if (claims.aud !== `${issuer}${TRANSACTION_TOKEN.AUDIENCE_SUFFIX}`) {
        throw new AccessTokenError('The transaction token is for another audience', 'invalid_token');
    }
    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp < now - LEEWAY_SECONDS) {
        throw new AccessTokenError('The transaction token expired', 'invalid_token');
    }
    if (typeof claims.iat !== 'number' || claims.iat > now + LEEWAY_SECONDS) {
        throw new AccessTokenError('The transaction token has no valid iat', 'invalid_token');
    }
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > now + LEEWAY_SECONDS)) {
        throw new AccessTokenError('The transaction token is not yet valid', 'invalid_token');
    }
    if (typeof claims.txn !== 'string' || claims.txn === '' || typeof claims.sub !== 'string' || claims.sub === '') {
        throw new AccessTokenError('The transaction token has no txn or sub', 'invalid_token');
    }
    const object = (value: unknown): Record<string, unknown> =>
        typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    return { ...claims, azd: object(claims.azd), req_ctx: object(claims.req_ctx) } as TransactionTokenClaims;
}
