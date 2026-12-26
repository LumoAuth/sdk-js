// @lumoauth/shared — isomorphic core.
//
// Everything exported here runs unchanged in a browser, in Node, and in edge
// runtimes: no `window`, no `node:*`, no credentials. Browser-only and
// server-only surfaces live in @lumoauth/client and @lumoauth/backend.
// The one exception is PoppyModule, which holds a client secret: it is for
// servers and edge runtimes, and its constructor throws in a browser.

// ─── Modules ──────────────────────────────────────────────────────────
export { PermissionsModule, type PermissionsModuleOptions, type CheckSubjectOptions } from './modules/permissions';
export { ZanzibarModule } from './modules/zanzibar';
export { AbacModule } from './modules/abac';
export {
    AgentsModule,
    // Deprecated alias for AgentsModule — kept until 2.0.
    AgentModule,
    type AgentAskResult,
    type AgentCallOptions,
    type AgentIdentity,
    type AgentBudget,
    type UsageReport,
    type UsageReportResult,
    type RegisterAgentRequest,
    // Enrollment by code.
    type EnrollmentCapability,
    type EnrollmentCapabilityRisk,
    type StartEnrollmentRequest,
    type EnrollmentStart,
    type EnrollmentCodeInfo,
    type EnrolledAgent,
    type EnrollmentPoll,
} from './modules/agent';

// ─── Tool-call receipts ───────────────────────────────────────────────
export {
    argumentsSha256,
    callCanonicalJson,
    callDigest,
    canonicalArgumentsJson,
    toolCallReceipt,
    TOOL_CALL_RECEIPTS_PER_REQUEST,
    type ToolCallReceipt,
    type ToolCallReceiptInput,
    type ToolCallDecision,
    type ToolCallOutcome,
} from './utils/tool-calls';

// ─── Usage tracking ───────────────────────────────────────────────────
export { UsageTracker, tokensFromUsage, type TrackedUsage, type UsageTrackerOptions } from './utils/usage';
export {
    ApprovalsModule,
    type RequireApprovalRequest,
    type ApprovalResult,
    type ApprovedResult,
    type ApprovalStatus,
    type ApprovalImpact,
    type ApprovalWaitOptions,
    type ApprovalRequestResult,
    type ApprovalAuthorizationDetails,
    type RedeemApprovalRequest,
    type ApprovalRedemption,
    type ApprovalDelivery,
    type CreateApprovalRequest,
    type RequestAndWaitApprovalRequest,
} from './modules/approvals';
export { CALL_NAME_MAX_LENGTH, type CallToApprove } from './modules/redemption';
export {
    DelegationModule,
    MAX_DELEGATION_DEPTH,
    type DelegationModuleConfig,
    TOKEN_TYPES,
    type TokenType,
    type TokenExchangeTypeOptions,
    type TokenExchangeClientAuthentication,
    type DelegationApplication,
    type ConsentUrlOptions,
    type ConsentUrlResult,
} from './modules/delegation';
export {
    JitModule,
    JIT_MAX_TTL,
    type CreateTaskOptions,
    type JitTask,
    type RequestPermissionOptions,
    type JitPermissionResult,
    type EvaluateTaskOptions,
    type RedeemJitGrantRequest,
    type JitRedemption,
} from './modules/jit';
export {
    McpModule,
    type McpModuleConfig,
    type McpTokenResponse,
    type McpSubjectType,
    type McpSubject,
    type McpToolResource,
    type McpAuthorizeToolOptions,
    type McpToolDecision,
    type AgentMcpToolDecision,
} from './modules/mcp';
// Personal Agent Protocol Session verification. Server code only: the module
// authenticates with a client secret and refuses to construct in a browser.
export {
    PoppyModule,
    buildPoppyVerifyBody,
    buildPoppyRelay,
    poppyUnavailableRelay,
    describePoppyVerificationError,
    normalizePoppyPublicOrigin,
    POPPY_FORWARDED_HEADERS,
    type PoppyModuleConfig,
    type PoppyHeaders,
    type PoppyIncomingRequest,
    type PoppyVerifyOptions,
    type PoppyVerifyBody,
    type PoppyVerifyBodyInput,
    type PoppyVerification,
    type PoppyVerified,
    type PoppyRefused,
    type PoppyRefusalResponse,
    type PoppyRelay,
    type PoppySession,
    type PoppyAccount,
    type PoppySessionState,
    type PoppySessionStatus,
    type PoppyEndSessionResult,
} from './modules/poppy';
export {
    AuthModule,
    type AuthModuleConfig,
    type AuthorizationUrlOptions,
    type AuthorizationUrlResult,
    type TokenResponse,
    type TokenExchangeOptions,
    type UserInfo,
    type MagicLinkOptions,
    type MagicLinkResult,
    type EmailCheckResult,
    type PasswordLoginResult,
    type PasswordLoginStatus,
    type DeviceAuthorizationOptions,
    type DeviceAuthorization,
    type PollDeviceTokenOptions,
    type RequestUriAuthorizationUrlOptions,
    type PushAuthorizationRequestOptions,
    type PushedAuthorizationRequest,
    type VerifyAuthorizationResponseOptions,
    type AuthorizationResponse,
    type ClientAttestationOptions,
    type RequestObjectSigningOptions,
    type RequestObjectParameters,
    type RefreshTokenOptions,
    // Workload Authorization Grant (draft-carleton-workload-authz-grant-02).
    WORKLOAD_GRANT,
    type WorkloadGrant,
    type RequestWorkloadGrantOptions,
    type RedeemWorkloadGrantOptions,
    // Transaction tokens (draft-ietf-oauth-transaction-tokens).
    TRANSACTION_TOKEN,
    type TransactionToken,
    type RequestTransactionTokenOptions,
    // Cross App Access (ID-JAG).
    IDENTITY_ASSERTION,
    type IdentityAssertion,
    type RequestIdentityAssertionOptions,
    type RedeemIdentityAssertionOptions,
} from './modules/auth';

// ─── OAuth request building ───────────────────────────────────────────
// Client authentication, the OAuth error mapping and the polling loop of the
// device and CIBA grants, shared by @lumoauth/client and @lumoauth/backend.
export {
    applyClientAuthentication,
    checkClientAuthentication,
    oauthErrorFromResponse,
    pollTokenEndpoint,
    postFormRequest,
    readJsonBody,
    scopeParameter,
    DEFAULT_POLL_INTERVAL_SECONDS,
    SLOW_DOWN_SECONDS,
    type ClientAuthentication,
    type ClientAttestationHeaders,
    type PerRequest,
    type ApplyClientAuthenticationOptions,
    type TokenPollingOptions,
} from './utils/oauth';

// ─── Compact JWS on Web Crypto (JAR, JARM, client attestation) ─────────
export {
    signJws,
    verifyJwsSignature,
    decodeJws,
    base64UrlEncode,
    base64UrlDecode,
    randomJwtId,
    isJwsAlgorithm,
    defaultJwsAlgorithm,
    publicJwkOf,
    jwkThumbprint,
    JWS_ALGORITHMS,
    type JwsAlgorithm,
    type JwsPrivateKey,
    type JwsParts,
} from './utils/jose';

// ─── PKCE Utilities ───────────────────────────────────────────────────
export {
    generateCodeVerifier,
    generateCodeChallenge,
    generateState,
} from './utils/pkce';

// ─── Schemas (Zod) ────────────────────────────────────────────────────
export {
    // Permissions
    CheckSubjectSchema,
    CheckPermissionRequestSchema,
    CheckPermissionResponseSchema,
    CheckBulkRequestSchema,
    CheckBulkResponseSchema,
    CheckMultipleRequestSchema,
    CheckMultipleResponseSchema,
    ListPermissionsResponseSchema,
    PermissionObjectSchema,
    // Zanzibar
    ZanzibarCheckRequestSchema,
    ZanzibarCheckResponseSchema,
    ZanzibarExpandRequestSchema,
    ZanzibarExpandResponseSchema,
    ZanzibarUsersetNodeSchema,
    // ABAC
    AbacContextSchema,
    AbacCheckRequestSchema,
    AbacBulkCheckItemSchema,
    AbacBulkCheckResultSchema,
    AbacCheckResponseSchema,
    AbacBulkCheckRequestSchema,
    AbacBulkCheckResponseSchema,
    AbacConditionSchema,
    AbacMatchedPolicySchema,
    AbacAttributeDefinitionSchema,
    AbacUserAttributesResponseSchema,
    AbacResourceAttributesResponseSchema,
    ApiErrorResponseSchema,
} from './schemas';

// ─── Types ────────────────────────────────────────────────────────────
export type {
    // Permissions
    CheckSubject,
    CheckPermissionRequest,
    CheckPermissionResponse,
    CheckBulkRequest,
    CheckBulkResponse,
    CheckMultipleRequest,
    CheckMultipleResponse,
    ListPermissionsResponse,
    PermissionObject,
    // Zanzibar
    ZanzibarCheckRequest,
    ZanzibarCheckResponse,
    ZanzibarExpandRequest,
    ZanzibarExpandResponse,
    ZanzibarUsersetNode,
    // ABAC
    AbacContext,
    AbacCheckRequest,
    AbacBulkCheckItem,
    AbacBulkCheckResult,
    AbacCheckResponse,
    AbacBulkCheckRequest,
    AbacBulkCheckResponse,
    AbacCondition,
    AbacLeafCondition,
    AbacGroupCondition,
    AbacUserAttributesResponse,
    AbacResourceAttributesResponse,
    AbacAttributeDefinition,
    ApiErrorResponse,
} from './schemas';

// ─── Routes ───────────────────────────────────────────────────────────
// The single registry of every endpoint the SDK calls, drift-tested
// against server/openapi.json.
export {
    ROUTES,
    buildPath,
    routePath,
    type RouteDef,
    type RouteMethod,
    type RouteName,
    // Custom domains: the one rule for the form of a path, and the object
    // that turns a route or another address of an organization into a URL.
    LumoAuthAddress,
    normalizeCustomDomain,
    resolveRoutePath,
    apiBaseOfIssuer,
    type LumoAuthAddressConfig,
} from './routes';

// ─── Errors ───────────────────────────────────────────────────────────
export {
    LumoAuthError,
    LumoAuthApiError,
    LumoAuthAuthenticationError,
    // Deprecated alias for LumoAuthAuthenticationError — kept until 2.0.
    LumoAuthAuthError,
    LumoAuthPermissionDeniedError,
    LumoAuthNotFoundError,
    LumoAuthRateLimitError,
    LumoAuthValidationError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthApprovalNotDeliveredError,
    type ApprovalNotDeliveredReason,
    LumoAuthBudgetExceededError,
    LumoAuthLimitExceededError,
    LumoAuthTooManyPendingApprovalsError,
    // The contract's error-answer rules, for SDK code that reads an answer
    // without HttpClient (token and attestation endpoints).
    errorBodyCode,
    errorFromBodyCode,
    retryAfterSeconds,
} from './errors';

// ─── Utilities ────────────────────────────────────────────────────────
export {
    PermissionCache,
    permissionCacheOptions,
    PERMISSION_CACHE_MAX_TTL_MS,
    PERMISSION_CACHE_MAX_ENTRIES,
    type CacheOptions,
} from './utils/cache';

// ─── DPoP (RFC 9449) transport ────────────────────────────────────────
// The proof signer lives in @lumoauth/agent (node:crypto). These are the
// crypto-free parts: the provider interface, the header pair and the fetch
// wrapper with the `use_dpop_nonce` retry.
export {
    fetchWithDpop,
    buildDpopHeaders,
    dpopHtu,
    DPOP_SCHEME,
    DPOP_NONCE_HEADER,
    USE_DPOP_NONCE,
    type DpopProofProvider,
    type DpopProofRequest,
    type DpopHeadersInput,
    type FetchWithDpopOptions,
    type DpopRequestInit,
    authorizedFetch,
    type AuthorizedFetchOptions,
} from './utils/dpop';
// The DPoP proof signer on Web Crypto (also for edge runtimes).
export { WebCryptoDpopSigner, type WebCryptoDpopSignerOptions } from './utils/dpop-signer';
export { checkAuthorizationDetails, type AuthorizationDetail } from './utils/authorization-details';
export {
    signOutDecision,
    signOutAllowedOrigins,
    signOutConfirmationPage,
    type SignOutDecision,
    type SignOutRequest,
    type SignOutConfirmationPage,
} from './utils/sign-out';

// ─── W3C Trace Context ────────────────────────────────────────────────
// `traceparent` on the requests of a server-side client. Browser code does
// not wrap its fetch and sends none.
export {
    newTraceparent,
    isValidTraceparent,
    traceIdOf,
    traceFetch,
    pinTrace,
    resolveTraceparent,
    traceparentFromOpenTelemetry,
    TRACEPARENT_HEADER,
    type TraceparentProvider,
    type TraceFetchOptions,
} from './utils/trace';
export { INSPECT, debugText, publicId } from './utils/debug';
export { MAX_REDIRECTS, sameOriginRedirects, serverFetch } from './utils/redirect';
export { tokenDestination } from './utils/token-destination';
export type { TokenDestinationOptions, TokenRequestInit } from './utils/token-destination';

// The limits of size and time for answers that the SDK reads, the cache of
// an issuer's signing keys, and the check of a credential's characters. For
// the other packages of the SDK.
export { MAX_ANSWER_BYTES, MAX_DOCUMENT_BYTES, DOCUMENT_LIMITS, boundedFetch, type BoundedFetchOptions } from './utils/bounded-fetch';
export { KeySetCache, KEY_SET_RETRY_MS, keySizeAccepted } from './utils/key-set';
export { assertCredential, assertCredentialGiven } from './utils/credential';

// ─── Environment names ────────────────────────────────────────────────
export { readEnv, pickEnv, firstSet, envFlag } from './utils/env';

// ─── HTTP ─────────────────────────────────────────────────────────────
// Exported so @lumoauth/client and @lumoauth/backend can construct the
// modules above against their own credential model.
export {
    HttpClient,
    ORGANIZATION_API_KEY_PREFIX,
    // HTTP Basic client authentication with the raw client id and secret,
    // the form that LumoAuth's token endpoint reads.
    basicAuthorization,
    type HttpClientConfig,
    type HttpRequestOptions,
    type CredentialSource,
} from './utils/http';

// What an application's caller gets when a request to LumoAuth failed
// (sdk-contract/vectors/upstream-failure.json).
export {
    lumoAuthFailureAnswer,
    logLumoAuthFailure,
    tokenRequestFailureAnswer,
    refusedByInvalidGrant,
    withoutCredentials,
    type LumoAuthFailureAnswer,
    type LumoAuthFailureOptions,
    type LumoAuthFailureLogger,
    type LumoAuthCredentialOwner,
} from './utils/upstream-failure';
