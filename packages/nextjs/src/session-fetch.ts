import { LumoAuthAuthenticationError, authorizedFetch } from '@lumoauth/shared';
import { dpopOf } from './client-auth';
import type { LumoAuthNextConfig } from './config';
import type { ServerSession } from './session-cookie';

/**
 * A `fetch` for resource calls with a session's access token (behind
 * `auth().fetch()`): `Authorization: Bearer`, or for a DPoP-bound token
 * `Authorization: DPoP` and a new proof (with `ath`) for every request,
 * retried once on `use_dpop_nonce`.
 *
 * @throws {LumoAuthAuthenticationError} when the session has no access token.
 */
export function sessionFetch(
    cfg: LumoAuthNextConfig,
    session: Pick<ServerSession, 'accessToken' | 'tokenType'> | null,
): (input: string | URL, init?: RequestInit) => Promise<Response> {
    return async (input, init) => {
        if (!session?.accessToken) {
            throw new LumoAuthAuthenticationError('There is no access token: the user is signed out, or the token must be refreshed first.');
        }
        const call = authorizedFetch({ accessToken: session.accessToken, tokenType: session.tokenType ?? 'Bearer', dpop: await dpopOf(cfg) });
        return call(input, init);
    };
}
