// @lumoauth/nextjs/server — server-only entry.
//
// Holds the OAuth client secret and the cookie-sealing secret, so it must
// never reach the browser. Importing this from a client component is a build
// error in Next.js thanks to the `server-only` marker below.
import 'server-only';

export { auth, currentUser, protectPage, type AuthObject } from './auth';
export { createRouteHandler } from './route-handler';
export { lumoAuthMiddleware, type MiddlewareOptions } from './middleware';
export { resolveConfig, type LumoAuthNextConfig } from './config';
export type { LoginLinkParam, SignInParams } from './authorization-params';
export { SIGN_IN_ERROR_PARAM, type SignInErrorCode } from './sign-in-error';
// FAPI 2: a DPoP signer for the `dpop` option (Web Crypto, also on the edge runtime),
// and the session fetch behind auth().fetch().
export { WebCryptoDpopSigner, type AuthorizationDetail, type ClientAuthentication } from '@lumoauth/shared';
export { sessionFetch } from './session-fetch';
// Bearer tokens in API route handlers (verified locally, audience included).
export {
    verifyBearerRequest,
    withBearerToken,
    type BearerTokenOptions,
    type BearerTokenContext,
    withAccessToken,
    type AccessTokenRouteOptions,
    type AccessTokenRouteContext,
} from './bearer';
export { AccessTokenError, type AccessTokenClaims, type AccessTokenPrincipal, type SubjectOrigin } from '@lumoauth/agent';
// Keep your own sign-in: the agent's token for a user of your identity provider.
export { agentTokenForUser, forgetAgentTokens, type AgentTokenForUserOptions, type UserTokenAgent } from './agent-token';
// The SDK error classes, for instanceof checks in route handlers. Import them
// from here on the server: a class imported from the client entry is a client
// reference there.
export {
    LumoAuthError,
    LumoAuthApiError,
    LumoAuthAuthenticationError,
    LumoAuthPermissionDeniedError,
    LumoAuthNotFoundError,
    LumoAuthRateLimitError,
    LumoAuthBudgetExceededError,
    LumoAuthLimitExceededError,
    LumoAuthTooManyPendingApprovalsError,
    LumoAuthValidationError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthApprovalNotDeliveredError,
} from '@lumoauth/shared';
// Personal Agent Protocol: verify the requests that personal agents send to
// your route handlers.
export {
    verifyPoppyRequest,
    withPoppySession,
    poppyRefusalResponse,
    type PoppyRequestOptions,
    type PoppyVerifier,
} from './poppy';
export {
    PoppyModule,
    type PoppyModuleConfig,
    type PoppyVerification,
    type PoppyVerified,
    type PoppyRefused,
    type PoppySession,
    type PoppyAccount,
    type PoppySessionStatus,
    type PoppyEndSessionResult,
} from '@lumoauth/shared';
export {
    SESSION_COOKIE,
    SECURE_SESSION_COOKIE,
    REFRESHED_SESSION_HEADER,
    isSessionLive,
    isTokenStale,
    type ServerSession,
} from './session-cookie';
