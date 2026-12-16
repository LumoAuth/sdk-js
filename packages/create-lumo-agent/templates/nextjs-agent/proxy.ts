import { lumoAuthMiddleware } from '@lumoauth/nextjs/server';

// Replaces an access token that is about to expire, before a page or a route
// runs. It protects nothing: each route checks the person itself (lib/session.ts).
export default lumoAuthMiddleware();

export const config = {
  matcher: ['/((?!_next/|api/auth/|auth/callback|favicon.ico).*)'],
};
