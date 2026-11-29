import { AuthModule } from '@lumoauth/shared';
import { credentialOf, dpopOf } from './client-auth';
import type { LumoAuthNextConfig } from './config';
import type { ServerSession } from './session-cookie';

/**
 * Refresh the access token of a server session with its refresh token: the
 * one place where the middleware and the session route do it. The
 * application authenticates as on the code exchange (its secret, or a new
 * `private_key_jwt` assertion), with a DPoP proof when DPoP is on. Returns the new session, or `null` when the refresh token
 * was refused (revoked, rotated away, the session ended at LumoAuth).
 */
export async function refreshServerSession(
    cfg: LumoAuthNextConfig,
    session: ServerSession,
    fetch?: typeof globalThis.fetch,
): Promise<ServerSession | null> {
    if (!session.refreshToken) return null;
    const mod = new AuthModule({
        baseUrl: cfg.domain,
        customDomain: cfg.customDomain,
        orgId: cfg.orgId,
        clientId: cfg.clientId,
        fetch,
        dpop: await dpopOf(cfg),
    });
    try {
        // The application's credential (a new assertion for private_key_jwt)
        // and, with DPoP, a proof, so the new token stays bound to the key.
        const tokens = await mod.refreshToken(session.refreshToken, credentialOf(cfg));
        return {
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
        };
    } catch {
        return null;
    }
}
