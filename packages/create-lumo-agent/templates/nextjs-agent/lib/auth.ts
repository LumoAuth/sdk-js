import 'server-only';
import { createRouteHandler } from '@lumoauth/nextjs/server';

/**
 * Sign-in and sign-out, run by the server. The tokens of the person stay in an
 * encrypted, httpOnly cookie. `sessionRoute: false` closes the route that
 * would hand the access token to page scripts: this app does not need it.
 */
export const authRoutes = createRouteHandler({ sessionRoute: false });
