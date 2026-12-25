// requireAccessToken(): bearer authentication for an API built on Express.
//
// The middleware lets a route accept LumoAuth access tokens. Each token is
// verified in this process against the organization's keys: signature,
// issuer, audience, expiry and, for a DPoP-bound token, the proof of the
// request. The rules are in sdk-contract/vectors/resource-server-bearer.json.

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createBearerAuthenticator, type AccessTokenAuthOptions, type AccessTokenPrincipal } from '@lumoauth/agent';

/** Options of {@link requireAccessToken}. */
export type RequireAccessTokenOptions = AccessTokenAuthOptions;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** The caller of a request that passed `requireAccessToken()`: verified claims only. */
      principal?: AccessTokenPrincipal;
    }
  }
}

function header(req: Request, name: string): string | undefined {
  const value = req.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Accept LumoAuth access tokens on the routes behind this middleware.
 *
 * ```ts
 * import express from 'express';
 * import { requireAccessToken } from '@lumoauth/express';
 *
 * const app = express();
 * app.use('/api', requireAccessToken({ audience: 'https://api.acme.com' }));
 * app.get('/api/orders', (req, res) => res.json({ caller: req.principal!.sub }));
 * ```
 *
 * `audience` is the Resource URI of this API, the value that its tokens
 * carry in `aud`. Without the option it is read from `LUMOAUTH_AUDIENCE`.
 * The organization comes from `LUMOAUTH_ORG_ID` and `LUMOAUTH_URL`, or from
 * `LUMOAUTH_CUSTOM_DOMAIN`. A token for another API is refused, also when
 * LumoAuth signed it.
 *
 * A refused request gets 401 with `WWW-Authenticate` (error
 * `invalid_token`), a missing required scope gets 403
 * (`insufficient_scope`), and 503 means that the organization's keys could
 * not be read. A request that passes has `req.principal`: `sub`, `scopes`,
 * `clientId`, `isAgent`, `agentId`, `act`, `roles`, `capabilities`,
 * `authorizationDetails`, `claims`, and `token` (the raw token).
 *
 * Behind a proxy, set `publicOrigin` to the address that clients use, so
 * that the URL of a DPoP proof is compared with it.
 *
 * @throws LumoAuthConfigError when the middleware is created without an
 *   audience or without an organization. The application then does not start.
 */
export function requireAccessToken(options: RequireAccessTokenOptions = {}): RequestHandler {
  // Checked now, when the application is set up, not at the first request.
  const authenticator = createBearerAuthenticator(options);

  return async function lumoAuthAccessToken(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const host = req.get?.('host') ?? header(req, 'host');
      const result = await authenticator.authenticate({
        method: req.method,
        // The whole path, also inside a router that was mounted on a prefix.
        url: req.originalUrl ?? req.url,
        origin: host ? `${req.protocol ?? 'http'}://${host}` : undefined,
        authorization: header(req, 'authorization'),
        dpop: header(req, 'dpop'),
      });
      if (!result.ok) {
        for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
        res.status(result.status).json(result.body);
        return;
      }
      req.principal = result.principal;
      next();
    } catch (err) {
      // Not a refusal of the token: an error of this process. The request does not go on.
      next(err);
    }
  };
}
