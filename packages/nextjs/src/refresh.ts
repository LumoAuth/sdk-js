import {
    AuthModule,
    logLumoAuthFailure,
    refusedByInvalidGrant,
    tokenRequestFailureAnswer,
    type LumoAuthFailureAnswer,
    type LumoAuthFailureLogger,
} from '@lumoauth/shared';
import { credentialOf, dpopOf } from './client-auth';
import type { LumoAuthNextConfig } from './config';
import type { ServerSession } from './session-cookie';

/**
 * Refresh the access token of a server session with its refresh token: the
 * one place where the middleware and the session route do it. The
 * application authenticates as on the code exchange (its secret, or a new
 * `private_key_jwt` assertion), with a DPoP proof when DPoP is on. Returns
 * the new session, or `null` when there is none. `renewServerSession()`
 * also says why: the middleware and the session route use that one.
 */
export async function refreshServerSession(
    cfg: LumoAuthNextConfig,
    session: ServerSession,
    fetch?: typeof globalThis.fetch,
): Promise<ServerSession | null> {
    const renewal = await renewServerSession(cfg, session, fetch, false);
    return 'session' in renewal ? renewal.session : null;
}

/** The outcome of one renewal of a session's tokens. */
export type SessionRenewal =
    /** LumoAuth issued new tokens. */
    | { session: ServerSession }
    /** LumoAuth refused the refresh token: the session has ended. */
    | { refused: true }
    /**
     * No new tokens, and the refresh token was not refused: the session
     * stays. The caller gets 503 when LumoAuth did not answer, and 502 when
     * it refused the application's own credential or request.
     */
    | { failure: LumoAuthFailureAnswer };

/**
 * Renew the tokens of a server session, and say which of three things
 * happened. A refused refresh token ends the session. An outage and a
 * refused client secret do not: the cookie stays, and the request is
 * answered with 503 or 502 (sdk-contract/vectors/upstream-failure.json).
 * The reason is written to the log once, without a credential.
 */
export async function renewServerSession(
    cfg: LumoAuthNextConfig,
    session: ServerSession,
    fetch?: typeof globalThis.fetch,
    logger?: LumoAuthFailureLogger,
): Promise<SessionRenewal> {
    if (!session.refreshToken) return { refused: true };
    const mod = new AuthModule({
        baseUrl: cfg.domain,
        customDomain: cfg.customDomain,
        orgId: cfg.orgId,
        clientId: cfg.clientId,
        fetch,
        dpop: await dpopOf(cfg),
        traceparent: true,
    });
    try {
        // The application's credential (a new assertion for private_key_jwt)
        // and, with DPoP, a proof, so the new token stays bound to the key.
        const tokens = await mod.refreshToken(session.refreshToken, credentialOf(cfg));
        return { session: {
            accessToken: tokens.access_token,
            // Keep the existing token when the server does not rotate; losing
            // it here would silently end the session at the next refresh.
            refreshToken: tokens.refresh_token ?? session.refreshToken,
            idToken: tokens.id_token ?? session.idToken,
            expiresAt: Date.now() + tokens.expires_in * 1000,
            sessionExpiresAt: session.sessionExpiresAt,
            tokenType: tokens.token_type ?? session.tokenType,
            // RFC 9396 §7: a refresh answer without them keeps the granted ones.
            ...((tokens.authorization_details ?? session.authorizationDetails)
                ? { authorizationDetails: tokens.authorization_details ?? session.authorizationDetails }
                : {}),
        } };
    } catch (error) {
        if (refusedByInvalidGrant(error)) return { refused: true };
        const failure = tokenRequestFailureAnswer(error);
        logLumoAuthFailure(failure, 'session renewal', logger);
        return { failure };
    }
}

/**
 * The answer to the caller for a request to LumoAuth that failed: the
 * status of the table (503 or 502), one error code, `no-store`, and no
 * cookie change.
 */
export function failureResponse(failure: LumoAuthFailureAnswer): Response {
    return Response.json(failure.body, { status: failure.status, headers: failure.headers });
}
