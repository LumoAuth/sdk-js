// ─── @lumoauth/agent — the agent SDK ─────────────────────────────────
//
// Two layers:
//   - `LumoAgent` — high-level client (client-credentials auth, ask/
//     isAllowed, jit/delegation/approvals/mcp namespaces). Python parity
//     with `lumoauth.LumoAuthAgent`.
//   - `AAuthClient` + signing/verify primitives — the AAuth protocol
//     (cryptographic agent identity, RFC 9421 HTTP message signing).
//     Uses `node:crypto`, therefore Node-only (>= 18).

export {
    LumoAgent,
    type LumoAgentOptions,
    type EnrollOptions,
    type TokenForUserOptions,
    type UserAuthorizationRequest,
    type UserAuthorization,
    type UserAuthorizationToken,
    type UserAuthorizationPoll,
    type RequireUserAuthorizationOptions,
} from './agent';

// ─── Enrollment by code ───────────────────────────────────────────────
// `LumoAgent.enroll()` does the whole flow. These are its parts, for a tool
// that shows the code in its own interface or reads a stored enrollment.
export {
    enrollmentPaths,
    enrollmentHome,
    enrollmentProfile,
    readStoredEnrollment,
    writeStoredEnrollment,
    findStoredEnrollments,
    hasStoredEnrollment,
    newEnrollmentKey,
    keyFingerprint,
    type StoredEnrollment,
    type EnrollmentPaths,
    type EnrollmentAddress,
    type LoadedEnrollment,
} from './enrollment';
export {
    type EnrollmentCapability,
    type EnrollmentCapabilityRisk,
    type StartEnrollmentRequest,
    type EnrollmentStart,
    type EnrollmentCodeInfo,
    type EnrolledAgent,
    type EnrollmentPoll,
} from '@lumoauth/shared';

// ─── W3C Trace Context ────────────────────────────────────────────────
// Every request of `LumoAgent` and `AAuthClient` carries `traceparent`.
// Start one trace for several calls with `newTraceparent()`.
export { newTraceparent, isValidTraceparent, traceIdOf, traceFetch, type TraceparentProvider } from '@lumoauth/shared';

// ─── Tool-call receipts and usage tracking ────────────────────────────
export {
    argumentsSha256,
    callCanonicalJson,
    callDigest,
    canonicalArgumentsJson,
    toolCallReceipt,
    tokensFromUsage,
    type ToolCallReceipt,
    type ToolCallReceiptInput,
    type ToolCallDecision,
    type ToolCallOutcome,
    type TrackedUsage,
} from '@lumoauth/shared';

// ─── Transaction tokens ───────────────────────────────────────────────
export { TRANSACTION_TOKEN, type TransactionToken, type RequestTransactionTokenOptions } from '@lumoauth/shared';
export {
    verifyTransactionToken,
    type TransactionTokenClaims,
    type VerifyTransactionTokenOptions,
} from './transaction-token';
export { TokenVault, type VaultConnection, type ConnectionToken, type ConnectionTokenOptions } from './vault';

export {
    AAuthClient,
    type AAuthClientOptions,
    type AAuthTokenResponse,
    type AAuthAuthorizationRequired,
    type AAuthIssuerMetadata,
    type AAuthAgentMetadata,
    type AAuthResourceMetadata,
} from './client';

export {
    generateKeypair,
    jwkThumbprint,
    publicJwkFromPrivateKey,
    type AAuthJwk,
    type AAuthKeypair,
} from './keys';

export {
    signRequest,
    buildSignatureBase,
    signatureParams,
    signSignatureBase,
    verifySignatureBase,
    contentDigestSha256,
    generateNonce,
    AAUTH_COVERED_COMPONENTS,
    type SignRequestOptions,
} from './signing';

export {
    verifyAuthToken,
    decodeJwt,
    type AAuthTokenClaims,
    type VerifyAuthTokenOptions,
} from './verify';

// ─── private_key_jwt client assertions (RFC 7523) ─────────────────────
export {
    ClientAssertionSigner,
    CLIENT_ASSERTION_TYPE,
    CLIENT_ASSERTION_TYP,
    MAX_ASSERTION_LIFETIME_SECONDS,
    issuerFor,
    type ClientAssertionAlgorithm,
    type ClientAssertionJwk,
    type ClientAssertionSignerOptions,
} from './client-assertion';

// ─── DPoP (RFC 9449) ──────────────────────────────────────────────────
export {
    DpopProofSigner,
    dpopAth,
    type DpopAlgorithm,
    type DpopJwk,
    type DpopProofSignerOptions,
} from './dpop';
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
} from '@lumoauth/shared';

// ─── Workload Authorization Grant ─────────────────────────────────────
// `LumoAgent.requestWorkloadGrant()` / `redeemWorkloadGrant()`: the
// constants, the result of a request, and the options of both calls.
export {
    WORKLOAD_GRANT,
    type WorkloadGrant,
    type RequestWorkloadGrantOptions,
    type RedeemWorkloadGrantOptions,
    type TokenResponse,
} from '@lumoauth/shared';

// ─── Agent capability matching (as the server does it) ────────────────
export { normalizeCapability, capabilityCovers, anyCapabilityCovers } from './capabilities';

// ─── Workload attestation ─────────────────────────────────────────────
export { attestWorkload, type AttestWorkloadOptions, type AttestWorkloadResult } from './attest';

// ─── Core access token (at+jwt) verification, resource-server side ────
export {
    verifyAccessToken,
    createAccessTokenVerifier,
    verifyDpopProof,
    dpopMaxAgeSeconds,
    parseAuthorizationHeader,
    accessTokenScopes,
    AccessTokenError,
    JwksCache,
    InMemoryDpopReplayCache,
    type AccessTokenClaims,
    type ActorClaim,
    type SubjectOrigin,
    type AccessTokenVerifier,
    type AccessTokenVerifierOptions,
    type VerifyAccessTokenOptions,
    type IncomingDpopProof,
    type IncomingRequest,
    type DpopReplayCache,
    type VerifyDpopProofOptions,
    type VerifiedDpopProof,
} from './access-token';

// ─── Bearer authentication for an API ─────────────────────────────────
// The core of `requireAccessToken` (@lumoauth/express) and
// `withAccessToken` (@lumoauth/nextjs), for a framework without a package.
export {
    createBearerAuthenticator,
    resourceMetadataUrl,
    type AccessTokenAuthOptions,
    type AccessTokenPrincipal,
    type BearerAuthenticator,
    type BearerResult,
    type BearerRefusal,
    type IncomingBearerRequest,
} from './bearer';

// ─── JIT token verification (resource-server side) ────────────────────
export {
    verifyJitToken,
    JitTokenError,
    type JitTokenErrorCode,
    type JitAuthorizationDetail,
    type VerifiedJitToken,
    type VerifyJitTokenOptions,
} from './jit-token';

export { AAuthError } from './errors';

// The shared error taxonomy, so agent code can catch these without a direct
// dependency on @lumoauth/shared.
export {
    LumoAuthError,
    LumoAuthApiError,
    LumoAuthAuthenticationError,
    LumoAuthPermissionDeniedError,
    LumoAuthNotFoundError,
    LumoAuthRateLimitError,
    LumoAuthValidationError,
    LumoAuthConfigError,
    LumoAuthNetworkError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthApprovalNotDeliveredError,
    LumoAuthBudgetExceededError,
    LumoAuthLimitExceededError,
    LumoAuthTooManyPendingApprovalsError,
    type ApprovalNotDeliveredReason,
    type ApprovalResult,
    type ApprovedResult,
    type ApprovalStatus,
    type ApprovalRequestResult,
    type ApprovalAuthorizationDetails,
    type RedeemApprovalRequest,
    type ApprovalRedemption,
    type CreateApprovalRequest,
    type RequireApprovalRequest,
    type RequestAndWaitApprovalRequest,
    type CallToApprove,
    type RedeemJitGrantRequest,
    type JitRedemption,
    type AgentMcpToolDecision,
    type AgentCallOptions,
    type AgentBudget,
    type UsageReport,
    type UsageReportResult,
    type McpAuthorizeToolOptions,
    type McpSubject,
    type McpSubjectType,
    type McpToolDecision,
    type McpToolResource,
    type AuthorizationDetail,
} from '@lumoauth/shared';
