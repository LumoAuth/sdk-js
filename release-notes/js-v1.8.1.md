# LumoAuth JavaScript SDK v1.8.1 (`js-v1.8.1`)

**Release Date:** November 28, 2026  
**Tag:** `js-v1.8.1`

## Packages Updated

| Package | Version |
| :--- | :--- |
| `@lumoauth/agent` | `1.8.1` |
| `@lumoauth/backend` | `1.8.1` |
| `@lumoauth/client` | `1.8.1` |
| `@lumoauth/express` | `1.8.1` |
| `@lumoauth/nextjs` | `1.8.1` |
| `@lumoauth/react` | `1.8.1` |
| `@lumoauth/shared` | `1.8.1` |
| `create-lumo-agent` | `1.8.1` |

All seven `@lumoauth/*` packages have code changes. `create-lumo-agent` adds only its `repository` field for npm provenance and moves to `1.8.1` so that all eight keep the same version.

Tag `js-v1.8.0` was never published to npm because the new release workflow passed the tarball path without a leading `./`. `1.8.1` fixes that path and is the first published release after `1.7.0`. These notes cover every change since `js-v1.7.0`.

The new OAuth, CIBA, registration and token vault methods need a LumoAuth server that serves these endpoints:

- `POST /orgs/{orgId}/api/v1/oauth/par`
- `POST /orgs/{orgId}/api/v1/oauth/device_authorization`
- `POST /orgs/{orgId}/api/v1/oauth/bc-authorize`
- `POST /orgs/{orgId}/api/v1/oauth/introspect`
- `POST /orgs/{orgId}/api/v1/connect/register` and `GET /orgs/{orgId}/api/v1/connect/register/{clientId}`
- `POST /orgs/{orgId}/api/v1/agents/{agentId}/attest`
- `GET /orgs/{orgId}/api/v1/agents/me/connections` and `POST /orgs/{orgId}/api/v1/agents/me/connections/{connectionId}/token`

---

## Highlights & Fixes

### 1. Rich Authorization Requests (`authorizationDetails`, RFC 9396) (all `@lumoauth/*` packages)

A scope names a broad kind of access. Authorization details describe one exact action, such as paying one order. Every sign-in path now accepts `authorizationDetails` as a list of objects, each with a non-empty `type`.

- **Where you pass it:** `buildAuthorizationUrl()`, `pushAuthorizationRequest()`, `deviceAuthorization()`, `createRequestObject()`, `exchangeCodeForTokens()`, `refreshToken()`, `signInWithRedirect()` (`@lumoauth/react`), `lumoAuthMiddleware()` (`@lumoauth/express`) and `createRouteHandler()` (`@lumoauth/nextjs`). Express and Next.js also accept a function of the login request so that you can compute details on the server for each sign-in.
- **How it is sent:** as the JSON string `authorization_details` in URLs and pushed requests, or as a JSON array claim inside a JAR request object. `checkAuthorizationDetails()` checks that every item is an object with a non-empty `type`. LumoAuth validates the allowed types and the standard RFC 9396 members (`actions`, `locations`, `datatypes`, `identifier`, `privileges`).
- **Where granted details appear:** `authorization_details` on `TokenResponse`, on verified access token claims from `verifyAccessToken()`, and on `introspect()`. Express exposes them as `req.lumoAuth.authorizationDetails`, and Next.js seals them in the session cookie and exposes them as `(await auth()).authorizationDetails`.
- **Refreshes keep the grant.** A refresh keeps the granted details unless you pass a narrower `authorizationDetails` list to `refreshToken()` or `exchangeCodeForTokens()`. An empty list asks for none.

```ts
const { url, codeVerifier, state } = await lumo.auth.buildAuthorizationUrl({
  redirectUri: 'https://app.example.com/auth/callback',
  authorizationDetails: [
    { type: 'payment_initiation', actions: ['initiate'], identifier: 'order-4711' },
  ],
});
```

### 2. Confidential OAuth 2.0 Flows, PAR, JAR, JARM, DPoP and FAPI 2.0 (`@lumoauth/shared`, `@lumoauth/client`, `@lumoauth/backend`, `@lumoauth/express`, `@lumoauth/nextjs`)

Server applications and browser clients now cover the full set of LumoAuth OAuth 2.0 and FAPI 2.0 flows. Signing and DPoP use Web Crypto, so they run in both Node.js and edge runtimes.

- **Client credentials, introspection and token exchange (`@lumoauth/backend`):**
  - `lumo.auth.clientCredentials({ scope?, resource?, clientSecret?, clientAuth? })` obtains an access token for the application itself.
  - `lumo.auth.introspect(token, { tokenTypeHint?, clientAuth? })` (and `introspectToken()`) checks whether a token is active (RFC 7662).
  - `lumo.auth.tokenExchange()` exchanges a token as the application (RFC 8693), with optional `actorToken`, `resource`, `scope`, `clientAuth` and `dpop`.
- **Client authentication (`clientAuth`):** `applyClientAuthentication()` and `ClientAuthentication` support `client_secret_post`, `client_secret_basic`, `private_key_jwt` (with a key or a per-request assertion function), `attest_jwt_client_auth` (`clientAttestationHeaders()` and `clientAttestationAuth()`), and `none`.
- **PAR (RFC 9126), JAR (RFC 9101) and JARM:**
  - `usePar: true` on `buildAuthorizationUrl()`, Express and Next.js pushes the request first and redirects with only `client_id` and `request_uri`. `pushAuthorizationRequest()` pushes parameters directly.
  - `createRequestObject()` signs parameters into a compact JWS (`typ: oauth-authz-req+jwt`) with RS256–RS512, PS256–PS512 or ES256–ES512. Express and Next.js support `requestObject: true`.
  - `responseMode: 'jwt'` (or `'query.jwt'`) requests a signed authorization response. `verifyAuthorizationResponse()` checks the signature against the organization's JWKS, issuer, audience, expiry and `state`. `'form_post.jwt'` and `'fragment.jwt'` are rejected at configuration time.
- **Device flow (RFC 8628), OpenID CIBA and dynamic registration (RFC 7591 / 7592):**
  - `deviceAuthorization()` and `pollDeviceToken()` are available on both `@lumoauth/client` and `@lumoauth/backend`.
  - `backchannelAuthorize()` and `pollBackchannelToken()` on `@lumoauth/backend` run OpenID CIBA in poll mode. Both polling helpers wait `interval` seconds, add 5 seconds on `slow_down`, respect `AbortSignal`, and raise `LumoAuthApprovalDeniedError` or `LumoAuthApprovalTimeoutError`.
  - `registerClient()` and `getClientConfiguration()` on `@lumoauth/backend` register clients with optional `initialAccessToken` (never sending `secretKey`) and read stored client metadata.
- **Web Crypto JWS and DPoP everywhere:** `@lumoauth/shared` now exports `WebCryptoDpopSigner`, `authorizedFetch()`, `signJws()`, `verifyJwsSignature()`, `decodeJws()`, `publicJwkOf()` and `jwkThumbprint()`. Keys may be PKCS#8 PEM, a private JWK or a Web Crypto key.
  - `@lumoauth/backend` accepts `dpop` in its config to bind token and PAR calls and `getUserInfo(token, { tokenType: 'DPoP' })`.
  - `@lumoauth/express` supports `clientAuth`, `requestObject`, `usePar`, `responseMode` and `dpop`, and adds `req.lumoAuth.fetch()` to call APIs with a DPoP proof when the session is bound.
  - `@lumoauth/nextjs` adds `LUMOAUTH_CLIENT_PRIVATE_KEY`, `LUMOAUTH_CLIENT_KEY_ID`, `LUMOAUTH_DPOP_PRIVATE_KEY`, `clientAuth`, `requestObject`, `usePar`, `responseMode` and `dpop`, and adds `tokenType` and `fetch()` on `auth()`.
- **DPoP transport fixes:** `fetchWithDpop()` keeps an HTTP Basic `Authorization` header on token requests next to the DPoP proof. When `accessToken` is set, it drops conflicting `Authorization` headers so that Bearer and DPoP are never sent together. On a `use_dpop_nonce` retry, the SDK signs a new client assertion.

```ts
// FAPI 2.0 Advanced in Express
import { lumoAuthMiddleware, WebCryptoDpopSigner } from '@lumoauth/express';

const dpop = await WebCryptoDpopSigner.create(process.env.DPOP_PRIVATE_KEY!);

app.use(lumoAuthMiddleware({
  baseUrl: 'https://app.lumoauth.dev',
  organization: 'acme-corp',
  clientId: process.env.LUMOAUTH_CLIENT_ID!,
  clientAuth: { method: 'private_key_jwt', privateKey: process.env.CLIENT_PRIVATE_KEY!, kid: 'ledger-web-2026-11' },
  requestObject: true,
  usePar: true,
  responseMode: 'jwt',
  dpop,
}));
```

### 3. Token Vault, JIT Verification, Capabilities and Agent Improvements (`@lumoauth/agent`, `@lumoauth/shared`)

- **Token vault (`TokenVault`):** `agent.listConnections()` lists the third-party connections (Google, GitHub, Slack, and others) that the agent may use. `agent.getConnectionToken(connectionId, { userId? })` fetches a live provider token for a machine connection or a user-delegated grant. Both calls use the agent's own token (with DPoP when configured), and refresh tokens never leave LumoAuth.
- **Verify JIT tokens in resource servers (`verifyJitToken()`, `JitTokenError`):** checks the signature against the organization's cached JWKS, `typ: JWT`, `alg`, `iss`, `aud` equal to `orgId`, `jit: true`, expiry and `permissions.authorization_details`. When passed `caller` (from `verifyAccessToken()`), it also checks that the JIT token belongs to the same subject and agent. Failures throw `JitTokenError` with code `invalid_jit_token`, `jit_token_not_for_caller` or `jwks_fetch_failed`.
- **Local capability matching:** `agent.hasCapability(name)`, `normalizeCapability()`, `capabilityCovers()` and `anyCapabilityCovers()` match capabilities using the same rules as the server. Names compare in lower-case ASCII with `.` normalized to `:`. `*` covers all actions, and `<prefix>:*` covers nested actions under `<prefix>` without matching `<prefix>` itself.
- **Distributed tracing and abort signals:** `ask()`, `isAllowed()` and `authorizeMcpTool()` now accept `{ traceparent, signal }` (`AgentCallOptions`). A malformed W3C `traceparent` throws `LumoAuthValidationError` before any request leaves the process.
- **Workload attestation updates:** `attestWorkload()` now uses the registered `agents.attest` route and accepts `scope` to request narrower scopes covered by the agent's capabilities. It also accepts `attestationToken` as a function so that a `use_dpop_nonce` retry can fetch a fresh platform token.
- **Approval delivery channels:** `approvals.create()` now returns `delivery: ApprovalDelivery[]` (`'push'`, `'slack'`, `'discord'`, or `[]` on `email_fallback_sent`) so that callers can tell the user where the prompt was sent.

```ts
const connections = await agent.listConnections();
const { accessToken } = await agent.getConnectionToken(connections[0].connectionId, {
  userId: 'ada@acme.com',
});
```

### 4. Delegation Consent Redesign and Depth Limit (`@lumoauth/shared`, `@lumoauth/agent`, `@lumoauth/backend`)

A person consents to an **application** of the organization, never to the agent itself. The delegation consent flow now reflects that rule:

- **Application credentials for consent:** `LumoAgent` accepts `application: { clientId, clientSecret?, redirectUri? }`. `LumoAuthBackend` uses its configured `clientId`, `clientSecret` and `redirectUri`.
- **PKCE consent builder:** `delegation.buildConsentUrl(sessionId, { scopes?, offlineAccess?, state? })` returns `{ url, state, codeVerifier }`. `handleConsentCallback(sessionId, code, state)` verifies `state` and redeems the code as the application.
- **`getConsentUrl()` is deprecated and throws.** It built a consent URL naming the agent as the OAuth client, which LumoAuth does not accept.
- **Server-side revocation:** `revoke(sessionId)` revokes the user's refresh token as the application (ending all delegated tokens from that grant) and returns `true`. Without `application` or a refresh token, it clears only local state and returns `false`.
- **Delegation depth moves to 5:** `MAX_DELEGATION_DEPTH` increases from `3` to `5`. A sixth actor throws `LumoAuthApiError` with code `delegation_depth_exceeded`.
- **Exchange client authentication:** `DelegationModule` accepts `clientAuthentication` (`'none'`, `'client_secret_basic'`, `'client_secret_post'`, or `'private_key_jwt'` with a per-request `clientAssertion` function).

### 5. Sign-Out Protection, Next.js Bearer Routes and Session Hardening (`@lumoauth/shared`, `@lumoauth/client`, `@lumoauth/react`, `@lumoauth/express`, `@lumoauth/nextjs`)

- **Cross-site sign-out protection (`signOutDecision()`, `signOutConfirmationPage()`, `signOutAllowedOrigins()`):** Express `/auth/logout` and Next.js `/api/auth/logout` now check `Sec-Fetch-Site` and `Origin`. Third-party sites can no longer sign users out with an image tag, link or hidden form.
  - `GET` with `Sec-Fetch-Site: same-origin` or `none` signs out at once.
  - Any other `GET` renders an uncached, unframeable confirmation page ("Do you want to sign out?") with a button that posts to the logout route.
  - `POST` from the app's own origin (or an origin listed in `logoutAllowedOrigins` for Express or `signOutAllowedOrigins` for Next.js) signs out; any other `POST` answers `403 forbidden`.
- **Bearer token verification in Next.js API routes (`withBearerToken()`, `verifyBearerRequest()`):** verifies `Authorization: Bearer` and `DPoP` tokens locally on the Node.js runtime against the organization's JWKS. It requires `resource` (`aud`) and supports optional `requiredScope` and `requireDpop`. It returns RFC 6750 `401`, `403` and `503` responses with `WWW-Authenticate` headers.
- **Next.js session and entry-point fixes:**
  - `/api/auth/session` now returns only `{ accessToken, expiresAt }` with `Cache-Control: no-store` (never `idToken`). It refreshes expiring access tokens before answering and clears the cookie when refresh is rejected. Set `sessionRoute: false` to disable the route (`404`; the default when DPoP is enabled).
  - `lumoAuthMiddleware()` now shares `refreshServerSession()` with `/api/auth/session`, sending `clientSecret`, `clientAuth` and `dpop` during refreshes.
  - `/api/auth/logout` revokes the refresh token (or access token when absent), passes `id_token_hint`, and supports same-origin `?return_to=/path`.
  - `<LumoAuthNextProvider>` reads `NEXT_PUBLIC_LUMOAUTH_DOMAIN` and `NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN` from the environment automatically.
  - `@lumoauth/nextjs/server` now enforces `server-only` and re-exports the SDK error classes plus `AccessTokenError` so `instanceof` checks work in server code.
- **Express session, proxy and authorization fixes:**
  - `/auth/callback` now awaits `req.session.regenerate()` before saving tokens, so tokens are never written under the pre-login session ID and store errors pass to your Express error handler.
  - `postLogoutRedirect` now resolves relative paths (such as `'/'`) against the request origin (respecting `trust proxy`) before calling the LumoAuth end-session endpoint.
  - New `authorizationParams` option (object or `(req) => object`) adds extra parameters such as `organization`, `login_hint`, `prompt`, `acr_values`, `max_age` and `resource`. It blocks reserved OAuth parameters (`response_type`, `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge`, `code_challenge_method`, `response_mode`).
- **Browser storage, cross-tab channel and React updates:**
  - `BroadcastChannel` now sends tokens only for `sessionStorageAdapter()` and `localStorageAdapter()`. For `memoryStorageAdapter()`, `cookieStorageAdapter()` and custom stores (unless `broadcastTokens: true`), it sends only change and sign-out signals.
  - `cookieStorageAdapter()` re-reads the session endpoint when the token is near expiry instead of refreshing in the browser, and a stale token no longer signs the tab out.
  - `<AuthCallback>` accepts `navigate` and finishes sign-in without a full page reload when using `memoryStorageAdapter()` (`TokenStorage.survivesReload`).
  - `signInWithRedirect()` accepts `loginHint`, `prompt`, `acrValues`, `maxAge`, `resource` and `authorizationDetails`.
  - `<UserButton>` ("Manage account") and `<SignIn>` ("Forgot password?") append `?orgId=<orgId>` on the LumoAuth host (omitted on custom domains).
  - `authStrategy: 'password'` and `auth.passwordGrant()` are deprecated with a one-time warning because LumoAuth does not offer the password grant.

### 6. Error Taxonomy, Poppy 503 Relay, ABAC Shape and Environment Defaults (`@lumoauth/shared`, `@lumoauth/backend`, `@lumoauth/express`, `@lumoauth/nextjs`)

- **Body-code error mapping (`errorBodyCode()`, `errorFromBodyCode()`, `retryAfterSeconds()`):** four response body codes now determine the error class on any HTTP status while preserving the real `statusCode`:
  - `invalid_client` → `LumoAuthAuthenticationError`
  - `unauthorized_client`, `access_denied` → `LumoAuthPermissionDeniedError`
  - `budget_exceeded` → `LumoAuthBudgetExceededError`
- **`LumoAuthBudgetExceededError` extends `LumoAuthRateLimitError`:** `retryAfter` holds the seconds until the budget window resets, and code catching `LumoAuthRateLimitError` catches budget errors too. `Retry-After` parses both seconds and HTTP dates, and no SDK call retries `429` automatically.
- **Poppy verification errors answer `503`:** when LumoAuth is unreachable or rejects your application (401, 403, 404 or 429), `poppySession()` and `withPoppySession()` / `verifyPoppyRequest()` now return `503` with `{"error":"temporarily_unavailable"}` via `poppyUnavailableRelay()` instead of `500`. Both helpers add an `onError` hook and log one `console.error` line via `describePoppyVerificationError()` by default. Configuration errors (`LumoAuthConfigError`) still pass to `next(err)` or throw.
- **ABAC `getMyAttributes()` schema fix:** `AbacUserAttributesResponseSchema` now matches the server's `{ user_id, attributes }` payload instead of a flat record.
- **Backend environment defaults:** `LumoAuthBackend` now falls back to `LUMOAUTH_URL` for `baseUrl` and `LUMOAUTH_CUSTOM_DOMAIN` for `customDomain`.

### 7. npm Trusted Publishing and Internal Ranges (all packages)

- Added `.github/workflows/release.yml` and `.github/release/check-tarballs.mjs` so that releases build, verify tarballs against git, publish through npm Trusted Publishing (OIDC) with SLSA provenance attestations, and run `npm audit signatures`.
- Added the `repository` field (`git+https://github.com/LumoAuth/sdk-js.git` with each package's `directory`) to all eight `package.json` files.
- Internal dependency ranges move to `^1.8.1`, and `@lumoauth/nextjs` adds `@lumoauth/agent@^1.8.1` for `withBearerToken()`:

| Package | Requires |
| :--- | :--- |
| `@lumoauth/agent` | `@lumoauth/shared@^1.8.1` |
| `@lumoauth/backend` | `@lumoauth/shared@^1.8.1` |
| `@lumoauth/client` | `@lumoauth/shared@^1.8.1` |
| `@lumoauth/express` | `@lumoauth/backend@^1.8.1`, `@lumoauth/shared@^1.8.1` |
| `@lumoauth/nextjs` | `@lumoauth/agent@^1.8.1`, `@lumoauth/client@^1.8.1`, `@lumoauth/react@^1.8.1`, `@lumoauth/shared@^1.8.1` |
| `@lumoauth/react` | `@lumoauth/client@^1.8.1` |

---

## Upgrade Notes

- **Switch delegation consent calls from `getConsentUrl()` to `buildConsentUrl()`.** `getConsentUrl()` is deprecated and now throws. Pass `application: { clientId, clientSecret?, redirectUri? }` to `LumoAgent`, call `await agent.delegation.buildConsentUrl(sessionId, { scopes, offlineAccess })`, and pass `state` to `handleConsentCallback(sessionId, code, state)`.
- **Update callers of `abac.getMyAttributes()`.** The method now returns `{ user_id, attributes }` instead of a flat attribute map. Read attributes from `result.attributes`.
- **Update Poppy error handling if you relied on `500` or Express `next(err)`.** `poppySession()` and `withPoppySession()` now return `503` `{"error":"temporarily_unavailable"}` on verification failures. Use the new `onError` option to forward errors to your own logger or alert pipeline.
- **Check `instanceof LumoAuthBudgetExceededError` before `LumoAuthRateLimitError`.** Because `LumoAuthBudgetExceededError` now extends `LumoAuthRateLimitError`, placing the rate-limit branch first will match budget errors too.
- **Check `catch` blocks for OAuth errors.** Responses with body code `invalid_client` now throw `LumoAuthAuthenticationError`, and `unauthorized_client` or `access_denied` throw `LumoAuthPermissionDeniedError`, even when the HTTP status is `400`.
- **Review sign-out links and cross-origin sign-out forms.** Same-origin links and forms keep working unchanged. Cross-site `GET` requests to `/auth/logout` or `/api/auth/logout` now show a confirmation page, and cross-origin `POST` requests return `403` unless you list the origin in `logoutAllowedOrigins` (Express) or `signOutAllowedOrigins` (Next.js). Behind a proxy in Express, set `app.set('trust proxy', …)` so that origin checks and relative `postLogoutRedirect` paths use the public origin.
- **Register the absolute `postLogoutRedirect` URL in Express.** Relative paths such as `'/'` are now resolved against the request origin and sent to LumoAuth's end-session endpoint. Register the full URL (for example `https://app.example.com/`) on the OAuth client.
- **Do not expect `idToken` from Next.js `/api/auth/session`.** The route now returns only `{ accessToken, expiresAt }`. When DPoP is enabled, the route defaults to off (`404`) and `sessionRoute: true` is rejected.
- **Import Next.js error classes from `@lumoauth/nextjs/server` in server code.** `@lumoauth/nextjs/server` now enforces `server-only`. Plain Node.js scripts or tests importing it must pass `--conditions=react-server`.
- **Check `LUMOAUTH_URL`, `LUMOAUTH_CUSTOM_DOMAIN`, `NEXT_PUBLIC_LUMOAUTH_DOMAIN` and `NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN`.** `LumoAuthBackend` and `<LumoAuthNextProvider>` now read these variables when the matching option or prop is omitted. Remember that a custom domain from either source takes precedence over `baseUrl` / `domain`.
- **Do not rely on pre-login Express session data surviving sign-in.** Because `/auth/callback` now awaits `req.session.regenerate()` before writing tokens, data stored on the session before login does not carry over.
- **Migrate away from `authStrategy="password"` and `passwordGrant()`.** LumoAuth does not offer the resource owner password grant; use PKCE and `signInWithRedirect({ loginHint })` instead.
- **An install can update more than one package.** Each package now requires `^1.8.1` of its internal `@lumoauth/*` dependencies, and `@lumoauth/nextjs` now depends on `@lumoauth/agent@^1.8.1`. If you pin one of them with `overrides`, remove the pin.
- No third-party dependencies changed. `package-lock.json` changes only the workspace versions, the internal ranges and the new `@lumoauth/agent` link under `@lumoauth/nextjs`.

---

## Documentation & Tests

- Updated the workspace `README.md` and every package README (`agent`, `backend`, `client`, `express`, `nextjs`, `react`, `shared`) with guides, option tables, error mappings and troubleshooting rows for the new features in this release.
- Added 42 new test files across all seven packages:
  - `@lumoauth/shared`: `authorization-details`, `client-attestation`, `device-flow`, `dpop-transport`, `fapi`, `jarm`, `jose`, `oauth-errors`, `par`, `sign-out-rule`.
  - `@lumoauth/agent`: `budget-and-attest`, `capabilities`, `delegation-consent`, `dpop-nonce-retry`, `jit-token`, `traceparent`, `vault`.
  - `@lumoauth/backend`: `auth`, `authorization-details`, `environment`, `oauth-flows`, `request-object`, `token-exchange-dpop`.
  - `@lumoauth/express`: `authorization-details`, `authorize-and-origin`, `fapi`, `jarm`, `par`, `session-id`, `sign-out-rule`.
  - `@lumoauth/nextjs`: `authorization-details`, `bearer`, `fapi`, `jarm`, `par`, `provider-env`, `refresh`, `server-entry`, `session-route`, `sign-out-rule`.
  - `@lumoauth/react`: `sign-in-redirect`, `token-storage`.
- Expanded existing tests for contract vectors, custom domains, delegation, approvals, HTTP errors, browser storage, cross-tab sync, Poppy verification and access token verification.
- The `test` scripts of `@lumoauth/nextjs` and `@lumoauth/react` now build the new modules (`bearer`, `provider`, `refresh`, `session-fetch`, `url`) into `tests/.build`.
- The seven suites run 879 tests. All of them pass.

---

## Commit Log (`js-v1.7.0..js-v1.8.1`)

- `9e945b6` — `release: @lumoauth/*@1.8.1 + create-lumo-agent@1.8.1`
- `4dbd073` — `Fix syntax error`
- `eb3455f` — `feat: add support for RFC 9396 authorization details in sign-in flows`
- `2f5f8b7` — `Add comprehensive tests for OAuth error handling, JARM, and JWS signing`
- `e7b22c5` — `feat: add poppy relay functions for unavailable requests and verification errors`
- `fda4aad` — `Merge branch 'main' of github-lumo:LumoAuth/sdk-js`
- `4f806f6` — `release: add release notes for v1.7.0 with package updates, highlights, and upgrade notes`
- `724d23c` — `Merge pull request #9 from LumoAuth/release/js-1.7.0`
