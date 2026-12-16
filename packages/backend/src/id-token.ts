import { LumoAuthError } from '@lumoauth/shared';

/**
 * Why {@link BackendAuthModule.verifyIdToken} refused a token. The Python
 * SDK (`verify_id_token()`) uses the same codes.
 */
export type IdTokenErrorCode =
    | 'ID_TOKEN_MALFORMED'
    | 'ID_TOKEN_WRONG_TYPE'
    | 'ID_TOKEN_BAD_ALG'
    | 'ID_TOKEN_BAD_SIGNATURE'
    | 'ID_TOKEN_WRONG_ISSUER'
    | 'ID_TOKEN_WRONG_AUDIENCE'
    | 'ID_TOKEN_WRONG_AZP'
    | 'ID_TOKEN_MISSING_CLAIM'
    | 'ID_TOKEN_EXPIRED'
    | 'ID_TOKEN_NOT_YET_VALID'
    | 'ID_TOKEN_NONCE_MISMATCH'
    | 'TOKEN_UNKNOWN_KEY'
    | 'TOKEN_KEYS_UNAVAILABLE';

/** Thrown when an ID token is not acceptable; `code` says why. */
export class IdTokenError extends LumoAuthError {
    declare readonly code: IdTokenErrorCode;

    constructor(message: string, code: IdTokenErrorCode, cause?: unknown) {
        super(message, code, 401);
        this.name = 'IdTokenError';
        if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
    }
}

/** Options of {@link BackendAuthModule.verifyIdToken}. */
export interface VerifyIdTokenOptions {
    /** The client ID that the token must be for (`aud`). Default: the backend's `clientId`. */
    clientId?: string;
    /** The `nonce` that you sent with the sign-in. When given, the token must carry the same value. */
    nonce?: string;
    /** Seconds of clock skew allowed for `exp`, `iat` and `nbf`. Default 60. */
    clockSkew?: number;
}

/** The claims of a verified ID token. Others (`email`, `name`, …) come with the scopes of the sign-in. */
export interface IdTokenClaims {
    /** The person who signed in. Use it as the key of the account, not the email address. */
    sub: string;
    iss: string;
    aud: string | string[];
    exp: number;
    iat: number;
    nonce?: string;
    azp?: string;
    /** When the person last signed in (Unix time). */
    auth_time?: number;
    acr?: string;
    amr?: string[];
    /** The LumoAuth session, named again in a back-channel logout token. */
    sid?: string;
    [claim: string]: unknown;
}

/**
 * The claim checks of OpenID Connect Core §3.1.3.7, after the signature.
 *
 * @internal
 */
export function checkIdTokenClaims(
    claims: Record<string, unknown>,
    expected: { issuer: string; clientId: string; nonce?: string; clockSkew: number },
): IdTokenClaims {
    const { iss, aud, azp, sub, exp, iat, nbf } = claims;
    if (iss !== expected.issuer) throw new IdTokenError(`The ID token's issuer is not ${expected.issuer}.`, 'ID_TOKEN_WRONG_ISSUER');

    const audiences = Array.isArray(aud) ? aud : [aud];
    if (!audiences.every((a) => typeof a === 'string') || !audiences.includes(expected.clientId)) {
        throw new IdTokenError('The ID token is for another client (aud).', 'ID_TOKEN_WRONG_AUDIENCE');
    }
    if ((azp !== undefined || audiences.length > 1) && azp !== expected.clientId) {
        throw new IdTokenError('The ID token was issued to another client (azp).', 'ID_TOKEN_WRONG_AZP');
    }

    const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
    if (typeof sub !== 'string' || sub === '') throw new IdTokenError('The ID token has no sub claim.', 'ID_TOKEN_MISSING_CLAIM');
    if (!isTime(exp) || !isTime(iat)) throw new IdTokenError('The ID token has no exp or no iat claim.', 'ID_TOKEN_MISSING_CLAIM');
    const now = Date.now() / 1000;
    if (now - expected.clockSkew >= exp) throw new IdTokenError('The ID token has expired.', 'ID_TOKEN_EXPIRED');
    if (iat > now + expected.clockSkew || (nbf !== undefined && (!isTime(nbf) || nbf > now + expected.clockSkew))) {
        throw new IdTokenError('The ID token is not valid yet (iat or nbf).', 'ID_TOKEN_NOT_YET_VALID');
    }
    if (expected.nonce !== undefined && claims.nonce !== expected.nonce) {
        throw new IdTokenError('The ID token is not for this sign-in (nonce).', 'ID_TOKEN_NONCE_MISMATCH');
    }
    return claims as IdTokenClaims;
}
