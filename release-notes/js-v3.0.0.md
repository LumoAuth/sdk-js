# LumoAuth JavaScript SDK v3.0.0 (`js-v3.0.0`)

**Release Date:** December 25, 2026  
**Tag:** `js-v3.0.0`

## Packages Updated

| Package | Version |
| :--- | :--- |
| `@lumoauth/agent` | `3.0.0` |
| `@lumoauth/backend` | `3.0.0` |
| `@lumoauth/client` | `3.0.0` |
| `@lumoauth/express` | `3.0.0` |
| `@lumoauth/nextjs` | `3.0.0` |
| `@lumoauth/react` | `3.0.0` |
| `@lumoauth/shared` | `3.0.0` |
| `create-lumo-agent` | `3.0.0` |

All eight packages have changes. These notes cover every change since `js-v2.0.0`.

This is a major version. It adds LumoAuth Guard, enrollment by code, and access token checks for your own API. It also makes approvals, permission checks and requests stricter by default. Read [Upgrade Notes](#upgrade-notes) before you upgrade.

These changes affect the most applications:

- `approvals.require()` returns only for an approval, and it spends one use of that approval.
- Permission answers are no longer cached by default.
- A token goes to another origin only when you list that origin.
- Express and Next.js answer `502` or `503` when LumoAuth gave no result.
- Every package needs Node 20 or newer.

Enrollment, tool-call receipts and the redemption of approvals and JIT grants need a LumoAuth server that has these endpoints. `approvals.require()` redeems by default, so it needs the redemption endpoint too.

---

## Highlights & Fixes

### 1. LumoAuth Guard (`@lumoauth/agent/guard`)

The Guard puts a check in front of every tool call that goes through your wrapped tools. Each call is allowed, waits for a person, or is blocked. The check reads the tool's name, its description, your label, the arguments, and the capabilities that LumoAuth grants the agent.

```bash
npm install @lumoauth/agent
npx lumoauth-guard setup --url https://app.lumoauth.dev/orgs/acme/portal
```

```ts
import { guardTools } from '@lumoauth/agent/guard/ai-sdk';

const tools = guardTools({ getWeather, sendEmail, deleteCustomer });
```

| Framework | Import |
| :--- | :--- |
| Plain tools | `@lumoauth/agent/guard` |
| Vercel AI SDK | `@lumoauth/agent/guard/ai-sdk` |
| LangChain.js and LangGraph.js | `@lumoauth/agent/guard/langchain` |
| OpenAI Agents SDK | `@lumoauth/agent/guard/openai-agents` |
| Mastra | `@lumoauth/agent/guard/mastra` |
| Claude Agent SDK | `@lumoauth/agent/guard/claude-agent-sdk` |

- **Set-up:** `npx lumoauth-guard setup` enrolls the agent and asks for a preset. By default, reads are allowed, writes ask a person, and destructive calls are blocked. The other commands are `status`, `selftest`, `lock` and `unlock`.
- **Approvals:** an approval is for one exact call. If the arguments change before the run resumes, the Guard refuses the call. After an approval the Guard checks the call again, so a suspended agent, a protected path or the budget still stops it.
- **Agents inside tools:** when a tool runs another agent, the calls of that agent belong to the session of the outer call. Wrap the tools of the inner agent as well.
- **Files:** credential stores and the Guard's own files are blocked. A write to a file that can run code later asks a person first.
- **Dependencies:** each framework is an optional peer dependency.

The Guard is not a sandbox, and it does not detect injected text. A tool that you did not wrap is not checked. The rules for Windows paths are tested on Linux only.

See [Check every tool call with LumoAuth Guard](../packages/agent/README.md#check-every-tool-call-with-lumoauth-guard).

### 2. Enroll an Agent by Code (`@lumoauth/agent`)

`LumoAgent.enroll({ capabilities })` gives a machine its agent identity without a secret in an environment file. The machine creates a key pair and shows a link, a code and the fingerprint of the key. A person compares the fingerprint and approves in the portal. The private key never leaves the machine.

```ts
const agent = await LumoAgent.enroll({ name: 'invoice-bot', capabilities: ['invoices:read'] });

// Later, in any process on this machine:
const same = new LumoAgent();
```

- **New on `LumoAgent`:** `LumoAgent.enroll()`, `agent.enrollment`, and the options `profile` and `home`.
- **For your own interface:** `agents.startEnrollment()`, `agents.pollEnrollment()`, `enrollmentPaths`, `readStoredEnrollment`, `findStoredEnrollments` and `keyFingerprint`.
- **Variables:** `LUMOAUTH_AGENT_PROFILE` and `LUMOAUTH_HOME`.

See [Enroll a machine](../packages/agent/README.md#enroll-a-machine).

### 3. Accept Access Tokens in Your API (`@lumoauth/express`, `@lumoauth/nextjs`, `@lumoauth/agent`, `@lumoauth/backend`)

`requireAccessToken({ audience })` for Express and `withAccessToken({ audience }, handler)` for Next.js route handlers verify LumoAuth access tokens in your process. They check the token type, the signature, the issuer, the audience, the expiry and the DPoP binding.

```ts
app.use('/api', requireAccessToken({ audience: 'https://api.acme.com' }));

app.get('/api/orders', (req, res) => {
  res.json({ caller: req.principal!.sub, scopes: req.principal!.scopes });
});
```

- **Audience:** it is required, as the option or as `LUMOAUTH_AUDIENCE`. Without it the middleware throws `LumoAuthConfigError` when the application starts.
- **Other frameworks:** `createBearerAuthenticator()` of `@lumoauth/agent` makes the same check.
- **Options:** the bearer middleware of every package takes `dpopMaxAgeSeconds`, `replayCache` and `resourceMetadata`. The last one is the address of your protected resource metadata (RFC 9728), which each `401` challenge then carries.
- **`@lumoauth/backend`:** it now exports `verifyAccessToken`, `createAccessTokenVerifier`, `AccessTokenError`, `JwksCache` and `InMemoryDpopReplayCache` of `@lumoauth/agent`.

See [Accept access tokens in an API](../packages/express/README.md#accept-access-tokens-in-an-api).

### 4. One Approval, One Action (`@lumoauth/shared` and every package with `approvals`)

`approvals.require()` now returns only when the person approved and LumoAuth recorded one use of the approval. The action after it therefore runs once. `approvals.requestAndWait()` is the new call for code that handles a denial as a normal case. It returns the outcome as a value and never redeems.

```ts
const call = { name: 'refund_order', arguments: { order: 'order_8841', amount: '50.00', currency: 'USD' } };

await agent.approvals.require({
  taskId: 'refund-order-8841',
  reason: 'The customer reported a damaged item in order 8841',
  onBehalfOf: 'ada@acme.com',
  call,
});
await refundOrder(call.arguments); // runs only after LumoAuth recorded the use
```

- **Ask the owner:** leave `onBehalfOf` out, and LumoAuth asks the owner of the agent. The result of `create()` has `approvalUrl`, the page where the owner answers. `onCreated` receives the same result before the wait starts.
- **Bind an approval to a call:** `call` sends the SHA-256 digest of the tool name and the arguments. The arguments stay in your process. `callDigest()` and `callCanonicalJson()` return the digest and the text that is hashed.
- **State the facts:** `authorizationDetails` holds the type, the actions, the amount and the currency of the action. `expiresIn` sets the time to answer, in seconds.
- **Redeem yourself:** `approvals.redeem(token, { callSha256?, amount?, currency? })` spends one use right before the action. A refusal throws with a `code` such as `grant_used`, `call_mismatch` or `amount_mismatch`.
- **JIT grants:** `jit.redeem({ token })` and `jit.redeem({ grantId })` do the same for a just-in-time grant.
- **Limits:** `LumoAuthLimitExceededError` and `LumoAuthTooManyPendingApprovalsError` are new classes for status 429. Both extend `LumoAuthRateLimitError`.

See [One approval, one action](../README.md#one-approval-one-action).

### 5. More for Agents (`@lumoauth/agent`)

- **Agent API keys:** `LumoAgent` accepts an agent API key (`agk_…`) as the option `apiKey` or as `LUMOAUTH_AGENT_API_KEY`. Calls that need an access token throw `LumoAuthConfigError` for such an agent, for example `mcp.getToken()`.
- **`agent.ensureAuthenticated()`:** resolves when the agent can call LumoAuth, and returns no token.
- **Model usage:** with `reportUsage: true` or `LUMOAUTH_REPORT_USAGE=1`, `agent.trackUsage(answer)` adds up token counts and reports them in the background. Token and cost budgets then include them. `agent.flushUsage()` reports at once. Tracking is off by default.
- **Tool-call receipts:** `agent.reportToolCalls(receipts)` sends one receipt for each tool call to the audit log. A receipt holds a digest of the arguments and never the arguments. `toolCallReceipt()` builds one.
- **User authorization:** `agent.requireUserAuthorization({ loginHint, authorizationDetails })` asks a named user to authorize one action (CIBA). It returns a short-lived token for that action, and only after an approval.
- **Tasks:** `jit.createTask({ parentTaskId })` names the task of the agent that handed the work over.

### 6. Transaction Tokens and ID-JAG (`@lumoauth/shared`, `@lumoauth/backend`, `@lumoauth/agent`)

- **Transaction tokens:** `auth.requestTransactionToken(subjectToken, { purpose, scopes })` and `agent.requestTransactionToken()` exchange the token of an incoming request for one that lasts 300 seconds. An internal service checks it with `verifyTransactionToken(token, { issuer })` of `@lumoauth/agent`.
- **Cross App Access:** `auth.requestIdentityAssertion(idToken, audience, { scopes, resource })` exchanges the user's ID token for an identity assertion for another authorization server. `auth.redeemIdentityAssertion(assertion, { scopes })` exchanges an assertion for an access token.
- **New constants:** `TRANSACTION_TOKEN` and `IDENTITY_ASSERTION`.

### 7. Trace Context (`@lumoauth/agent`, `@lumoauth/backend`, `@lumoauth/nextjs`, `@lumoauth/shared`)

Every request of a server-side client carries a W3C `traceparent` header. LumoAuth stores the trace ID with each audit event. The value comes from the `traceparent` option of the call, then `traceparentProvider`, then the current OpenTelemetry span, and otherwise from a new trace. The SDK does not depend on OpenTelemetry, and browser code sends no such header.

New: `newTraceparent()`, `isValidTraceparent()`, `traceIdOf()` and `traceFetch()`.

### 8. Clear Answers During an Outage (`@lumoauth/express`, `@lumoauth/nextjs`)

- **Status codes:** your application answers `503` when LumoAuth could not be reached or was busy. It answers `502` when LumoAuth refused the application's own credential or its answer could not be read. The reason goes to your log.
- **Sessions:** a failed renewal ends a session only when LumoAuth refused the refresh token. An outage no longer signs people out.
- **`lumoAuthErrorHandler()` (`@lumoauth/express`):** gives the same answers for LumoAuth errors in your own handlers. `lumoAuthFailureAnswer(err)` returns the answer as a value.

### 9. Sessions and Browser Pages (`@lumoauth/client`, `@lumoauth/react`, `@lumoauth/express`, `@lumoauth/nextjs`)

- **Another person signs in (`@lumoauth/client`, `@lumoauth/react`):** the profile and the answers to checks of the former user no longer count, also when the sign-in happened in another tab. `SessionState.identity` changes when the person may have changed.
- **Open questions (`@lumoauth/react`):** `usePermission`, `useZanzibar` and `useAbac` no longer show the answer to an earlier question while a new one is open.
- **Sign-out (`@lumoauth/express`):** a request that is still running during a sign-out no longer restores the session. The session also gets a new ID.
- **Caching (`@lumoauth/nextjs`):** a middleware response that sets or deletes the session cookie is marked so that no cache stores it.
- **Cookie names (`@lumoauth/nextjs`):** on `https://`, the cookies now have the `__Host-` prefix.

### 10. Safer Defaults for Requests and Keys (all `@lumoauth/*` packages)

- **Destinations:** server-side requests do not follow a redirect to another origin, and tokens go to LumoAuth and to the origins in `allowedOrigins` only.
- **Input checks:** empty credentials, empty subjects and unusable path parameters throw before any request.
- **Logs:** `JSON.stringify()` and `console.log()` of a client show a short summary without secrets.
- **Signing keys:** cached keys of an issuer are read again after 10 minutes, so a removed key stops working. If the issuer cannot be reached, the SDK uses the known keys for up to one hour after the last successful read.
- **Delegation:** a session that gets a new user no longer uses the delegated token of the former one.
- **Limits:** answers have a maximum size, and token requests have a timeout of 30 seconds.

### 11. New Agent Projects (`create-lumo-agent`)

A new project no longer asks for `LUMOAUTH_AGENT_TOKEN`. The first `npm run dev` enrolls the machine with `LumoAgent.enroll()`, and a person approves the code in the portal. New projects depend on the SDK version of the `create-lumo-agent` release. A project name on the command line may have lowercase letters, digits and dashes only, and at most 64 characters.

### 12. Internal Ranges (all `@lumoauth/*` packages)

| Package | Requires |
| :--- | :--- |
| `@lumoauth/agent` | `@lumoauth/shared@^3.0.0` |
| `@lumoauth/backend` | `@lumoauth/agent@^3.0.0`, `@lumoauth/shared@^3.0.0` |
| `@lumoauth/client` | `@lumoauth/shared@^3.0.0` |
| `@lumoauth/express` | `@lumoauth/agent@^3.0.0`, `@lumoauth/backend@^3.0.0`, `@lumoauth/shared@^3.0.0` |
| `@lumoauth/nextjs` | `@lumoauth/agent@^3.0.0`, `@lumoauth/client@^3.0.0`, `@lumoauth/react@^3.0.0`, `@lumoauth/shared@^3.0.0` |
| `@lumoauth/react` | `@lumoauth/client@^3.0.0` |

`@lumoauth/backend` and `@lumoauth/express` now depend on `@lumoauth/agent`, which holds the access token verifier.

---

## Upgrade Notes

### Before you install

- **Use Node 20 or newer** for your server code and your build. `engines` said Node 18 before.
- **Upgrade all `@lumoauth/*` packages together.** Each package requires `^3.0.0` of the others. If you pin one of them with `overrides`, remove the pin.

### Check these in every application

- **Next.js: check the `matcher` of your middleware.** Earlier versions of the README showed a `matcher` that leaves out every path with a dot. The middleware does not protect a page on such a path, for example `/dashboard/john.doe`. The upgrade does not change your file, so edit it yourself:

  ```ts
  export const config = { matcher: ['/((?!_next/static|_next/image).*)'] };
  ```

  Also call `protectPage()` in each page that needs a session. It does not depend on the `matcher`.
- **Expect more permission requests.** `permissions.check()` kept answers for 5 minutes before. Now each check is a request to LumoAuth. To keep answers, pass `cache: { ttl: 30_000 }`. The highest `ttl` is 60,000 ms and the highest `maxSize` is 1,000. `cache: true` and higher values throw `LumoAuthConfigError`. With a cache, a revoked permission can keep passing for up to the `ttl`.
- **Set the base URL to the address that answers.** A redirect from `http://` to `https://` is a redirect to another origin, so it now throws `LumoAuthNetworkError`. `lumo.api` follows no redirect at all.

### Approvals and agents

- **Remove your own check and redemption after `approvals.require()`.** A denial throws `LumoAuthApprovalDeniedError`, and a timeout throws `LumoAuthApprovalTimeoutError`. A second `approvals.redeem(token)` for an approval with one use throws with the code `grant_used`. Pass `redeem: false` to keep the redemption in your code. `agents.requireApproval()` follows the same rules.

  ```ts
  // Before
  const r = await approvals.require(req);
  if (r.status !== 'approved') return;

  // Now: throws for every other outcome
  await approvals.require(req);

  // Or read the outcome as a value
  const outcome = await approvals.requestAndWait(req);
  if (!outcome.approved) return;
  ```

- **Do not pass an empty `onBehalfOf`.** It throws. Leave it out to ask the owner of the agent. The SDK also no longer sends `meta: null`.
- **Catch a missing credential at the first call.** `new LumoAgent()` without a credential no longer throws. It loads a stored enrollment, and without one the first call that needs a token throws `LumoAuthConfigError`.
- **Use `agent.ensureAuthenticated()` with an agent API key.** `getAccessToken()` and `authenticate()` throw for such an agent.
- **Only the boolean `true` means allowed.** `agents.ask()`, `isAllowed()` and the React hooks treat every other answer as a denial.
- **Validate a `traceparent` yourself if you need to.** An invalid value no longer throws. The SDK ignores it and uses the next source.
- **Shorten long MCP names.** A tool name and a server ID may have at most 80 bytes of UTF-8 text.
- **Expect another digest for unusual arguments.** The receipt for arguments that are not valid JSON text now carries the digest of `"[unserializable]"`.

### Requests and tokens

- **List the other origins that get a token.** This applies to `delegation.request()`, `auth().fetch()` in Next.js and `req.lumoAuth.fetch()` in Express. `delegation.request()` accepts `http://` for a loopback host only.

  ```ts
  await (await auth()).fetch('https://api.example.com/ledger', {
    allowedOrigins: ['https://api.example.com'],
  });
  ```

- **Start request paths with `/`.** Write `'/api/v1/oauth/userinfo'`, not `'api/v1/oauth/userinfo'`.
- **Leave unset options out.** An empty `secretKey`, `apiKey` or `clientSecret` throws `LumoAuthConfigError`, and no environment variable takes its place. Trim a secret that you read from a file. An empty `userId`, `agentId` or user token throws `LumoAuthValidationError`, and so does a path parameter of `.` or `..`.
- **Pass every option to `LumoAuthBackend` if the process has variables of another organization.** It now reads `LUMOAUTH_API_KEY`, `LUMOAUTH_ORG_ID`, `LUMOAUTH_CLIENT_ID` and `LUMOAUTH_CLIENT_SECRET` when an option is not set.
- **Check the clocks of DPoP callers.** A proof is accepted for 60 seconds, not 300. Pass `dpopMaxAgeSeconds`, at most 300, for callers whose clocks run behind. A `jti` must have 16 to 512 characters.
- **Replace RSA keys below 2048 or above 8192 bits.** The SDK refuses them.
- **Do not send tokens that are bound to a client certificate.** `verifyAccessToken()` refuses a token whose `cnf` has no `jkt`, because it cannot check the binding.
- **Catch an error for a missing token.** `jit.getToken()`, `exchangeCodeForTokens()`, `refreshToken()`, `pollTokenEndpoint()` and the device and CIBA polls throw `LumoAuthValidationError` when the answer has no `access_token`.
- **Expect a size limit.** A discovery document or a key set may have 1 MiB, and every other answer 32 MiB. A larger answer throws `LumoAuthNetworkError`.
- **Pass your own axios instance to the generated classes if you need interceptors.** `lumo.api` no longer uses the shared axios instance.
- **Update tests that compare all headers.** Server-side requests now have a `traceparent` header.
- **Read secrets from the property itself.** `JSON.stringify(resolveConfig())` holds `"[redacted]"`. `config.secret` still holds the value.

### Express, Next.js and React

- **Return a boolean from `authorize`.** `requireAuth({ authorize })` lets a request through only for `true`. Write `(user) => user.role === 'admin'`, not `(user) => user.role`.
- **Handle `502` and `503`.** The Express callback answers `400` `invalid_grant` for a refused code, and no longer returns LumoAuth's own status with `token_exchange_failed`.
- **Add `app.use(lumoAuthErrorHandler())` after your Express routes.** Without it, Express copies the status of an SDK error to your user.
- **Do not key data by `req.sessionID` across a sign-out.** Sign-out gives the Express session a new ID.
- **Read the Next.js session with `auth()`.** On `https://` the cookies are now `__Host-lumo_session` and `__Host-lumo_pkce`. If you read the cookie directly, use `SECURE_SESSION_COOKIE`. People stay signed in, but a sign-in that is open during the deployment must start again.
- **Correct `protect` patterns that match no path.** `lumoAuthMiddleware()` throws `LumoAuthConfigError` for them when the app starts. Write `/docs/:path*`, not `/docs/(.*)`. The patterns `:name`, `:name?`, `:name+` and `:name*` now work anywhere in a path.
- **Check the props of `<Protect>`.** An empty check such as `permission=""` now denies, and with several checks every one must pass. Leave every check out when a signed-in user is enough.

### Environment names

Every variable now starts with `LUMOAUTH_`, after the `NEXT_PUBLIC_` prefix of Next.js. The earlier names still work when the new name is not set or is empty. If both are set and differ, the SDK uses the new name and writes one warning without the values.

| Earlier name | Name now |
| :--- | :--- |
| `AGENT_CLIENT_ID` | `LUMOAUTH_AGENT_CLIENT_ID` |
| `AGENT_CLIENT_SECRET` | `LUMOAUTH_AGENT_CLIENT_SECRET` |
| `AGENT_PRIVATE_KEY` | `LUMOAUTH_AGENT_PRIVATE_KEY` |
| `AGENT_KEY_ID` | `LUMOAUTH_AGENT_KEY_ID` |
| `NEXT_PUBLIC_LUMOAUTH_DOMAIN` | `NEXT_PUBLIC_LUMOAUTH_URL` |
| `NEXT_PUBLIC_REDIRECT_URI` | `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI` |

`LUMO_ORG_ID`, `LUMO_CLIENT_ID` and `LUMO_CLIENT_SECRET` are accepted in the same way for the names with `LUMOAUTH_`.

Earlier READMEs named `LUMOAUTH_SECRET_KEY` for the organization API key, but the SDK never read it. Rename it to `LUMOAUTH_API_KEY`, or keep passing it as `secretKey`.

Existing `create-lumo-agent` projects do not change.

---

## Documentation & Tests

- Updated the workspace `README.md`, the README of every package and of the `nextjs-agent` template, and the Next.js example.
- Added 42 test files to the package suites, and five suites that run the Guard adapters against the real agent frameworks.
- The eight package suites run 2,049 tests, and the five Guard suites run 253. All of them pass.
- The release workflow now runs the Guard suites before it publishes.

---

## Commit Log (`js-v2.0.0..js-v3.0.0`)

- `0fa8257` — `release: @lumoauth/*@3.0.0 + create-lumo-agent@3.0.0`
- `f22fc66` — `test(express): run the access token tests without sdk-contract`
- `c289302` — `feat: enhance OAuth utility functions and validation`
- `8175953` — `feat(tests): enhance permission checks and cache behavior in wire and workload-grant tests`
- `621358c` — `Merge branch 'main' of github-lumo:LumoAuth/sdk-js`
- `06301f3` — `release: add release notes for LumoAuth JavaScript SDK v2.0.0 with package updates, highlights, and upgrade notes`
- `3ec7058` — `Merge pull request #11 from LumoAuth/release/js-2.0.0`
