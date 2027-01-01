# LumoAuth JavaScript SDK: unreleased changes

These changes are in the repository and not yet in a published version. They move
into the notes of the next release.

## Changes since version 3.0.0

The sections after this one are part of version 3.0.0.

- **Approvals: the default wait lasts longer than the request stays open.** `approvals.require()`, `requestAndWait()` and `wait()`. The wait is
  now the `expires_in` of the request plus 5 seconds, and 125 seconds without one. It was 90
  seconds, so an approval in the last 30 seconds of a default request was never read. A time
  that you set yourself does not change.
- **The message of an error has the reason.** For a `403`, `400`, `404`, `409` or `429` it was only the
  code, for example `insufficient_scope`. It is now the code and the server's sentence:
  `insufficient_scope: The token does not hold the scope agents:ask.` The class, `code`,
  `statusCode` and `body` are the same. Compare `err.body.error`, not the message.
- **JIT, documentation:** the calls that list pending requests and evaluate a task are calls of a
  reviewer. LumoAuth answers `401` to the credential of an agent. The evaluation does not close
  the task, and LumoAuth does not read `result` and `notes`.
- **Act for a user of your own identity provider: `LumoAgent#tokenForUser()` (`@lumoauth/agent`).**
  `await agent.tokenForUser({ subjectToken, scope?, resource? })` exchanges the JWT that your
  identity provider issued to a user for the agent's token for that user (RFC 8693). The agent
  authenticates as in the on-behalf-of exchange. The call needs an agent with a stored key or a
  client secret, and it throws `LumoAuthConfigError` for an agent with an API key. A refusal throws
  `LumoAuthApiError`: `code` is the OAuth error, the message is the `error_description`, and
  `body.error_uri` is kept. The organization must register the identity provider under **Users
  from your identity provider** first, and allow the agent there.
- **The claim `subject_origin` (`@lumoauth/agent`).** `AccessTokenClaims` has the typed member
  `subject_origin: { iss, sub }`, and the principal of `createBearerAuthenticator()` has
  `subjectOrigin`. They name the identity provider and the subject of a user that LumoAuth
  received through `tokenForUser()`. A claim of another form is left out.
- **`agentTokenForUser()` (`@lumoauth/nextjs/server`).** It takes a function that returns the
  user's JWT from your own sign-in library, and returns the agent's token for that user, or
  `null` when nobody is signed in. The package imports no package of an identity provider. Tokens
  are kept in the memory of the server until shortly before they expire, and `forgetAgentTokens()`
  empties that store.
- **`createRouteHandler().callback` (`@lumoauth/nextjs`).** A `GET` handler for the sign-in
  callback at a path of your choice, for an application whose redirect URI is not
  `/api/auth/callback`. The Starter App of an organization allows `/auth/callback`:
  `export const GET = createRouteHandler().callback;` in `app/auth/callback/route.ts`.
- **The Guard reports each decision of a tool call: `onDecision` (`@lumoauth/agent/guard/ai-sdk`).**
  `guardTools(tools, { guard, labels, onDecision })` calls the function with a `ToolDecision`:
  the tool, the status (`allowed`, `blocked`, `waiting`, `approved`, `refused`, `expired`), the
  reason code, the sentence, the capability, the risk, and for a waiting call the address where
  the person answers. `Guard#check()` accepts `onApprovalRequested` for the same moment, and the
  new type `ApprovalRequested` describes it. A page can so show a waiting call before the answer.
- **Support levels of the Guard adapters (`@lumoauth/agent`).** The adapter for the Vercel AI SDK
  is the supported one. Its reference application is the project of `npx create-lumo-agent`, and
  the chat route of that project runs against the real `ai` package in the adapter's test suite.
  The adapters for the Claude Agent SDK, LangChain, Mastra and the OpenAI Agents SDK are marked
  experimental in their module comments and in the README. Their code did not change.
- **`create-lumo-agent`: a new project, and one setup command.** The template is now a Next.js
  application with the Vercel AI SDK and three tools behind LumoAuth Guard: one call is allowed,
  one is blocked, and one asks the owner of the agent and continues after the answer. It runs
  without a model key. The CLI asks for the project name only. It writes no `.env.local`, and the
  project has no `npm run enroll`: run `npx lumoauth init` in the project, which registers the
  agent and writes the settings. The project needs Node 22 or newer, and it depends on
  `@lumoauth/agent` and `@lumoauth/nextjs` only. The template is a copy of the starter
  `starters/nextjs-agent` of the examples repository (`npm run sync-template`), and a test fails
  when the two differ. Projects that an earlier version created keep working as they are.

## Breaking changes

The next release is a major version. Each change has one migration line.

- **`approvals.require()` returns only for an approval.** A denial throws
  `LumoAuthApprovalDeniedError`. An expired request, and a wait that ends before the person
  answers, throw `LumoAuthApprovalTimeoutError`. An answer with another status throws
  `LumoAuthApprovalDeniedError`. `agents.requireApproval()` follows the same rule.
  Before: `const r = await approvals.require(req); if (r.status !== 'approved') return;`
  Now: `await approvals.require(req);` and the next line runs only after an approval. To read
  the outcome as a value, call `const r = await approvals.requestAndWait(req)` and test
  `r.approved`.
- **`requireAuth({ authorize })` of `@lumoauth/express` lets a request through only for the
  boolean `true`.** Every other return value answers `403`, and an error that the function
  throws goes to your error handler.
  Before: `authorize: (user) => user.role` (a non-empty string let the request through).
  Now: `authorize: (user) => user.role === 'admin'`.
- **`agents.ask()` and `isAllowed()` read only the boolean `true` as "allowed".** An answer
  without `allowed`, or with a value of another type, is a denial. `usePermission`, `useZanzibar`
  and `useAbac` of `@lumoauth/react` follow the same rule, and they no longer show the answer of
  an earlier question while a new question is open.
  Before: an answer such as `{ "allowed": "yes" }` counted as allowed.
  Now: it counts as denied. No change is needed in code that tests `=== true` or uses `isAllowed()`.
- **An invalid per-call `traceparent` is ignored.** `ask()`, `isAllowed()`, `authorizeMcpTool()`
  and `mcp.authorizeTool()` no longer throw `LumoAuthValidationError` for it. The SDK sends the
  value of the next source, or starts a trace.
  Before: `agent.ask(action, ctx, { traceparent: 'bad' })` threw.
  Now: validate the value with `isValidTraceparent(value)` when you need to know.
- **Server-side clients send a `traceparent` header on every request to LumoAuth.** This covers
  `LumoAgent`, `AAuthClient`, `attestWorkload`, `LumoAuthBackend`, and the server code of
  `@lumoauth/nextjs`. Browser code sends none.
  Before: a `fetch` mock that compared all headers received none.
  Now: the mock receives one more header; compare the headers that you set.
- **`new LumoAgent()` without a credential no longer throws.** It loads the enrollment that
  `LumoAgent.enroll()` stored on the machine. Without one, the first call that needs a token
  throws `LumoAuthConfigError`.
  Before: `try { new LumoAgent() } catch { /* not configured */ }`.
  Now: catch `LumoAuthConfigError` from the first call, or call `await agent.authenticate()` at
  start-up.
- **`LumoAuthBackend` reads its settings from the environment when an option is not set**:
  `LUMOAUTH_API_KEY`, `LUMOAUTH_ORG_ID`, `LUMOAUTH_CLIENT_ID` and `LUMOAUTH_CLIENT_SECRET`, next
  to `LUMOAUTH_URL` and `LUMOAUTH_CUSTOM_DOMAIN`. An option still wins.
  Before: a backend without `orgId` threw on an organization call, also with `LUMOAUTH_ORG_ID` set.
  Now: it uses the variable. Pass every option in code when the process holds variables of
  another organization.
- **A token answer without `access_token` is an error.** `jit.getToken()`, the device and
  CIBA polls, and `pollTokenEndpoint()` throw `LumoAuthValidationError` for a `200` answer that
  holds no access token.
  Before: the call returned an object with `access_token: undefined`.
  Now: no change is needed, unless your code tested for the missing token; catch the error there.

- **A request address must be a path that starts with `/`.** The HTTP client of every package,
  and `delegation.request()`, throw `LumoAuthValidationError` for every other text, before a
  credential is read. A full URL of LumoAuth's own origin is accepted too, and
  `delegation.request()` takes a full `https://` URL of another API only when you list its origin,
  see below. A text such as
  `@other.example/x` was appended to the base URL before, and the token went to that host.
  Before: `delegation.request(session, 'GET', 'api/v1/oauth/userinfo')` was sent.
  Now: write `'/api/v1/oauth/userinfo'`.
- **`approvals.create()`, `require()` and `requestAndWait()` send only the members that you
  give.** They no longer send `meta: null`, and `onBehalfOf` is optional: without it, LumoAuth
  asks the owner of the agent. An empty `onBehalfOf` throws `LumoAuthValidationError`.
  Before: `onBehalfOf: ''` was sent to LumoAuth, which refused it.
  Now: leave `onBehalfOf` out to ask the owner, or name a user.
- **`JSON.stringify()` and `console.log()` of a client show a short summary.** This holds for
  `LumoAuthBackend`, `LumoAgent`, `AAuthClient`, their modules, the HTTP client, and the config
  that `resolveConfig()` of `@lumoauth/nextjs` returns. A client secret, a private key and the
  tokens of a delegation session were readable in these forms before.
  Before: `JSON.stringify(resolveConfig()).secret` held the session secret.
  Now: it holds `"[redacted]"`. Read `config.secret` itself when your code needs the value.

- **A server-side request never follows a redirect to another origin.** Each request holds a
  credential, so the SDK sends it with `redirect: 'manual'`. It follows a redirect of the same
  origin itself, at most 5 times and with the method rules of `fetch`. A redirect to another
  origin throws `LumoAuthNetworkError`, which names the two origins. Before, `fetch` followed
  such a redirect and took `X-API-Key`, `DPoP` and the body of a 307 along. Browser pages keep
  the handling of the browser.
  Before: a base URL such as `http://app.lumoauth.dev` worked through the redirect to `https`.
  Now: set the base URL to the address that answers, for example `https://app.lumoauth.dev`.
- **`approvals.require()` redeems one use of the approval before it returns.** The result has
  `redemption`, and a refused redemption throws, so the action after `require()` runs once.
  `agents.requireApproval()` follows the same rule. `requestAndWait()` never redeems.
  Before: `await approvals.require(req); await approvals.redeem(token);` spent one use.
  Now: the second line throws with the code `grant_used` for an approval with one use. Remove it,
  or pass `redeem: false` to `require()` and keep it.
- **A DPoP proof is accepted for 60 seconds.** `verifyAccessToken()`, `verifyDpopProof()`,
  `createAccessTokenVerifier()` and `withBearerToken()` accept a proof whose `iat` is at most 60
  seconds old and at most 60 seconds ahead. A `jti` has 16 to 512 characters. A proof is
  remembered for the accepted age plus 60 seconds, and it is refused when the replay cache cannot
  record it.
  Before: a proof was accepted for 300 seconds, and a `maxAgeSeconds` of any size was used.
  Now: pass `dpopMaxAgeSeconds` (at most 300) for callers whose clocks run behind. A value above
  300 throws `LumoAuthConfigError`.
- **An agent with an API key has no access token to return.** `getAccessToken()` and
  `authenticate()` throw `LumoAuthConfigError` for such an agent, and so does
  `requestTransactionToken()`. No public call returns the key.
  Before: `await agent.authenticate()` at start-up returned for an agent with an API key.
  Now: call `await agent.ensureAuthenticated()`, which returns no token and makes no request for
  such an agent.
- **`mcp.authorizeTool()` and `agents.authorizeMcpTool()` count a name in bytes.** A tool name
  and a server ID have at most 80 bytes of UTF-8 text, which is how LumoAuth counts them.
  Before: a tool name of 80 characters with letters outside ASCII was sent, and LumoAuth refused it.
  Now: the call throws `LumoAuthValidationError` before the request.
- **A receipt for arguments that are not valid JSON text carries the digest of
  `"[unserializable]"`.** This now also holds for a string with a lone surrogate and for objects that
  are nested deeper than 200 levels, because receipts and `callDigest()` use one canonical form.
  Before: such arguments gave a digest of their escaped text.
  Now: no change is needed in your code.
- **`@lumoauth/backend` depends on `@lumoauth/agent`**, which holds the access token verifier.
  Before: `npm install @lumoauth/backend` installed `@lumoauth/shared` only.
  Now: it also installs `@lumoauth/agent`. No change is needed in your code.
- **Every package needs Node 20 or newer.** `engines` now says `>=20.0.0`. The server-side
  clients use the global Web Crypto API for the trace context of each request, and Node 18 does
  not have it without a flag.
  Before: `engines` said Node 18.
  Now: run your server code and your build on Node 20 or newer.

- **Permission answers are not kept by default.** `LumoAuthBackend` and `LumoAuth` kept the answers
  of `permissions.check()` for 5 minutes. Now every check is a request to LumoAuth, so a revoked
  permission stops working at the next check. Your application sends more requests, and each check
  takes the time of one request.
  Before: the cache was on, and `cache: true` or any `ttl` was accepted.
  Now: `cache: { ttl: 30_000 }` keeps an answer for 30 seconds. The highest `ttl` is 60 000 ms and
  the highest `maxSize` is 1 000. `cache: true`, an object without `ttl` and a higher value throw
  `LumoAuthConfigError`. While the option is set, a revoked permission can keep passing for up to
  the `ttl` in each process.
- **`@lumoauth/express` and `@lumoauth/nextjs` answer `503` or `502` when LumoAuth gave no result.**
  The caller gets `503` `temporarily_unavailable` when LumoAuth could not answer: no connection, a
  timeout, a status 5xx or 429. The caller gets `502` `server_error` when LumoAuth refused the
  application's credential or request, or when its answer could not be read. The answer never holds
  LumoAuth's status or text, and the reason goes to the log once. This covers the sign-in routes,
  the renewal of a session and the `authorize` check of `requireAuth()`.
  Before: the Express callback answered with LumoAuth's status and `token_exchange_failed`.
  Now: it answers `400` `invalid_grant` for a refused code, and otherwise `502` or `503`.
- **A failed renewal ends a session only when LumoAuth refused the refresh token.** Before, every
  failure ended it, for example an outage or a wrong client secret.
  Before: such a request counted as signed out (`401`, or the sign-in page).
  Now: the session stays. A guarded route answers `503` for an outage and `502` for a refused
  client credential, once the stored access token has expired.
- **New in `@lumoauth/express`: `lumoAuthErrorHandler()`.** It answers the LumoAuth errors of your
  own handlers by the same table. Without it, Express copies the `statusCode` of an SDK error, so a
  refused API key reached your user as a `401`.
  Before: `res.status(err.statusCode)` in an error handler.
  Now: `app.use(lumoAuthErrorHandler())` after the routes. `lumoAuthFailureAnswer(err)` of
  `@lumoauth/express`, `@lumoauth/backend` and `@lumoauth/client` returns the same answer as a value.
- **A code exchange or a refresh without `access_token` in its answer is an error.**
  `exchangeCodeForTokens()` and `refreshToken()` throw `LumoAuthValidationError`.
  Before: the call returned an object without a token.
  Now: no change is needed, unless your code tested for the missing token.
- **On `https://`, the cookies of `@lumoauth/nextjs` are named `__Host-lumo_session` and
  `__Host-lumo_pkce`.** A browser accepts this prefix only from the host itself. People stay signed
  in: the SDK reads the earlier cookie and replaces it at the next renewal. A sign-in that is open
  during the deployment must start again.
  Before: `cookies().get(SESSION_COOKIE)` found the session on every address.
  Now: use `auth()`, or read `SECURE_SESSION_COOKIE` on `https://`. On `http://`, such as localhost,
  the names did not change.
- **`lumoAuthMiddleware()` refuses a `protect` pattern that can match no path.** It throws
  `LumoAuthConfigError` when the app starts. The patterns `:name`, `:name?`, `:name+` and `:name*`
  now work in every place of a path.
  Before: `/docs/(.*)` and `/users/:id/settings` were accepted and protected nothing.
  Now: write `/docs/:path*`, or pass a regular expression for another rule.
- **An empty or unusable credential is an error.** An option such as `secretKey`, `apiKey` or
  `clientSecret` that is there and empty throws `LumoAuthConfigError`, and no environment variable
  takes its place. A credential with a line break, white space or a character outside ASCII throws
  too, and the message does not hold the value.
  Before: `new LumoAuthBackend({ secretKey: '' })` used `LUMOAUTH_API_KEY`.
  Now: leave the option out to use the variable, and trim a secret that you read from a file.
- **An empty subject is an error.** `permissions.check()` with an empty `userId` or `agentId`,
  `mcp.authorizeTool()` with a blank subject ID, `getConnectionToken()` with an empty `userId`, and
  `setUserToken()` with an empty token throw `LumoAuthValidationError`.
  Before: `check('doc.read', undefined, { userId: '' })` was answered for the caller.
  Now: leave the subject out to ask about the caller.
- **A path parameter must not be `.` or `..`.** The call throws `LumoAuthValidationError` before any
  request, because such a value named another route.
  Before: `approvals.getStatus('..')` was sent.
  Now: check an ID that comes from a user or a model before you pass it.
- **`verifyAccessToken()` refuses a token with a `cnf` that has no `jkt`.** Such a token is bound to
  something that the SDK cannot check, for example a client certificate.
  Before: the token was accepted as a Bearer token.
  Now: it fails with `invalid_token`.
- **RSA keys have 2048 to 8192 bits.** Token, DPoP proof, AAuth and signed-response checks refuse
  every other RSA key before they check the signature.
  Before: a key of any size was used.
  Now: replace a shorter key of an agent or a client.
- **The answer to a request has a limit on its size and its time.** A discovery document or a key
  set may have 1 MiB, and every other answer 32 MiB. The timeout covers the body too, and token
  requests now have one of 30 seconds.
  Before: the SDK read an answer of any size.
  Now: catch `LumoAuthNetworkError`, as for every other network failure.
- **`lumo.api` follows no redirect.** The generated classes get an axios instance of their own, with
  the `timeout` of the backend and a limit of 32 MiB for an answer.
  Before: they used the shared axios instance, with its interceptors.
  Now: set `baseUrl` to the address that answers. Add interceptors to your own instance and pass it
  to the generated class yourself.
- **A token goes to another origin only when you list it.** This holds for
  `delegation.request()`, `auth().fetch()` of `@lumoauth/nextjs` and `req.lumoAuth.fetch()` of
  `@lumoauth/express`. The token goes to LumoAuth, and to the origins in the new option
  `allowedOrigins`. Another origin throws `LumoAuthValidationError`, and nothing is sent.
  Before: `(await auth()).fetch('https://api.example.com/ledger')`.
  Now: `(await auth()).fetch('https://api.example.com/ledger', { allowedOrigins: ['https://api.example.com'] })`.
  `delegation.request()` takes the option next to `body` and `headers`.
- **`delegation.request()` accepts an `http://` address for a loopback host only.**
  Before: the delegated token went to any `http://` address.
  Now: use `https://`.
- **`<Protect>` denies a check that is given and empty.** With more than one check, every check must
  pass.
  Before: `permission=""` showed the children to every signed-in user, and only the first of
  several checks ran.
  Now: leave every check out when a signed-in user is enough.
- **Sign-out in `@lumoauth/express` gives the session a new ID.** The other data of the session is
  kept.
  Before: the session kept its ID.
  Now: no change is needed, unless your app stores data under `req.sessionID`.

### Environment names

Every environment value has one name that starts with `LUMOAUTH_`. The earlier names are still
read when the new name is not set or is empty, so no deployment breaks. The README files,
examples, error messages and new projects show the new names only.

| Earlier name | Name now |
|---|---|
| `AGENT_CLIENT_ID` | `LUMOAUTH_AGENT_CLIENT_ID` |
| `AGENT_CLIENT_SECRET` | `LUMOAUTH_AGENT_CLIENT_SECRET` |
| `AGENT_PRIVATE_KEY` | `LUMOAUTH_AGENT_PRIVATE_KEY` |
| `AGENT_KEY_ID` | `LUMOAUTH_AGENT_KEY_ID` |
| `NEXT_PUBLIC_LUMOAUTH_DOMAIN` | `NEXT_PUBLIC_LUMOAUTH_URL` |
| `NEXT_PUBLIC_REDIRECT_URI` | `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI` |

The names `LUMO_ORG_ID`, `LUMO_CLIENT_ID` and `LUMO_CLIENT_SECRET`, which other LumoAuth SDKs
read, are accepted in the same way for `LUMOAUTH_ORG_ID`, `LUMOAUTH_CLIENT_ID` and
`LUMOAUTH_CLIENT_SECRET`.

When a new name and its earlier name hold different values, the new name is used. The SDK writes one
warning with the two names, and never a value. Remove the earlier name to end it.

The README files named `LUMOAUTH_SECRET_KEY` for the organization API key that you pass to
`LumoAuthBackend`. The name is now `LUMOAUTH_API_KEY`, as in the other LumoAuth SDKs, and
`LumoAuthBackend` reads it. The SDK never read `LUMOAUTH_SECRET_KEY`, so rename the variable, or
keep passing it as `secretKey`.

### New agent projects (`create-lumo-agent`)

A new project no longer asks for `LUMOAUTH_AGENT_TOKEN`. The first `npm run dev` enrolls the
machine with `LumoAgent.enroll()`: it prints a link, a code and a key fingerprint, and a person
approves them in the portal. The project depends on `@lumoauth/agent` and on the SDK version of
the `create-lumo-agent` release (before: `^1.8.1`). Existing projects keep working as they are.

## Added

### Enroll an agent by code (`@lumoauth/agent`)

`await LumoAgent.enroll({ capabilities })` gives a machine its agent identity without a secret
in an environment file. The machine creates a key pair, shows a link, a code and the
fingerprint of the key, and a person approves them in the portal. The private key never leaves
the machine. Later calls, and `new LumoAgent()` with no credential, load the stored enrollment
and make no request. See [Enroll a machine](../packages/agent/README.md#enroll-a-machine).

New: `LumoAgent.enroll()`, `agent.enrollment`, the options `profile` and `home`,
`agents.startEnrollment()`, `agents.pollEnrollment()`, and the store helpers `enrollmentPaths`,
`readStoredEnrollment`, `findStoredEnrollments`, `keyFingerprint`. Variables:
`LUMOAUTH_AGENT_PROFILE`, `LUMOAUTH_HOME`.

### Accept access tokens in an API (`@lumoauth/express`, `@lumoauth/nextjs`, `@lumoauth/agent`)

`requireAccessToken({ audience })` for Express and `withAccessToken({ audience }, handler)` for
Next.js route handlers verify LumoAuth access tokens in your process: the token type, the
signature, the issuer, the audience, the expiry and the DPoP binding. The audience is required
(option, or `LUMOAUTH_AUDIENCE`); without it the middleware throws `LumoAuthConfigError` when
the application starts. The verified caller is `req.principal` in Express and `principal` in
the Next.js handler. `createBearerAuthenticator()` of `@lumoauth/agent` is the same check for
another framework. See
[Accept access tokens in an API](../packages/express/README.md#accept-access-tokens-in-an-api).

`@lumoauth/express` now depends on `@lumoauth/agent`, which holds the verifier.

### Approval by the owner, facts and `approvals.redeem()` (`@lumoauth/shared` and every package that has `approvals`)

- Leave `onBehalfOf` out of `create()`, `require()`, `requestAndWait()` or
  `agents.requireApproval()`, and LumoAuth asks the owner of the agent.
- `authorizationDetails` states the action as facts (`type`, `actions`, `identifier`, `amount`,
  `currency`, `max_uses`, `call_sha256`), and `expiresIn` sets the time to answer in seconds.
  The SDK sends the object unchanged.
- The result of `create()` has `approvalUrl`, `maxUses` and `authorizationDetails` when LumoAuth
  answers them. A status result has `maxUses`, `usesRemaining` and `redeemableUntil`.
- `approvals.redeem(token, { callSha256?, amount?, currency? })` spends one use of an approval
  right before the action. It returns only for `200` with `redeemed: true` and throws in every
  other case, with the reason of LumoAuth as the error `code` (`grant_used`, `call_mismatch`,
  `amount_mismatch`) and the description of LumoAuth as the message. The SDK never repeats the
  request.
- `create()`, `require()` and `requestAndWait()` take `call`: the name and the arguments of the
  one call that the approval is for. The SDK sends the digest of the call as
  `authorization_details.call_sha256`, and the arguments stay in your process. The result has
  `callSha256`. `require()` redeems one use for that digest before it returns, and
  `redeem: false` leaves the redemption to you.
- `require()` and `requestAndWait()` take `onCreated`, a function that gets the created request
  before the wait starts. For a request to the owner of the agent, the result holds
  `approvalUrl`, the page where the owner answers.
- `callDigest(name, args)` returns the digest of a call: the SHA-256 of the RFC 8785 canonical
  JSON of `{"arguments": args, "name": name}`, as 64 hexadecimal characters.
  `callCanonicalJson(name, args)` returns the text that is hashed. Arguments that are not JSON
  throw `LumoAuthValidationError`.
- `jit.redeem({ token })` and `jit.redeem({ grantId })` spend one use of a JIT grant right
  before the action. With `token`, the JIT token is the only credential of the request. Both
  take `callSha256` or `call`, and `amount` with `currency`. The call returns only for `200`
  with `redeemed: true`, and the SDK never repeats the request.
- Two error classes for status 429, both children of `LumoAuthRateLimitError`:
  `LumoAuthLimitExceededError` (body code `limit_exceeded`, members `limit` and `retryAfter`)
  and `LumoAuthTooManyPendingApprovalsError` (body code `too_many_pending_approvals`, members
  `scope`, `maxPending`, `pending` and `retryAfter`). The message is the description of
  LumoAuth. Every call maps the two codes, and the SDK does not send the request again.

New types: `ApprovalAuthorizationDetails`, `RedeemApprovalRequest`, `ApprovalRedemption`,
`CallToApprove`, `RequestAndWaitApprovalRequest`, `RedeemJitGrantRequest`, `JitRedemption`. New
constant: `CALL_NAME_MAX_LENGTH` (128). New routes in `ROUTES`: `approvals.redeem`, `jit.redeem`.

### `approvals.requestAndWait()` (`@lumoauth/shared` and every package that has `approvals`)

`requestAndWait(request)` creates an approval request, waits, and returns the outcome as a
value. The result has the new member `approved`, which is `true` only for an approval.
`ApprovedResult` is the type of what `require()` returns.

### Trace context (`@lumoauth/agent`, `@lumoauth/backend`, `@lumoauth/nextjs`, `@lumoauth/shared`)

Every request of a server-side client carries a W3C `traceparent` header, and LumoAuth stores
the trace ID with each audit event. The value comes from the `traceparent` option of a call,
then from the `traceparentProvider` option of the client, then from the current OpenTelemetry
span, then from a new trace. One call uses one trace ID for all its requests. The SDK does not
depend on OpenTelemetry. New: `newTraceparent()`, `isValidTraceparent()`, `traceIdOf()`,
`traceFetch()` and the option `traceparentProvider`.

### Track model usage (`@lumoauth/agent`)

With `reportUsage: true` or `LUMOAUTH_REPORT_USAGE=1`, `agent.trackUsage(answer)` adds up the
token counts of model answers and reports the total in the background, so that token and cost
budgets count them. `agent.flushUsage()` reports at once. Tracking is off by default. New:
`trackUsage()`, `flushUsage()`, `pendingUsage`, `reportedBudget`, `tokensFromUsage()`.

### Tool-call receipts (`@lumoauth/agent`, `@lumoauth/shared`)

`agent.reportToolCalls(receipts)` and `agents.reportToolCalls(receipts)` send one receipt for
each tool call to the audit log. A receipt holds a SHA-256 digest of the arguments and never
the arguments. A receipt can name its `actionId`, its `taskId` and its `traceparent`. The SDK
checks the formats of `auditId`, `actionId`, `taskId`, `traceparent` and `errorCode` before
any request. New: `toolCallReceipt()`, `argumentsSha256()`, `canonicalArgumentsJson()` and the
type `ToolCallReceipt`.

### Ask a user for authorization (`@lumoauth/agent`)

`agent.requireUserAuthorization({ loginHint, authorizationDetails })` asks a named user to
authorize one action while the user is somewhere else (CIBA), and returns a short-lived token
for that action. It returns only after an approval. `startUserAuthorization()` and
`pollUserAuthorization()` are the two steps alone.

### Transaction tokens (`@lumoauth/shared`, `@lumoauth/backend`, `@lumoauth/agent`)

`auth.requestTransactionToken(subjectToken, { purpose, scopes })` and
`agent.requestTransactionToken()` exchange the token of an incoming request for a transaction
token that lasts 300 seconds. `verifyTransactionToken(token, { issuer })` of `@lumoauth/agent`
verifies one in an internal service. New constants: `TRANSACTION_TOKEN.TOKEN_TYPE`,
`TRANSACTION_TOKEN.TYP`.

### Cross App Access with ID-JAG (`@lumoauth/shared`, `@lumoauth/backend`)

`auth.requestIdentityAssertion(idToken, audience, { scopes, resource })` exchanges the user's
ID token for an identity assertion for another authorization server, and
`auth.redeemIdentityAssertion(assertion, { scopes })` presents one for an access token. New
constants: `IDENTITY_ASSERTION.TOKEN_TYPE`, `IDENTITY_ASSERTION.ASSERTION_TYPE`.

### Smaller additions

- `jit.createTask({ parentTaskId })` names the task of the agent that handed the work over. The
  result has `parentTaskId`.
- `LumoAgent` accepts an agent API key (`agk_…`): the option `apiKey`, or
  `LUMOAUTH_AGENT_API_KEY`. The key goes to LumoAuth only. It is never a subject token or an
  actor token: `mcp.getToken()`, `requestWorkloadGrant()`, `requestTransactionToken()` and the
  token exchange of `delegation` throw `LumoAuthConfigError` for such an agent. `apiKey` with
  `dpop`, and a key that does not start with `agk_`, are configuration errors. No call returns
  the key, and LumoAuth Guard works with such an agent.
- `agent.ensureAuthenticated()` resolves when the agent can call LumoAuth. It returns no token.
- `@lumoauth/backend` exports `createAccessTokenVerifier`, `verifyAccessToken`,
  `AccessTokenError`, `JwksCache` and `InMemoryDpopReplayCache`. They are the functions of
  `@lumoauth/agent`.
- The bearer middleware of every package has the options `dpopMaxAgeSeconds`, `replayCache` and
  `resourceMetadata`. `resourceMetadata` is the address of your API's protected resource
  metadata (RFC 9728), which every 401 challenge then carries as `resource_metadata`. A value
  that is not one `https://` or `http://` address throws `LumoAuthConfigError`.
  `withBearerToken()` of `@lumoauth/nextjs` has the three options too.
- `attestWorkload()` reads the agent ID from `LUMOAUTH_AGENT_ID` when `agentId` is not passed.
- `new LumoAuthBackend()` works with the environment alone.
- `readEnv()`, `envFlag()` and `firstSet()` of `@lumoauth/shared` read a value by its name and
  its earlier names.


### Workload Authorization Grant (`@lumoauth/agent`, `@lumoauth/shared`, `@lumoauth/backend`, `@lumoauth/client`)

`agent.requestWorkloadGrant(audience)` asks LumoAuth for a grant that names the
agent at another authorization server, and
`agent.redeemWorkloadGrant(grant, resource, { tokenEndpoint })` presents it there
for an access token. The same calls are on `lumo.auth` (`AuthModule`):
`requestWorkloadGrant(subjectToken, audience)` and
`redeemWorkloadGrant(grant, resource)`.

New type `WorkloadGrant` (`grant`, `expiresIn`, `scope`, `audience`), the option
types `RequestWorkloadGrantOptions` and `RedeemWorkloadGrantOptions`, and the
constants `WORKLOAD_GRANT.TOKEN_TYPE`, `WORKLOAD_GRANT.ASSERTION_TYPE`,
`WORKLOAD_GRANT.GRANT_TYPE` and `WORKLOAD_GRANT.GRANT_PROFILE`. `@lumoauth/agent`,
`@lumoauth/backend` and `@lumoauth/client` export them too.

See [Workload Authorization Grant](../README.md#workload-authorization-grant-tokens-at-another-authorization-server)
in the README.

### Verify an ID token (`@lumoauth/backend`)

`lumo.auth.verifyIdToken(token, { clientId, nonce })` checks the signature, `alg`,
`typ`, `iss`, `aud`, `azp`, `exp`, `iat` and the `nonce`, and returns the claims.
A refused token throws `IdTokenError` with a `code` such as `ID_TOKEN_EXPIRED`,
the same codes as in the Python SDK.

### The page after one sign-in (`@lumoauth/react`)

`signInWithRedirect({ afterSignInUrl })`, `signInWithSocial(provider, { afterSignInUrl })`
and `signUp(params, { afterSignUpUrl })` name the page for one sign-in, on the
origin of your app. `handleCallback()` resolves to `{ afterSignInUrl? }`.

### Labels for social buttons (`@lumoauth/react`)

`<SignIn socialProviders={[{ provider: 'oidc', label: 'Acme' }]} />` shows
"Continue with Acme".

### Sign-in errors and parameters (`@lumoauth/nextjs`)

- `signInErrorUrl`: the page for a declined or failed sign-in.
- `authorizationParams`: `organization`, `login_hint`, `acr_values`, `prompt`,
  `max_age` and `ui_locales` for each sign-in, fixed or per request.
- `allowedLoginParams`: the parameters that a link to `/api/auth/login` may carry.
- The types `SignInWithRedirectOptions`, `SocialProviderOption` and
  `CallbackResult` are exported, and from the server entry `SignInParams`,
  `LoginLinkParam`, `SignInErrorCode` and the constant `SIGN_IN_ERROR_PARAM`.

### The approver in a new agent project (`create-lumo-agent`)

In the `nextjs-agent` template, only a person with the permission `wires.approve`
may approve the demo wire. The administrators of an organization have it. Add it to
a role to let other people approve.

### Sign out of a session (`@lumoauth/client`)

`LumoAuthSession.signOut()` clears the tokens in every tab and revokes them.
`auth.revokeToken()` takes `timeoutMs` (default 5000) and `keepalive`.

### LumoAuth Guard: one check for every tool call of a framework agent (`@lumoauth/agent/guard`)

The Guard puts a check in front of every tool call that goes through your wrapped tools. Each
call is allowed, waits for a person, or is blocked. The check reads the tool's name, its
description, your label and the arguments, and the capabilities that LumoAuth grants the agent.
It is not a sandbox, and it does not detect injected text.

- `npx lumoauth-guard setup` enrolls the agent by code, asks for a preset (default: reads
  allowed, writes ask, destructive calls blocked) and ends with three results: a read that ran,
  a write that waits for a person, and a destructive call that was blocked. `status`,
  `selftest`, `lock` and `unlock` are the other commands.
- `guardTools()` wraps the tools in one call. Entry points: `@lumoauth/agent/guard` (plain
  tools), `/guard/ai-sdk` (Vercel AI SDK), `/guard/langchain` (LangChain.js and LangGraph.js),
  `/guard/openai-agents`, `/guard/mastra` and `/guard/claude-agent-sdk`. Each framework is an
  optional peer dependency, and no adapter imports its framework when the module loads.
- An approval is for one exact call. The Guard writes the approval text from the tool name and
  the arguments, binds the approval to the SHA-256 digest of the call (`callSha256()`), and runs
  only that call. With a LumoAuth approval it redeems the approval for that digest before the
  tool runs. Changed arguments at resume are refused. A refusal stays a refusal, also when the
  agent gets the capability while the run waits. After an approval the Guard decides the call
  again: a suspended agent, a protected path or the budget still stops it.
  A run that paused is refused at resume when a protection rule applies now that the person was
  not shown.
- A tool can run another agent. The calls of that agent belong to the session of the outer call,
  also when the framework gives it a session or thread id of its own. Untrusted content that the
  inner agent read then counts for the outer agent too. This holds for plain tools and for all
  five adapters. In your own adapter, run the tool with `guard.inside(ticket, fn)`. A
  `guard.run()` that names its session starts a separate session.
- The approval text shows at most five lines about the arguments. When a call has more, the last
  line says how many are not shown. A value that a shell would run is always shown.
- Protected paths are checked in every form in which a program can open them, links and Windows
  paths included. A call that works on a whole folder that holds a credential store asks first,
  for example a search of the home directory. A write to a file that can run code later asks
  too, such as `.claude/settings.json`, `.mcp.json` or a Git hook. A call with more than 20,000
  values and names asks. The Windows rules are tested with paths only, not on a Windows machine.
- A LumoAuth approval releases a call only after LumoAuth answers 200 with `redeemed: true`.
  For every other answer the tool does not run, and the message names the case, for example
  "this approval was already used for a call (grant_used)".
- An answer from your own approval UI (`approve(interruptValue)`) works once. With a stored
  enrollment the Guard marks each used answer in the folder `<profile>.guard.seals`, so a stored
  answer does not work again after a restart.
- "Allow for this session" holds for one capability in one session, in memory, for at most 8
  hours. An approval through LumoAuth is never remembered.
- A tool whose name LumoAuth cannot authorize is blocked: a name of more than 80 bytes of
  UTF-8, with `/`, `:`, `#` or `*`, or with a control character. The Guard never shortens a
  name.
- On Windows the terminal prompt is not offered. A call that needs it is stopped, and the
  message says to set `approvals` to `lumoauth` or to give the Guard an approver function.
- The Guard applies `max_steps` and `timeout_seconds` of the agent's budget to one run
  (`guard.run(fn)`).
- A suspended agent has its next tool call blocked at most `refreshSeconds` later (60 by
  default). Without an answer from LumoAuth for 360 seconds, every call is blocked.
- Set-up turns on the record of tool calls after it says in one sentence what is sent: the
  tool's name, the decision, the outcome, the duration and a digest of the arguments, never
  their values. `--no-receipts` and the answer "n" turn it off. A Guard without a settings file
  sends none. Token counts stay off unless you turn them on.
- Each record carries the decision, the outcome (`succeeded`, `failed`, `not_run`), the reason
  code of a stopped call, and the `traceparent` of the call. The approval request, the status
  requests and the redemption carry the same `traceparent`, so one trace ID joins the approval,
  its use and the reported outcome in the agent's action records. The calls of one
  `guard.run()` share a trace, and a `traceparentProvider` of the agent or an active
  OpenTelemetry span is continued.
- A stopped call throws a `GuardError` subclass: `ToolBlocked`, `SnapshotUnavailable`,
  `ApprovalDenied`, `ApprovalTimeout`, `ApprovalUnavailable`, `ApprovedCallChanged` or
  `BudgetExceeded`.
- The Python SDK and this package read the same stored enrollment and the same settings file.

## Fixed

### Security

- `@lumoauth/react`: `signOut()` now revokes the refresh token, and with it the
  access tokens of the sign-in, in every tab. Before, it revoked only the access
  token. A token refresh that ends after the sign-out no longer signs the person
  in again.
- `@lumoauth/express`: sign-out with `endSessionOnLogout: false` now revokes the
  refresh token, and with it the access tokens of the sign-in. Before, it only
  cleared the local session, and the tokens stayed valid until they expired. The
  LumoAuth session still stays.
- `@lumoauth/express`: `return_to` of the login route accepts only addresses that
  a browser also reads as a path of your app. `@lumoauth/react` checks its
  redirect addresses in the same way.
- `@lumoauth/nextjs`: the README showed a `matcher` that left out every path with a dot, so such a
  page could open without a session. **Check the `matcher` in your `proxy.ts` or `middleware.ts`**
  and use `'/((?!_next/static|_next/image).*)'`. Call `protectPage()` in each page that needs a
  session.
- `@lumoauth/nextjs`: a regular expression with the `g` or `y` flag in `protect` protects every
  request. Before, it could miss some of them.
- `@lumoauth/nextjs`: a response that sets or deletes a session cookie, and every redirect of the
  sign-in and sign-out, has `Cache-Control: private, no-store`. A shared cache does not keep it.
- `@lumoauth/nextjs`: a sign-out that also renewed the session revokes the new refresh token. A
  `return_to` with a line break or a character outside ASCII no longer makes the sign-in fail. Two
  configurations with different DPoP keys no longer share a signer.
- `@lumoauth/express`: a request that is still running when the person signs out does not sign the
  person in again, and the tokens that it renewed are revoked. The sign-in and sign-out redirects
  have `Cache-Control: no-store`.
- `delegation`: `setUserToken()` and a new consent end the delegated token that the session had
  before. A session that changed to another person could still use the token of the first one.
- `@lumoauth/agent`, `@lumoauth/backend` and signed sign-in responses: signing keys are cached for
  10 minutes, so a key that LumoAuth removed stops working. When the keys cannot be read, the old
  ones are used for at most 1 hour after the last read. `verifyAuthToken()` now has this cache too.
- `verifyAuthorizationResponse()` refuses a response with a `crit` header.
- `@lumoauth/react`: when another person signs in in another tab, the profile and the answers of
  `usePermission`, `useZanzibar`, `useAbac` and `<Protect>` are loaded again. `getSnapshot()` of
  `LumoAuthSession` has the new member `identity`, a number that changes in this case.
- A malformed answer of LumoAuth is no longer stored in `error.issues`, which has the names of its
  members only. A log line of the SDK also hides credentials in JSON form.

### Other

- Every package: the message of `LumoAuthAuthenticationError` for a 401 answer is the description
  that LumoAuth sent, for example that the token was issued for another API.
  Before: the message was always "Authentication failed", and the reason was only in `err.body`.
  Now: read `err.message`. The `code` and the class did not change.
- `LumoAuthApiError` has `retryAfter`, the seconds of the `Retry-After` header of a 5xx answer.
- `getUserInfo()` throws `LumoAuthNetworkError` when LumoAuth cannot be reached.
  Before: it threw the plain error of `fetch`.
- `@lumoauth/agent`: token checks that meet an unknown signing key at the same time
  share one request for the organization's keys. When the keys cannot be read, the
  cached keys stay in use, and `verifyAccessToken()` fails with `jwks_fetch_failed`,
  also for a network error.
- `@lumoauth/react`: `afterSignInUrl` of `<SignIn>` and `afterSignUpUrl` of
  `<SignUp>` work in PKCE mode.
- `@lumoauth/react`: a button or a link inside `<SignInButton>`, `<SignUpButton>`
  or `<SignOutButton>` acts once for each click or key press, and stays the only
  control for the keyboard and for screen readers. A disabled one does nothing.
- `@lumoauth/react`: `useZanzibar()` without a `subject` asks about the signed-in
  person.
- `@lumoauth/react`: the default colours of text meet WCAG AA in the light and the
  dark theme, focus is visible on every button, and long role names stay inside
  `<UserProfile>`.
- `@lumoauth/react`: with the memory store, the address after a sign-in keeps its
  own query.

## Changed

- `@lumoauth/react`: in PKCE mode `signUp()` and `<SignUp>` open the sign-up page
  inside an authorization request (`prompt=create`). The new user comes back to
  your callback route signed in. Before, the sign-up ended at LumoAuth.
- `@lumoauth/react`: the "Sign up" link of `<SignIn>` and `<SignUpButton>` without
  `signUpUrl` go to `/sign-up`. Before, they used the provider's `afterSignUpUrl`,
  and `<SignInButton>` in password mode used `afterSignInUrl`.
- `@lumoauth/nextjs`: a declined or failed sign-in adds `?sign_in_error=<code>` to
  the address it ends on.
- `create-lumo-agent`: the `license` field of `package.json` says MIT, as the `LICENSE` file
  of the package always did. Version 3.0.0 on npm states Apache-2.0 in that field.
