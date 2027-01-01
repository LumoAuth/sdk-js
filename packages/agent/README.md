# @lumoauth/agent

[![npm](https://img.shields.io/npm/v/@lumoauth/agent.svg)](https://www.npmjs.com/package/@lumoauth/agent)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> The LumoAuth SDK for AI agents that run on Node 20 or newer. `LumoAgent`
> signs the agent in, checks permissions before it acts, asks people for
> approval, requests just-in-time permissions and gets MCP tokens.
> `AAuthClient` implements the AAuth protocol: a cryptographic agent identity
> with RFC 9421 HTTP message signatures.

This package is part of the [LumoAuth JavaScript SDK](../../README.md). Not
sure that it is the package that you need? See
[Which package do I need?](../../README.md#which-package-do-i-need).

## Contents

- [Is this the right package?](#is-this-the-right-package)
- [Install](#install)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Use a custom domain](#use-a-custom-domain)
- [Guides](#guides)
- [`LumoAgent` reference](#lumoagent-reference)
- [Private key JWT: sign in without a secret](#private-key-jwt-sign-in-without-a-secret)
- [DPoP: sender-constrained tokens](#dpop-sender-constrained-tokens)
- [Verify LumoAuth access tokens on an MCP server](#verify-lumoauth-access-tokens-on-an-mcp-server)
- [Verify a JIT token in your API](#verify-a-jit-token-in-your-api)
- [AAuth: cryptographic agent identity](#aauth-cryptographic-agent-identity)
- [Errors](#errors)
- [Troubleshooting](#troubleshooting)
- [Related packages](#related-packages)
- [Learn more](#learn-more)
- [License](#license)

## Is this the right package?

| You are… | Use |
|---|---|
| Writing an agent (LangChain.js, Vercel AI SDK, your own loop) that signs in **as itself**, asks before acting, and gets a person's approval for risky actions | **This package**, `LumoAgent` |
| Building or calling an agent that needs a verifiable cryptographic identity, signed requests, or delegation between agents | **This package**, `AAuthClient` |
| Building an MCP server or another resource server that must verify LumoAuth access tokens, with or without DPoP | **This package**, `verifyAccessToken` |
| Building a resource server that must verify incoming AAuth tokens | **This package**, `verifyAuthToken` |
| Calling an MCP server that requires DPoP-bound tokens | **This package**, `DpopProofSigner` |
| Starting a new agent app | [`npx create-lumo-agent`](../create-lumo-agent/README.md) |
| Writing an ordinary backend that acts for a user, not as an agent | [`@lumoauth/backend`](../backend/README.md) |

## Install

```bash
npm install @lumoauth/agent
```

**This package needs Node 20 or newer.** The AAuth part uses `node:crypto`, so
the package never runs in a browser.

## Quick start

You need your organization slug and nothing else. No client ID and no secret go into an
environment file: the machine enrolls itself, and a person approves it once.

```bash
export LUMOAUTH_ORG_ID=acme-corp
```

```ts
import { LumoAgent } from '@lumoauth/agent';

// The first run prints a link, a code and a key fingerprint, and waits for the approval.
// Every later run loads the stored enrollment and makes no request.
const agent = await LumoAgent.enroll({ capabilities: ['document:read', 'payments:write'] });

// 1. Check first: may this agent do this, in this context?
if (!(await agent.isAllowed('document:read', { id: 'doc_99' }))) {
  throw new Error('not allowed');
}

// 2. Ask a person before an action that cannot be undone. A push arrives on
//    the user's phone. require() returns only when they approved; a denial
//    and a timeout throw, so the next line never runs for them.
await agent.approvals.require({
  taskId: 'wire-001',
  reason: 'Wire $4,500 to vendor INV-7741',
  impact: 'high',
  onBehalfOf: 'ada@acme.com',
});

// 3. Get a short-lived token for a secured MCP server.
//    The server ID is the MCP server's https URL. It becomes the token's `aud`.
const mcpToken = await agent.mcp.getToken('https://mcp.example.com/mcp');
```

Sign-in is automatic. The first call runs the OAuth 2.0 client credentials
grant. The SDK refreshes the token 60 seconds before it expires.

On the first run, `enroll()` writes three lines to standard error:

```text
Open this link to approve the agent: https://app.lumoauth.dev/orgs/acme-corp/portal/agents/enroll?code=BCDF-GHJK
Code: BCDF-GHJK
Key fingerprint: 0wrS-NmDS-VqtN-9lFD. Approve only when the page shows the same fingerprint.
```

A signed-in person of your organization opens the link, compares the fingerprint and approves
the capabilities. See [Enroll a machine](#enroll-a-machine) for the files that are stored and
for a machine without a person in front of it. An agent that already has a client ID and a
secret from the portal is created with `new LumoAgent()`; see [Configuration](#configuration).

## Configuration

`new LumoAgent(options?)`. Every option falls back to an environment variable.

| Option | Environment variable | Default | Description |
|---|---|---|---|
| `baseUrl` | `LUMOAUTH_URL` | `https://app.lumoauth.dev` | The LumoAuth host. Use `https://eu.app.lumoauth.dev` for the EU region |
| `customDomain` | `LUMOAUTH_CUSTOM_DOMAIN` | none | The organization's own domain, for example `auth.acme.com`. It wins over `baseUrl`. See [Use a custom domain](#use-a-custom-domain) |
| `orgId` | `LUMOAUTH_ORG_ID` | none | The organization slug. Every namespace needs it, unless `customDomain` is set |
| `clientId` | `LUMOAUTH_AGENT_CLIENT_ID` | the enrolled agent | The agent's OAuth client ID |
| `clientSecret` | `LUMOAUTH_AGENT_CLIENT_SECRET` | none | The agent's OAuth client secret |
| `privateKey` | `LUMOAUTH_AGENT_PRIVATE_KEY` (PEM) | none | For a **Private key JWT** agent: a `ClientAssertionSigner` or the PEM private key. The agent then signs a client assertion instead of sending a secret. See [Private key JWT](#private-key-jwt-sign-in-without-a-secret) |
| `keyId` | `LUMOAUTH_AGENT_KEY_ID` | none | The `kid` of the registered public key, used with a PEM `privateKey` |
| `apiKey` | `LUMOAUTH_AGENT_API_KEY` | none | An agent API key from the portal (`agk_…`). It is the bearer credential of every request to LumoAuth, and no token request is made. See [An agent with an API key](#an-agent-with-an-api-key) |
| `profile` | `LUMOAUTH_AGENT_PROFILE` | `default` | The name of the stored enrollment, for a machine that runs more than one agent |
| `home` | `LUMOAUTH_HOME` | `~/.lumoauth` | The directory that holds stored enrollments |
| `issuer` | none | `{baseUrl}/orgs/{orgId}/api/v1`, or the bare domain with `customDomain` | The organization's issuer identifier, the assertion's `aud` |
| `scopes` | none | the agent's defaults | Scopes to request |
| `redirectUri` | none | none | The callback URL of the delegation consent flow |
| `timeout` | none | 30 000 ms | Request timeout |
| `fetch` | none | global `fetch` | A custom `fetch` |
| `dpop` | none | a new key for an enrolled agent, otherwise none | A `DpopProofSigner`. Every token the agent obtains is then bound to its key, and every request carries a DPoP proof. See [DPoP](#dpop-sender-constrained-tokens) |
| `traceparentProvider` | none | none | A function that returns the `traceparent` of the current trace. See [Trace context](#trace-context) |
| `reportUsage` | `LUMOAUTH_REPORT_USAGE` (`1` or `true`) | off | Report the usage that `trackUsage()` collects. See [Track model usage](#track-model-usage) |

An agent authenticates with one method. The SDK looks for them in this order: `clientSecret`,
`privateKey` or `apiKey` as an option; then the same three in the environment; then the
enrollment that `LumoAgent.enroll()` stored on this machine. A credential that you configure
always wins over a stored enrollment.

The constructor throws `LumoAuthConfigError` when two methods are given as options, when a
secret or a key comes without a client ID, when a stored enrollment cannot be used, or when the
custom domain is malformed. It does not call the server. When the SDK finds no credential and
no stored enrollment, the constructor succeeds and the first call that needs a token throws
`LumoAuthConfigError`. The message lists what the SDK looked for and names `LumoAgent.enroll()`.

### An agent with an API key

An agent of the API key type has no client secret and no access token. Its key is the credential
of each request, so the SDK treats it more strictly than a token that expires within the hour.

```ts
const agent = new LumoAgent({ orgId: 'acme-corp', apiKey: process.env.LUMOAUTH_AGENT_API_KEY });
```

- The key goes to LumoAuth only: as `Authorization: Bearer` on the agent routes, and as the
  client ID at the token endpoint of your organization.
- The key is never a subject token or an actor token. `mcp.getToken()`, `requestWorkloadGrant()`,
  `requestTransactionToken()` and the token exchange of `delegation` throw `LumoAuthConfigError`
  for such an agent. Give the agent a private key or an enrollment when it needs these calls.
- `apiKey` together with `dpop` is a `LumoAuthConfigError`, and so is a key that does not start
  with `agk_`. The error text never contains the key.
- No call returns the key. `getAccessToken()` and `authenticate()` throw `LumoAuthConfigError`,
  because such an agent has no access token. `ensureAuthenticated()` succeeds and makes no request.
- These calls work with the key: `ask()`, `isAllowed()`, `getCurrentAgent()`, `budget()`, the
  `approvals` calls, `reportToolCalls()`, `reportUsage()`, the task calls of `jit`, and
  `jit.redeem()` with a `grantId`. LumoAuth Guard works with such an agent too.
- To call another API, get a token for that API with `requireUserAuthorization()` or
  `getConnectionToken()`.

## Use a custom domain

An organization can serve LumoAuth on its own domain, for example
`https://auth.acme.com`. Pass the domain as `customDomain`, or set
`LUMOAUTH_CUSTOM_DOMAIN`:

```ts
import { LumoAgent } from '@lumoauth/agent';

const agent = new LumoAgent({
  customDomain: 'auth.acme.com',
  clientId: process.env.LUMOAUTH_AGENT_CLIENT_ID,
  clientSecret: process.env.LUMOAUTH_AGENT_CLIENT_SECRET,
});

if (await agent.isAllowed('documents:read')) {
  // The token came from https://auth.acme.com/api/v1/oauth/token
}
```

- No path has the `/orgs/{orgId}` segment, so `orgId` is not needed. When it
  is set too, the agent never puts it in a path.
- The custom domain wins over `baseUrl` and `LUMOAUTH_URL`. The agent sends
  no request to that address.
- The issuer is the bare domain, `https://auth.acme.com`. A private key JWT
  agent uses it as the audience of its client assertion. A DPoP proof names
  the URL on the domain.
- `attestWorkload({ customDomain, agentId, attestationToken })` takes the
  same option and reads the same variable.
- The token verifiers take `customDomain` in place of `issuer`:
  `createAccessTokenVerifier({ customDomain: 'auth.acme.com', resource })`.
  They then accept only tokens whose issuer is the bare domain. A token that
  names the platform issuer is refused.
- The value is a host name or an `https://` origin. `http://` is accepted
  only for `localhost`, `127.0.0.1` and `[::1]`. An empty value means that no
  custom domain is set.

AAuth follows other rules for its issuer. See
[AAuth on a custom domain](#aauth-on-a-custom-domain).

## Guides

### Enroll a machine

`LumoAgent.enroll()` gives an agent its identity without a secret in an environment file. The
machine creates a P-256 key pair and sends only the public key. A person approves a code in the
portal, and the private key never leaves the machine.

```ts
import { LumoAgent } from '@lumoauth/agent';

const agent = await LumoAgent.enroll({
  capabilities: ['invoices:read', { scope: 'payments:write', risk: 'write', label: 'Pay invoices', checked: false }],
  name: 'invoice-bot',
  onCode: ({ verificationUriComplete, userCode, keyFingerprint }) => {
    console.error(`Approve ${userCode} at ${verificationUriComplete} (key ${keyFingerprint})`);
  },
});
```

| Option | Default | Description |
|---|---|---|
| `capabilities` | required | What the agent asks for, written `<resource>:<action>`. A string is sent as a read capability that is ticked. An object sets `risk` (`read`, `write` or `destructive`), `label` and `checked`. LumoAuth grades each scope itself and can only raise the level |
| `name` | `<program> on <machine>` | The agent's name on the approval page |
| `hostLabel` | the machine name | The machine's name on the approval page |
| `host` | `other` | `openclaw` or `hermes` when the agent runs in that product |
| `delegation` | `false` | Ask that the agent may act on behalf of users |
| `onCode` | three lines on standard error | Called once with `userCode`, `verificationUri`, `verificationUriComplete`, `keyFingerprint` and `expiresIn` |
| `replace` | `false` | Enroll again and replace the stored enrollment |
| `signal` | none | Abort the wait |
| `profile`, `home`, `baseUrl`, `orgId`, `customDomain`, `fetch`, … | as for `new LumoAgent()` | Where the agent enrolls and where the files are stored |

The approver must compare the key fingerprint on the page with the one that the machine shows.
The SDK makes the same comparison with the answer of the server before it shows the code. When
they differ, `enroll()` throws `LumoAuthValidationError` and does not wait.

`enroll()` throws `LumoAuthApprovalDeniedError` when the person refuses and
`LumoAuthApprovalTimeoutError` when nobody approves before the code expires. A capability list
that is empty, has more than 200 entries, repeats a scope or uses the dot form (`invoices.read`)
throws `LumoAuthValidationError` before any request.

An enrollment is two files in `~/.lumoauth/agents/<host of LumoAuth>/<organization>/`:

| File | Content | Mode |
|---|---|---|
| `default.json` | The agent ID, the issuer, the token endpoint, the key ID and what the approver granted. No secret | `0600` |
| `default.key.pem` | The private key, as unencrypted PKCS#8 PEM | `0600` |

The directories have mode `0700`. `LUMOAUTH_HOME` moves the store, and `profile` (or
`LUMOAUTH_AGENT_PROFILE`) names the two files, for a machine with more than one agent. Keep
the directory out of version control and out of container images.

After the enrollment, `new LumoAgent()` with no credential loads the same files:

```ts
const agent = new LumoAgent();            // LUMOAUTH_ORG_ID set, or one enrollment stored
console.log(agent.enrollment?.agent_id);  // the stored record, or null for another credential
```

An enrolled agent signs a client assertion with the stored key for each token request. It also
creates a DPoP key in memory, so every token is bound to the running process. The SDK refuses
a key file that the group or other users can read; the error names the file and says
`chmod 600`. A stored enrollment that cannot be read is an error, and the SDK does not use
another credential in its place.

On a server without a person in front of it, enroll once in an interactive step, for example
in a set-up script, and mount the store directory for the service. The service then calls
`new LumoAgent()`. That call never starts an enrollment, because a process without a terminal
would wait for a person who is not there.

`agent.agents.startEnrollment()` and `agent.agents.pollEnrollment()` are the two requests
alone, for a tool that shows the code in its own interface and stores the key itself.

### Trace context

Every request that `LumoAgent`, `AAuthClient` and `attestWorkload` send to LumoAuth carries a
W3C `traceparent` header. LumoAuth stores the trace ID with each audit event, so you can find
the checks, approvals and tokens of one agent run in the audit log.

The SDK takes the value from the first source that has a valid one:

1. the `traceparent` option of a call, for example `agent.ask(action, context, { traceparent })`;
2. the `traceparentProvider` option of the client;
3. the current OpenTelemetry span, when your application has loaded `@opentelemetry/api`;
4. a new trace that the SDK starts for the call.

```ts
import { LumoAgent, newTraceparent, traceIdOf } from '@lumoauth/agent';

const traceparent = newTraceparent();          // one trace for this run of the agent
const agent = new LumoAgent({ traceparentProvider: () => traceparent });

await agent.ask('document:read');
console.log('audit trace', traceIdOf(traceparent));
```

A value that is not a valid `traceparent` is not sent; the SDK uses the next source. One public
call uses one trace ID for all its requests: `approvals.require()` sends the same ID on the
request that creates the approval and on every poll. The SDK does not depend on OpenTelemetry.
The header goes only to LumoAuth, never to another server such as the token endpoint of
another authorization server. `isValidTraceparent(value)` checks a value.

### Check before acting

`ask()` returns the decision and the reason. `isAllowed()` returns only the
boolean.

```ts
const decision = await agent.ask('tickets:write', { ticket: 'T-42' });
// decision.allowed, decision.action, decision.reason, decision.audit_id
```

The decision comes from the agent's capabilities and the organization's
policies. The server always sets `ip`, `userAgent`, `requestMethod` and
`requestPath` in the context from the real request. Values that you send under
those names move to `pep`.

To line the decision up with your own trace, pass the W3C `traceparent` of
the current span. LumoAuth writes its trace ID into the audit entries of the
call. `isAllowed()` and `authorizeMcpTool()` take the same option, and
`signal` aborts the request:

```ts
await agent.ask('tickets:write', { ticket: 'T-42' }, { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' });
```

A malformed `traceparent` throws `LumoAuthValidationError` before any
request. An OpenTelemetry HTTP instrumentation adds the header to every call
without this option.

### Check a capability locally

`hasCapability()` reads the agent's capabilities and matches a name the way
the server does. It checks only the capabilities, not your policies or the
token's scope: use `ask()` for the decision.

```ts
if (await agent.hasCapability('web:search')) {
  // A held web:search or web:* covers it.
}
```

To match a list that you already have, such as the `capabilities` claim of a
verified token, use the functions behind it:

```ts
import { anyCapabilityCovers, capabilityCovers, normalizeCapability } from '@lumoauth/agent';

anyCapabilityCovers(['tickets:read', 'invoices:*'], 'Invoices.Approve'); // true
capabilityCovers('invoices:*', 'invoices');                               // false
normalizeCapability('Invoices.Read');                                     // 'invoices:read'
```

- Names compare in one form: trimmed, ASCII letters in lower case, `.` read
  as `:`, repeated `:` collapsed and trimmed. A `-` is part of a name, so
  `invoices-read` is not `invoices:read`.
- `*` covers every action. A name that ends in `:*` covers every action
  under that prefix, at any depth, but not the prefix itself: `invoices:*`
  covers `invoices:read` and `invoices:read:draft`, not `invoices`.
- Token scopes are different: they compare exactly. `tokenScopes` and
  `accessTokenScopes()` give the scope values as they are.

### When the budget is spent

A metered call (the token grant, `ask()`, JIT requests, workload
attestation) answers 429 with the code `budget_exceeded` when the agent's
budget is spent. The SDK throws `LumoAuthBudgetExceededError`. It extends
`LumoAuthRateLimitError`, so a `catch` for the rate-limit error catches it
too. `retryAfter` is the number of seconds until the spent window ends.

```ts
import { LumoAuthBudgetExceededError, LumoAuthRateLimitError } from '@lumoauth/agent';

try {
  await agent.ask('tickets:write');
} catch (err) {
  if (err instanceof LumoAuthBudgetExceededError) {
    // Stop the run; try again in err.retryAfter seconds.
  } else if (err instanceof LumoAuthRateLimitError) {
    // Too many requests: wait err.retryAfter seconds and retry.
  }
}
```

### Track model usage

LumoAuth does not see the model calls of your agent, so token and cost budgets count only the
usage that the agent reports. Switch tracking on, and hand each model answer to the agent:

```ts
const agent = new LumoAgent({ reportUsage: true });   // or LUMOAUTH_REPORT_USAGE=1

const answer = await openai.chat.completions.create({ model, messages });
agent.trackUsage(answer);                 // or agent.trackUsage(1200, 0.004): tokens, cost in US dollars

await agent.flushUsage();                 // before the process ends
```

`trackUsage()` returns at once and never throws for a failed report, so reporting cannot stop
the work of the agent. The SDK adds the counts up and sends the total 60 seconds after the
first count that is still pending, when 100 000 tokens are pending, and on `flushUsage()`.
After a failed report the SDK keeps the total and waits 60 seconds before the next attempt.

Tracking is off by default. With tracking off, `trackUsage()` keeps nothing and sends nothing.
A negative count or cost throws `LumoAuthValidationError` in both states.

`trackUsage()` reads only the token counts of a model answer and keeps no reference to the
answer. `tokensFromUsage(answer)` is the reader. It accepts `usage.total_tokens`,
`usage.input_tokens` + `usage.output_tokens`, `usage.prompt_tokens` + `usage.completion_tokens`,
`usageMetadata.totalTokenCount` and `usage_metadata`, and returns 0 for another shape.

`flushUsage()` returns the answer of LumoAuth, or `undefined` when nothing is pending.
`budget.exhausted` in the answer is `true` when the budget is spent; `agent.reportedBudget`
holds the budget state of the last accepted report. `agent.reportUsage({ tokens, costUsd })`
still sends one report at once, without tracking.

### Report tool calls

A receipt tells LumoAuth that the agent made a tool call and how the call was decided. The
audit log then has one entry for each call, marked as reported by the agent. A receipt holds a
SHA-256 digest of the arguments and never the arguments or the result.

```ts
import { toolCallReceipt } from '@lumoauth/agent';

const decision = await agent.ask('github:write', { repo: 'acme/api' });
const started = Date.now();
const result = decision.allowed ? await createIssue(args) : null;

await agent.reportToolCalls([
  toolCallReceipt({
    tool: 'github__create_issue',
    serverId: 'github',
    decision: decision.allowed ? 'allowed' : 'denied',
    outcome: decision.allowed ? 'succeeded' : undefined,
    durationMs: Date.now() - started,
    arguments: args,                      // only the digest is kept
    auditId: decision.audit_id ?? undefined,
  }),
]);
```

| Member | Description |
|---|---|
| `tool` | Required. The name of the tool, at most 200 characters |
| `decision` | Required. `allowed`, `approved`, `denied`, `refused`, `expired` or `blocked` |
| `outcome` | `succeeded`, `failed` or `not_run`. A call that was denied, refused, expired or blocked did not run: the SDK sends `not_run` |
| `serverId` | The MCP server or tool group of the tool |
| `durationMs` | A whole number of milliseconds |
| `argumentsSha256` | The digest of the arguments. `toolCallReceipt()` computes it from `arguments`; `argumentsSha256(args)` computes it alone |
| `auditId` | The `audit_id` of the `ask()` answer for the call: 16 lower-case hex characters |
| `actionId` | The action that the call belongs to: `act_` and 24 lower-case hex characters |
| `taskId` | The task that the call belongs to: 1 to 100 letters, digits, `_`, `.`, `:` and `-` |
| `traceparent` | The trace of the call, as a W3C `traceparent` value |
| `occurredAt` | A `Date` or RFC 3339 text. Default: the time at which `toolCallReceipt()` was called |
| `errorCode` | A short code for a failed call (1 to 64 letters, digits, `_`, `.`, `:` and `-`), never an error message with data in it |

`reportToolCalls()` returns the number of receipts that LumoAuth recorded. It sends a long list
in requests of 50. A receipt that breaks a rule, or that has a member such as `arguments` or
`result`, throws `LumoAuthValidationError` before any request. The call does not retry and does
not queue. Catch its errors when you report in the background, so that a failed report never
changes the outcome of the tool call.

The digest is over canonical JSON (sorted keys, no white space), so the same arguments give the
same digest in every LumoAuth SDK.

### Ask a user for authorization

`requireUserAuthorization()` asks a named user to authorize one action while the user is
somewhere else (CIBA). The user gets a prompt, and the agent gets a short-lived token for
exactly that action. For some requests, a reviewer must approve too.

```ts
const token = await agent.requireUserAuthorization(
  {
    loginHint: 'ada@acme.com',
    authorizationDetails: { type: 'email_access', actions: ['send'], identifier: 'board@acme.com' },
    bindingMessage: 'Send Q3 report to board list',
  },
  { onPending: ({ description }) => console.log(description ?? 'Waiting…') },
);

await sendEmail({ authorization: `Bearer ${token.accessToken}` });
```

The call returns only when the request was approved and a token was issued. A refusal throws
`LumoAuthApprovalDeniedError`, and an expired request throws `LumoAuthApprovalTimeoutError`, so
the line after the call never runs for them. The result has `accessToken`, `tokenType`,
`expiresIn`, `authorizationDetails` (the approved list), `jitRequestId` and `taskId`. There is
no refresh token.

Name the user with `loginHint` (email address or username) or with `idTokenHint`, never both.
`authorizationDetails` is one RFC 9396 object with a `type`. `requestedExpiry` and
`requestedTtl` are optional numbers of seconds. A request that breaks one of these rules throws
`LumoAuthValidationError` before any request.

`startUserAuthorization(request)` and `pollUserAuthorization(authReqId)` are the two steps
alone, for an agent that stores the request and polls from another process. A poll returns
`{ status: 'pending', slowDown, description }` or `{ status: 'approved', token }`.

### Pass a transaction token to internal services

A transaction token carries the user, the scope and the purpose of one request to the services
behind the agent. It lasts 300 seconds and is not an access token.

```ts
import { verifyTransactionToken } from '@lumoauth/agent';

// In the agent: exchange the token of the incoming request.
const { token } = await agent.requestTransactionToken(incomingAccessToken, {
  purpose: 'schedule-meeting',
  scopes: ['calendar:read'],
});
await fetch('https://calendar.internal/slots', { headers: { 'Txn-Token': token } });

// In the internal service: verify it locally.
const claims = await verifyTransactionToken(request.headers.get('txn-token')!, {
  issuer: 'https://app.lumoauth.dev/orgs/acme-corp/api/v1',
});
if (!claims.azd.scope?.split(' ').includes('calendar:read')) throw new Error('forbidden');
```

`scopes` narrows the scope of the incoming token; without it the transaction token carries the
same scope. `purpose` is 1 to 64 printable ASCII characters without a space. The organization
must have transaction tokens switched on.

`verifyTransactionToken()` checks the token type (`txn_token+jwt`), the signature against the
organization's keys, the issuer, the audience (the issuer followed by `/txn`) and the times,
with 60 seconds of leeway. No option skips a check. It returns `txn`, `sub`, `purp`, `azd`,
`req_ctx`, `iat` and `exp`, and throws `AccessTokenError` for a token that fails a check. With
a custom domain, pass `customDomain` in place of `issuer`. An access token is refused here, and
`verifyAccessToken()` refuses a transaction token. An application's back end makes the same
request with `lumo.auth.requestTransactionToken()` of `@lumoauth/backend`.

### Ask a person for approval

`approvals.require()` returns only when the person approved. Put it in front
of the action, and the action runs for an approval and for nothing else.

```ts
const approval = await agent.approvals.require({
  taskId: 'delete-42',
  reason: 'Delete 1,204 archived invoices',
  impact: 'critical',               // 'low' | 'medium' | 'high' | 'critical'; default 'medium'
  onBehalfOf: 'ada@acme.com',       // email or user ID
  meta: { count: 1204 },            // shown to the user
  timeoutMs: 130_000,               // default: `expiresIn` (120 seconds) plus 5 seconds
});
await deleteInvoices();             // runs only after an approval
console.log(approval.approvedBy, approval.respondedAt);
```

Every other outcome throws:

| Outcome | Error |
|---|---|
| The person denied | `LumoAuthApprovalDeniedError` |
| The request expired, or `timeoutMs` passed while it was pending | `LumoAuthApprovalTimeoutError` (`err.approval.status` is `expired` or `pending`) |
| A status that the SDK does not know | `LumoAuthApprovalDeniedError`; the message names the status |
| No prompt reached a device | `LumoAuthApprovalNotDeliveredError` |
| A failed call | `LumoAuthApiError` and its subclasses, or `LumoAuthNetworkError` |

`err.approval` holds the last result, with the `token` to check again later
through `agent.approvals.getStatus(token)` or `agent.approvals.wait(token)`.

`approvals.requestAndWait()` takes the same options and returns the outcome
as a value, for code that handles a denial as a normal case. `status` is
`approved`, `denied`, `expired`, or `pending` when the wait ended first.
Check `approved` before you act:

```ts
const result = await agent.approvals.requestAndWait({ taskId: 'delete-42', reason: 'Delete invoices', onBehalfOf: 'ada@acme.com' });
if (!result.approved) return `Not deleted: ${result.status}`;
```

When the user has no enrolled push device, no prompt is sent. `require()`
and `requestAndWait()` then throw `LumoAuthApprovalNotDeliveredError`. Check
`err.reason`:

- `email_fallback_sent`: the server emailed the user a notice with no
  approval link. There is no token, so the SDK does not poll. An unknown
  user gets the same answer.
- `no_enrolled_device`: the email could not be sent either.

```ts
import { LumoAuthApprovalNotDeliveredError } from '@lumoauth/agent';

try {
  await agent.approvals.require({ taskId: 'delete-42', reason: 'Delete invoices', onBehalfOf: 'ada@acme.com' });
} catch (err) {
  if (err instanceof LumoAuthApprovalNotDeliveredError) {
    // Ask the user to check their email, or to enrol the LumoAuth app.
  } else throw err;
}
```

`agent.approvals.create()` sends the request without waiting. It returns
`status: 'pending'` and a `token` when a prompt was sent. Otherwise it
returns `status: 'email_fallback_sent'` and `token: null`, without throwing.

#### Ask the agent's owner

Leave `onBehalfOf` out, and LumoAuth asks the user who is set as the owner of the agent. The
agent does not need **May act on behalf of users** for this form.

```ts
const approval = await agent.approvals.require({
  taskId: 'email-summary-doc-001',
  reason: 'Email the summary of doc-001 to the finance team',
});
```

`approvals.create()` returns `approvalUrl` for such a request: the page where the owner answers.
Show the address to the owner only.

#### One approval, one action

An approval keeps the status `approved`, so code that only reads the status can run the action a
second time. For that reason `require()` redeems one use of the approval before it returns.
Pass the call that the approval is for as `call`, and LumoAuth binds the approval to that call.

```ts
const call = { name: 'refund_order', arguments: { order: 'order_8841', amount: '50.00', currency: 'USD' } };

const approval = await agent.approvals.require({
  taskId: 'refund-order-8841',
  reason: 'The customer reported a damaged item in order 8841',
  call,
});
// approval.redemption: { redeemed: true, use: 1, maxUses: 1, usesRemaining: 0 }
await refundOrder(call.arguments); // runs only after LumoAuth recorded the use
```

The SDK sends the digest of the call, `callDigest(call.name, call.arguments)`, and the arguments
stay in your process. `require()` returns only when the person approved and LumoAuth answered the
redemption with `redeemed: true`. Every other answer throws, and the action must not run. A
refused redemption keeps the server's code in `error.code`, for example `grant_used` or
`call_mismatch`. The SDK sends one redemption request and never repeats it, because a second
request spends a second use.

Pass `redeem: false` when the action runs later, and call `approvals.redeem(approval.token,
{ callSha256: approval.callSha256 })` right before it. `requestAndWait()` never redeems. The
[repository README](../../README.md#one-approval-one-action) describes the digest, the amount
form and the two errors for a limit that LumoAuth applies to approvals.

### Request just-in-time permissions

```ts
await agent.jit.createTask({ name: 'Analyse the Q4 report', onBehalfOf: 'ada@acme.com' });

const result = await agent.jit.requestPermission(
  { type: 'file_access', actions: ['read'], identifier: 'report_q4.pdf' },
  { justification: 'The user asked for Q4 revenue', ttl: 300 },
);

if (result.status === 'approved') {
  const token = await agent.jit.getToken(result.request_id);
  // Send it to the resource; the resource checks it with verifyJitToken().
}

await agent.jit.completeTask();   // ends the task and revokes its tokens
```

When a request needs approval, `requestPermission()` keeps polling until a
person answers. It polls every 5 seconds for up to 5 minutes; pass `waitForApproval: false` to
return at once. A JIT token lasts at most 900 seconds.

### Act for a user

The person consents to an application of your organization, never to the
agent. The application's client ID and one of its registered redirect URIs go
into the authorization request, with PKCE; the application redeems the code
and holds the person's tokens. The agent then exchanges the person's token.

```ts
const agent = new LumoAgent({
  application: {
    clientId: process.env.APP_CLIENT_ID!,          // the application, not the agent's agt_… ID
    clientSecret: process.env.APP_CLIENT_SECRET,   // only for a confidential application
    redirectUri: 'https://app.example.com/consent/callback',
  },
});

const { url } = await agent.delegation.buildConsentUrl('session-1', {
  scopes: ['documents:read'],   // allowed for the application and held by the agent
  offlineAccess: true,          // a refresh token, for renewal and revoke()
});
// …the person consents and returns with ?code=…&state=…
await agent.delegation.handleConsentCallback('session-1', code, state);

const delegated = await agent.delegation.exchange('session-1', ['documents:read'], {
  resource: 'https://api.example.com',   // becomes the token's aud
});

await agent.delegation.revoke('session-1'); // true: the grant ended at LumoAuth
```

`handleConsentCallback()` returns `false` for a wrong `state` or a refused
code. `revoke()` revokes the person's refresh token as the application, which
ends every delegated token of that grant, and returns `true`. Without
`application` or a refresh token it only forgets the local state and returns
`false`; the delegated tokens then stay valid until they expire.
`getConsentUrl()` is deprecated and throws: it named the agent as the client.

When your application already holds the person's access token, call
`agent.delegation.setUserToken('session-1', accessToken)` instead of the
consent steps. A session belongs to one person at a time: this call, and a new
consent, end the delegated token that the session had before. The token types and the `resource` option are explained in the
[workspace guide](../../README.md#act-on-a-users-behalf-delegation).

### Act for a user of your own identity provider

Your application can keep its own sign-in, for example with Clerk, Auth0 or Auth.js. The
agent gives LumoAuth the JWT that your identity provider issued for the signed-in user, and
gets a token with which it acts for that user:

```ts
const token = await agent.tokenForUser({
  subjectToken: sessionJwt,                // the user's JWT of your identity provider
  scope: 'invoices:read',                  // optional
  resource: 'https://api.example.com',     // optional: the one API that the token is for
});
```

The organization registers the identity provider first, in the portal under **Users from
your identity provider**, and allows this agent there. The agent must also be allowed to act
on behalf of users. LumoAuth refuses the token of an identity provider that is not registered
there. The error is a `LumoAuthApiError`: `code` is the OAuth error, the message is the
sentence of `error_description`, and `body.error_uri` names the page that explains the refusal.
An agent with an API key cannot make this exchange, and the call throws `LumoAuthConfigError`.

The request is an RFC 8693 token exchange, made as `delegation.exchange()` makes it. The
agent's own access token is the actor token, and the request carries a DPoP proof when the
agent's tokens are DPoP-bound. In the answer, `sub` is LumoAuth's id of the user, `act` is
the agent, and `subject_origin` holds the issuer and the subject of your identity provider.
An API that verifies the token reads them as `claims.subject_origin`, or as
`principal.subjectOrigin` with `createBearerAuthenticator()`.

Each call makes one request, and the agent keeps neither the user's token nor the answer.
In a Next.js application, `agentTokenForUser()` of `@lumoauth/nextjs/server` keeps the answer
in memory until it expires.

### Call an outside API with the token vault

The token vault keeps third-party tokens (Google, GitHub, Slack, …) for the agent: one machine
credential per connection, or the accounts that users linked themselves. The agent asks for a
live token just before it calls the provider. Both calls use the agent's own token, renewed as
usual (and DPoP-bound with a `dpop` signer). A token narrowed with `scopes` is refused.

```ts
const connections = await agent.listConnections();
// [{ connectionId: 'conn_1f3a…', name: 'Google Workspace', provider: 'google', userDelegated: true, … }]

const { accessToken } = await agent.getConnectionToken('conn_1f3a…', { userId: 'ada@acme.com' });
await fetch('https://www.googleapis.com/drive/v3/files', { headers: { Authorization: `Bearer ${accessToken}` } });
```

Use the token for the call and drop it: do not store or log it. Refresh tokens never leave
LumoAuth. Leave `userId` out for a machine connection. A user-delegated token needs the agent's
"act on behalf of users" switch, and the user must have allowed this agent on their grant.

A refusal keeps the server's reason in `err.body.error`:

| `body.error` | Class | Meaning |
|---|---|---|
| `connection_not_found`, `grant_not_found` | `LumoAuthNotFoundError` | No such connection, or the user has not linked it (also for an unknown user) |
| `agent_not_allowed`, `connection_disabled` | `LumoAuthPermissionDeniedError` | The connection does not allow this agent, or it is off |
| `delegation_not_permitted`, `delegation_not_allowed` | `LumoAuthPermissionDeniedError` | The agent may not act for users, or this user did not allow it |
| `insufficient_scope` | `LumoAuthPermissionDeniedError` | The token was narrowed with `scopes` |
| `grant_revoked`, `grant_expired`, `refresh_failed` | `LumoAuthApiError` (409) | The user must link the account again |
| `refresh_in_progress`, `provider_unavailable` | `LumoAuthApiError` (503) | Try again shortly |
| `rate_limited`, `budget_exceeded` | `LumoAuthRateLimitError`, `LumoAuthBudgetExceededError` | Too many token requests, or the agent's budget is spent |

### Check every tool call with LumoAuth Guard

The Guard is a check outside the model on every tool call that goes through your wrapped
tools. It allows the call, asks a person, or blocks it. It reads the tool's name, its
description, your label and the arguments, and what LumoAuth grants the agent. It never reads
what the model says about the call.

The Guard is not a sandbox, and it does not detect injected text. A tool that you did not
wrap, and code that calls a tool's function directly, are not checked.

Set it up once. The command enrolls the agent by code, so no secret goes into an environment
file. It ends with three results: a read that ran, a write that waits for a person, and a
destructive call that was blocked.

```bash
npm install @lumoauth/agent
npx lumoauth-guard setup --url https://app.lumoauth.dev/orgs/acme/portal
```

Then wrap the tools:

```ts
import { generateText } from 'ai';
import { guardTools } from '@lumoauth/agent/guard/ai-sdk';

const tools = guardTools({ getWeather, sendEmail, deleteCustomer });
const result = await generateText({ model, tools, prompt });
```

| Framework | Import | Support | Tested from |
|---|---|---|---|
| Vercel AI SDK | `@lumoauth/agent/guard/ai-sdk` | Supported | `ai` 7.1 |
| LangChain.js and LangGraph.js | `@lumoauth/agent/guard/langchain` | Experimental | `@langchain/core` 1.1.48, `@langchain/langgraph` 1.1 |
| OpenAI Agents SDK | `@lumoauth/agent/guard/openai-agents` | Experimental | `@openai/agents` 0.24.0 |
| Mastra | `@lumoauth/agent/guard/mastra` | Experimental | `@mastra/core` 1.91 |
| Claude Agent SDK | `@lumoauth/agent/guard/claude-agent-sdk` | Experimental | `@anthropic-ai/claude-agent-sdk` 0.3.317 |
| Plain tools | `@lumoauth/agent/guard` | Supported | |

The adapter for the Vercel AI SDK is the supported one. Its reference application is the
Next.js agent starter (`npx create-lumo-agent my-agent`), and its tests run against the real
`ai` package before every release. The experimental adapters work and have tests against
their frameworks. Their interface can change in a minor version, and they have no reference
application.

To show each decision in your own interface, give the AI SDK adapter a function:

```ts
const tools = guardTools(myTools, {
    onDecision: (decision) => console.log(decision.tool, decision.status, decision.message, decision.approvalUrl),
});
```

`status` is `allowed`, `blocked`, `waiting`, `approved`, `refused` or `expired`. With
`waiting`, `approvalUrl` is the page in LumoAuth where the agent's owner answers.

What you get:

- **Six tiers.** Every tool is `read`, `write`, `execute`, `external`, `destructive` or
  `admin`, from your label, else from its name, else from its description. A tool that the
  Guard does not recognise is `execute`.
- **Rules in LumoAuth.** The agent's capabilities decide: `tier:read` allows every reading tool
  of yours, `tool:send_email` allows one tool. Change them on the agent's page; the running
  agent follows at its next refresh.
- **Approvals for one exact call.** The Guard writes the approval text from the tool name and
  the arguments. It binds the approval to a SHA-256 digest of the call and runs only that call.
  Changed arguments at resume are refused. A LumoAuth approval is redeemed for that digest
  before the tool runs. A refusal stays a refusal, also when the agent gets the capability while
  the run waits. After an approval the Guard decides the call again, so a suspended agent or a
  protected path still stops it.
- **One session for an agent and its sub-agents.** The calls of an agent that a guarded tool
  runs belong to the session of the outer call. Untrusted content that the inner agent read
  then counts for the outer agent too. Wrap the tools of the inner agent as well.
- **Approval text that states what is missing.** The text shows at most five lines about the
  arguments: commands first, then who, how much and where, then the arguments that the tool's
  schema declares. When a call has more, the last line says how many are not shown. Secret
  values are hidden. A value that a shell would run is always shown.
- **Protected files.** Credential stores and the Guard's own files are blocked. Files that can
  run code later ask first, such as `.claude/settings.json`, `.mcp.json` and Git hooks. The
  Guard checks a path in every form in which a program can open it, and follows links.
- **Whole folders.** A search, copy or deletion of a folder that holds a credential store asks
  first, for example of the home directory. A search inside a project does not. A `.env` file
  inside the searched folder is not noticed. Add such a path to `extraProtectedPaths`.
- **A kill switch.** Suspend the agent in LumoAuth: its next tool call is blocked at most
  `refreshSeconds` later (60 by default, 30 at least). An agent that cannot reach LumoAuth runs
  for at most 360 seconds on its last answer, and then every call is blocked.
- **Budgets.** `max_steps` and `timeout_seconds` of the agent's budget apply to one run:
  `await guard.run(() => generateText({ model, tools, prompt }))`.
- **Reporting is off by default.** Receipts and token counts are sent only when you say yes in
  set-up or in the settings.

With the Claude Agent SDK, set `settingSources: []` in the options unless your agent needs the
settings of the machine. Claude Code then loads no hooks, permissions or MCP servers from
files that a tool could have changed.

On Windows the rules read drive letters, `\\`, network paths, short names and names without
regard to case. These rules are tested with Windows paths on Linux, and not on a Windows machine.

A call that does not run throws a `GuardError` (`ToolBlocked`, `ApprovalDenied`,
`ApprovalTimeout`, `ApprovedCallChanged`, `BudgetExceeded` and others). Each adapter gives
`error.forModel()` to the model as the result of the tool call, so the run goes on.

Commands: `npx lumoauth-guard setup | status | selftest | lock | unlock`. The Guard needs
Node.js 20 or later. The documentation has one page for each framework:
https://docs.lumoauth.dev/agents/guard

## `LumoAgent` reference

### Properties and methods

| Member | Returns | Description |
|---|---|---|
| `authenticate(scopes?)` | `Promise<string>` | Runs the client credentials grant now. You rarely need it, because every call signs in when needed. Throws `LumoAuthConfigError` for an agent with an API key |
| `getAccessToken()` | `Promise<string>` | The current access token, refreshed when it is about to expire. Throws `LumoAuthConfigError` for an agent with an API key |
| `ensureAuthenticated()` | `Promise<void>` | Resolves when the agent can call LumoAuth: it signs in when the agent has no valid token. It returns no token, and it makes no request for an agent with an API key |
| `tokenScopes` | `string[]` | The scopes that the server granted to the current token |
| `tokenType` | `string \| null` | `DPoP` when the current token is sender-constrained, otherwise `Bearer`; `null` before the first sign-in |
| `dpopSigner` | `DpopProofProvider \| undefined` | The signer passed as `dpop` |
| `ask(action, context?, options?)` | `Promise<AgentAskResult>` | The full decision for an action. `options`: `traceparent`, `signal` |
| `isAllowed(action, context?, options?)` | `Promise<boolean>` | `ask()` reduced to a boolean |
| `getCurrentAgent()` | `Promise<AgentIdentity>` | The agent's identity, capabilities and workspace |
| `capabilities()` | `Promise<string[]>` | The agent's capabilities |
| `hasCapability(name)` | `Promise<boolean>` | Whether a capability covers `name`, matched as the server does. See [Check a capability locally](#check-a-capability-locally) |
| `budget()` | `Promise<AgentBudget>` | The agent's budget policy, or `{}` when none is set |
| `reportUsage({ tokens, costUsd })` | `Promise<UsageReportResult>` | Report model tokens and cost; token and cost limits count only reported usage |
| `trackUsage(usage, costUsd?)` | `void` | Add a token count or a model answer to the tracked total. See [Track model usage](#track-model-usage) |
| `flushUsage()` | `Promise<UsageReportResult \| undefined>` | Report the tracked total now |
| `pendingUsage`, `reportedBudget` | `{ tokens, costUsd }`, budget state or `null` | The total that is not yet reported, and the budget state of the last accepted report |
| `reportToolCalls(receipts, { signal? })` | `Promise<number>` | Send tool-call receipts; returns the number recorded. See [Report tool calls](#report-tool-calls) |
| `startUserAuthorization(request)` | `Promise<{ authReqId, expiresIn, interval }>` | Start a request for a user's authorization (CIBA) |
| `pollUserAuthorization(authReqId, { signal? })` | `Promise<UserAuthorizationPoll>` | One poll: the pending state or the token |
| `requireUserAuthorization(request, { onPending? })` | `Promise<UserAuthorizationToken>` | Start, wait and return the token; throws when the user refuses or nobody answers. See [Ask a user for authorization](#ask-a-user-for-authorization) |
| `requestTransactionToken(subjectToken, { purpose?, scopes?, subjectTokenType? })` | `Promise<{ token, expiresIn, issuedTokenType }>` | A transaction token for the services behind the agent. See [Pass a transaction token to internal services](#pass-a-transaction-token-to-internal-services) |
| `LumoAgent.enroll(options)` (static) | `Promise<LumoAgent>` | Enroll this machine by code, or load the stored enrollment. See [Enroll a machine](#enroll-a-machine) |
| `enrollment` | `StoredEnrollment \| null` | The stored enrollment that the agent loaded, or `null` for another credential |
| `toJSON()` | `object` | What `console.log(agent)` and `JSON.stringify(agent)` show: the address, the client ID and the method, never a secret or a token |
| `listConnections()` | `Promise<VaultConnection[]>` | The token vault connections that the agent may use. See [Call an outside API with the token vault](#call-an-outside-api-with-the-token-vault) |
| `getConnectionToken(connectionId, { userId? })` | `Promise<{ accessToken, tokenType, expiresAt, scopes }>` | A live third-party token of a connection |
| `tokenForUser({ subjectToken, scope?, resource? })` | `Promise<string>` | An access token with which the agent acts for a user of your own identity provider. See [Act for a user of your own identity provider](#act-for-a-user-of-your-own-identity-provider) |
| `requestWorkloadGrant(audience, { scopes? })` | `Promise<WorkloadGrant>`: `{ grant, expiresIn, scope, audience }` | A grant that names this agent at another authorization server. `audience` is that server's issuer identifier. See [Workload Authorization Grant](../../README.md#workload-authorization-grant-tokens-at-another-authorization-server) |
| `redeemWorkloadGrant(grant, resource, { scopes?, tokenEndpoint? })` | `Promise<TokenResponse>` | Presents a grant for an access token for one `resource`. `tokenEndpoint` is the token endpoint of the other authorization server; without it, your own organization's |
| `baseUrl`, `orgId`, `clientId` | `string` | The resolved configuration |

### Namespaces

| Namespace | What it does | Methods |
|---|---|---|
| `agents` | Agent identity | `ask`, `isAllowed`, `me`, `getCurrentAgent`, `capabilities`, `budget`, `reportUsage`, `reportToolCalls`, `startEnrollment`, `pollEnrollment`, `register`, `authorizeMcpTool(serverId, tool)` |
| `approvals` | Push approval for agent actions | `require` (returns only an approval), `requestAndWait` (returns the outcome), `create`, `getStatus`, `wait` |
| `jit` | Just-in-time permissions | `createTask` (`parentTaskId` names the task of the agent that handed the work over), `requestPermission`, `getRequestStatus`, `getToken`, `completeTask`. `listPendingRequests` and `evaluateTask` (runs the risk evaluation of a task now) are the human reviewer's calls. They need a user token with `jit:approve`, so the server rejects an agent's own token |
| `delegation` | Act for a user, or hand work to a sub-agent, with RFC 8693 token exchange | `buildConsentUrl`, `handleConsentCallback`, `setUserToken`, `exchange`, `request`, `delegateToSubAgent`, `revoke`, `revokeAll`, `hasDelegation`, `activeSessions`. `getConsentUrl` is deprecated and throws |
| `mcp` | Secured MCP servers | `getToken`, `getTokenDetailed`. Pass the MCP server's https URL, such as `https://mcp.example.com/mcp`. The SDK sends it as the RFC 8707 `resource`, so the token's `aud` is that URL. Any other ID throws `LumoAuthValidationError`. The token works only at that MCP server. With a `dpop` signer the token is DPoP-bound (`tokenType: 'DPoP'`). `authorizeTool({ serverId, subject, tool })` lets an MCP server check one tool call with its own `mcp:authorize` token. A deny returns `allowed: false` |

The parameters of each method are in the
[workspace API reference](../../README.md#api-reference).

## Private key JWT: sign in without a secret

An agent registered with the **Private key JWT** identity type has no client
secret. Whenever it needs a token, it signs a short-lived JWT (a client
assertion, RFC 7523) with its private key. Only the public key is registered.

```ts
import { ClientAssertionSigner, LumoAgent } from '@lumoauth/agent';

const signer = ClientAssertionSigner.generate('ES256', 'agent-2026-11');
// Store signer.privateKeyPem in your secret store; paste signer.jwks into the agent's public keys.

const agent = new LumoAgent({
    clientId: 'agt_0123456789abcdef',
    privateKey: ClientAssertionSigner.fromPem(process.env.LUMOAUTH_AGENT_PRIVATE_KEY!, { keyId: 'agent-2026-11' }),
});
await agent.authenticate();
```

Every token request carries a new assertion: `iss` and `sub` are the agent ID,
`aud` is the organization's issuer identifier, `exp` is 60 seconds ahead and
`jti` is random. `ClientAssertionSigner` signs with ES256, ES384, ES512,
EdDSA, RS256 to RS512 or PS256 to PS512; `agent.createClientAssertion()` gives
you one for another call. Combine it with `dpop` to also bind the tokens to a key.

## DPoP: sender-constrained tokens

An MCP server registered with "Require DPoP" accepts only tokens that are
bound to the caller's key (RFC 9449). Give the agent a `DpopProofSigner`.
The client-credentials token, every MCP token exchange, every delegation
exchange and every API call then carry a DPoP proof, and the tokens come
back with `token_type: "DPoP"`. The server's `use_dpop_nonce` answer is
retried once, and the latest `DPoP-Nonce` is remembered per origin. The
retry signs a new client assertion (a private key JWT agent, a delegation
exchange with `private_key_jwt`), because each assertion works once.
`attestWorkload()` takes `attestationToken` as a function too, so that the
retry can send a fresh workload token where the platform issues one per
request.

```ts
import { LumoAgent, DpopProofSigner, buildDpopHeaders } from '@lumoauth/agent';

// One key per agent instance. ES256 (P-256) by default; 'EdDSA' reuses an
// Ed25519 key, so the AAuth key can double as the DPoP key.
const dpop = DpopProofSigner.generate();
// Or load one: new DpopProofSigner({ privateKeyPem: process.env.AGENT_DPOP_KEY! })

const agent = new LumoAgent({ dpop });

const mcp = await agent.mcp.getTokenDetailed('https://mcp.example.com/mcp');
// mcp.tokenType === 'DPoP'

// Each MCP request needs a fresh proof that names the token (ath).
const headers = await buildDpopHeaders(dpop, {
  method: 'POST',
  url: 'https://mcp.example.com/mcp',
  accessToken: mcp.accessToken,
  tokenType: mcp.tokenType,   // 'Bearer' here falls back to a plain Bearer header
});
await fetch('https://mcp.example.com/mcp', { method: 'POST', headers, body });
```

`fetchWithDpop(fetch, url, init, dpop, { accessToken })` does the same and
also retries a `use_dpop_nonce` challenge from the MCP server. With
`accessToken` it sets `Authorization: DPoP <token>` and drops any other
`Authorization` of `init`, so a request never carries a Bearer and a DPoP
scheme together. Without it (a token request), an HTTP Basic `Authorization`
of `init` is kept, so a confidential client can authenticate with Basic next
to the proof.

| Export | What it does |
|---|---|
| `DpopProofSigner.generate(alg?)` | A new key: `'ES256'` (default), `'EdDSA'` or `'RS256'` |
| `new DpopProofSigner({ privateKeyPem })` | Loads an EC P-256, Ed25519 or RSA PEM key. `privateKeyPem` reads it back |
| `signer.createProof({ method, url, accessToken?, nonce? })` | One proof JWT: `typ dpop+jwt`, `jwk`, `jti`, `htm`, `htu` (no query), `iat`, `ath` when a token is given, `nonce` when given or remembered |
| `signer.jwk`, `signer.thumbprint` | The public key and its RFC 7638 thumbprint (the `cnf.jkt` of bound tokens) |
| `signer.setNonce(url, nonce)`, `getNonce(url)`, `clearNonces()` | Nonce memory per origin |
| `buildDpopHeaders(signer, { method, url, accessToken, tokenType? })` | `{ Authorization: 'DPoP …', DPoP }`, or `{ Authorization: 'Bearer …' }` for an unbound token |
| `fetchWithDpop(fetch, url, init, signer, { accessToken? })` | `fetch` with the proof and the one-time nonce retry |
| `attestWorkload({ orgId, agentId, attestationToken, scope?, customDomain?, dpop? })` | Workload attestation (`POST …/agents/{agentId}/attest`) with an optional proof. `attestationToken` is the token or a function that returns one (asked again for a `use_dpop_nonce` retry). Returns `{ accessToken, tokenType, expiresIn, scope, identity }`. `scope` (a string or a list) asks for fewer scope values than the agent's capabilities; each one must be covered by a capability, or the server answers 400 `invalid_scope` |

## Verify LumoAuth access tokens on an MCP server

The token an MCP server receives is a LumoAuth `at+jwt` access token whose
`aud` is the server's resource URI. Verify it locally, without a call to
LumoAuth per request:

```ts
import { createAccessTokenVerifier } from '@lumoauth/agent';

const verifier = createAccessTokenVerifier({
  issuer: 'https://app.lumoauth.dev/orgs/acme-corp/api/v1',
  resource: 'https://mcp.example.com/mcp',   // must be in the token's aud
});
const claims = await verifier.verifyRequest({ method: req.method, url: publicUrl, headers: req.headers });
```

`verifyRequest` reads `Authorization` (scheme `Bearer` or `DPoP`) and the
`DPoP` header. `verifier.verify(token, dpop?)` takes the token directly, and
the plain function `verifyAccessToken(token, { issuer, resource, … })` does
the same with a process-wide key cache.

The verifier fetches the organization's keys from
`{issuer}/.well-known/openid-configuration` (`jwks_uri`) and caches them for
10 minutes, so a key that LumoAuth removed stops working after that time. When
the keys cannot be fetched, the old ones are used for at most 1 hour after the
last fetch, and then every token is refused with `jwks_fetch_failed`. An unknown
`kid` causes a new fetch at most every 30 seconds. Pass `jwks` to skip the
network. For an organization on its own domain, pass
`customDomain: 'auth.acme.com'` in place of `issuer`. The trusted issuer is
then `https://auth.acme.com`, and the discovery document is
`https://auth.acme.com/api/v1/.well-known/openid-configuration`. It checks:

- `typ` is `at+jwt` or `application/at+jwt`; `alg` is asymmetric (`none`
  and `HS*` are refused); `kid` resolves;
- the signature, `iss`, `aud` (string or array) contains `resource`, `exp`
  and `nbf` with `clockSkew` seconds of tolerance (default 60), `sub`;
- `token_use` is not `test`: a portal test token is never accepted;
- when the token carries `cnf.jkt`, the request used the `DPoP` scheme and
  its proof is signed by that key. The proof names the request (`htm`,
  `htu`) and the token (`ath`). Its `jti` has 16 to 512 characters and was
  not used before. Its `iat` is at most 60 seconds old and at most 60
  seconds ahead. `dpopMaxAgeSeconds` raises the accepted age up to 300, and a
  higher value is a `LumoAuthConfigError`. `requireDpop: true` refuses tokens
  without `cnf.jkt`;
- a `cnf` without `jkt` names a binding that the SDK cannot check, for example
  a client certificate, so the token is refused;
- an RSA key has 2048 to 8192 bits, for the token and for the proof.

`url` is the address that the client called. Behind a proxy your server sees
another one: build `url` from your configured public address, or set
`publicOrigin` of `createBearerAuthenticator()`.

The result is the typed claims: `sub` (`agent_agt_…` or a user id),
`scope` (`accessTokenScopes(claims)` splits it), `is_agent`,
`capabilities`, `act` (the actor chain), `cnf`, `subject_origin` for a user
of an outside identity provider (`{ iss, sub }` of that provider), and
`authorization_details`
when the person approved RFC 9396 authorization details at sign-in (a list
of objects with a `type`, as LumoAuth wrote them). A failed check throws
`AccessTokenError` with `statusCode` 401 and `code` `invalid_token`,
`invalid_dpop_proof` or `jwks_fetch_failed`. Answer a failure with
`WWW-Authenticate: DPoP error="<code>"` (or `Bearer …`).

The in-memory `jti` replay cache covers one process. Pass `replayCache`
(`{ add(key, ttlSeconds) }`) backed by a shared store when the MCP server
has several replicas. A proof is remembered for the accepted age plus 60
seconds, which is 120 seconds by default. A proof is refused when the cache
cannot record it. `verifyDpopProof(proof, { method, url, accessToken?,
nonce? })` is exported on its own for servers that bind tokens differently.

Then ask LumoAuth whether the caller may run the tool with
[`mcp.authorizeTool`](../../README.md#check-mcp-tool-calls), using
`claims.sub` as the subject.

## Verify a JIT token in your API

The API that an agent calls with a JIT token checks it with
`verifyJitToken()`. A JIT token is not an access token for your API: its
`typ` is `JWT`, its `aud` is the organization slug, and the approval is in
`permissions.authorization_details`. `verifyAccessToken()` refuses it.

```ts
import { verifyAccessToken, verifyJitToken, JitTokenError } from '@lumoauth/agent';

const issuer = 'https://app.lumoauth.dev/orgs/acme-corp/api/v1';
const caller = await verifyAccessToken(accessToken, { issuer, resource: 'https://files.example.com' });
const jit = await verifyJitToken(req.headers['x-lumoauth-jit-token'], { issuer, orgId: 'acme-corp', caller });

const allowed = jit.authorizationDetails.some(
  (d) => d.type === 'file_access' && d.actions?.includes('read') && d.identifier === 'report_q4.pdf',
);
```

It checks the signature against the organization's keys (read through the
discovery document and cached), `typ`, `alg`, `iss`, `aud` = `orgId`,
`jit: true`, the times, and that the token holds an approval. With `caller`
(the verified access token of the same request) it also checks that the JIT
token belongs to that caller: the same `sub` and the same agent. It returns
`authorizationDetails`, `subject`, `agentId`, `taskId`, `requestId`,
`expiresAt` and `claims`.

A refused token throws `JitTokenError` with the `code` `invalid_jit_token`,
`jit_token_not_for_caller` or `jwks_fetch_failed`. The rules are the same as
in `@lumoauth/mcp` and the Python SDK.

The token cannot show a revocation: the task was completed or suspended, or
the agent was suspended. For an action with consequences, also call token
introspection, for example `lumo.auth.introspect(token)` of
`@lumoauth/backend`; it answers `active: false` for a revoked JIT token.

A valid token also does not show whether the action was done already. Call
`jit.redeem()` right before the action, and act only when it returns:

```ts
await lumo.jit.redeem({ token: jitToken, call: { name: 'read_file', arguments: { file: 'report_q4.pdf' } } });
```

The request carries the JIT token and no credential of your client. LumoAuth
counts the use, and a second call for a grant with one use throws with the
`code` `grant_used`. The SDK never repeats the request.

## AAuth: cryptographic agent identity

AAuth gives an agent an identity that a resource server can verify without a
shared secret. The agent holds an Ed25519 or RSA key pair. It signs each
request with RFC 9421 HTTP message signatures and presents
proof-of-possession tokens. The protocol has four token requests (`auth`,
`code`, `exchange` and `refresh`), which support user consent and delegation
across several agents.

### Set up the key

```ts
import { generateKeypair } from '@lumoauth/agent';

const { privateKeyPem, jwks } = generateKeypair();   // Ed25519, kid "key-1"
// Store privateKeyPem in your secret manager. Register jwks with your organization.
```

### Agent side

```ts
import { AAuthClient } from '@lumoauth/agent';

const aauth = new AAuthClient({
  agentIdentifier: 'https://my-agent.example.com',   // an HTTPS URL that names the agent
  privateKeyPem: process.env.LUMOAUTH_AGENT_PRIVATE_KEY!,
  orgId: 'acme-corp',
});

const result = await aauth.requestAuthToken({ resourceToken, agentToken });

if ('authorizationRequired' in result) {
  // The user has to consent first. Send them to result.authorizationUri,
  // then call aauth.exchangeCode({ code, redirectUri, agentToken }).
} else {
  const res = await aauth.signedRequest('GET', 'https://api.example.com/v1/data', {
    authToken: result.authToken,
  });
}
```

`resourceToken` is the resource token that the target resource issued to the
agent. Its `scope` claim names the scope of the auth token: LumoAuth ignores a
`scope` that is passed to `requestAuthToken`. `agentToken` is the agent's own
`agent+jwt`, sent in the `Agent-Auth` header. The key that signs the request
must be the key in the agent token's `cnf` claim.

### `AAuthClient` options

| Option | Default | Description |
|---|---|---|
| `agentIdentifier` | required | The HTTPS URL that names the agent |
| `privateKeyPem` | required | A PEM Ed25519 (PKCS#8) or RSA private key |
| `baseUrl` | `LUMOAUTH_URL`, then `https://app.lumoauth.dev` | The LumoAuth host |
| `customDomain` | `LUMOAUTH_CUSTOM_DOMAIN` | The organization's own domain. It wins over `baseUrl`. See [AAuth on a custom domain](#aauth-on-a-custom-domain) |
| `orgId` | `LUMOAUTH_ORG_ID` | The organization slug. Not needed with `customDomain` |
| `issuer` | `{baseUrl}/orgs/{orgId}/api/v1`; the issuer metadata with `customDomain` | The AAuth issuer, when you state it yourself |
| `kid` | `key-1` | The key ID. It must match the registered JWKS entry |
| `fetch` | global `fetch` | A custom `fetch` |
| `timeout` | 30 000 ms | Request timeout |

### `AAuthClient` methods

| Method | What it does |
|---|---|
| `requestAuthToken({ resourceToken, agentToken, scope?, redirectUri? })` | Requests an auth token. Returns the token, or `{ authorizationRequired: true, requestToken, authorizationUri }` when the user must consent. Consent needs `redirectUri`. LumoAuth ignores `scope` here |
| `buildConsentUrl(requestToken)` | Builds the consent URL for a pending request token |
| `exchangeCode({ code, redirectUri, agentToken })` | Exchanges the consent code for an auth token |
| `exchangeToken({ authToken, resourceToken, agentToken })` | Exchanges an upstream auth token for a downstream one, which adds to the `act` chain |
| `refresh({ refreshToken, resourceToken, scope?, agentToken })` | Refreshes an auth token. It needs a resource token from the same resource. `scope` only narrows: a scope outside the grant is refused with `invalid_scope` |
| `revoke({ token, tokenType?, agentToken })` | Revokes an auth token by its `jti`, or a refresh token by value |
| `signRequest(method, url, options?)` | Returns RFC 9421 signature headers for a request |
| `signedRequest(method, url, { authToken, data?, headers? })` | Sends a signed request with the auth token, and returns the `fetch` `Response` |
| `verifyAuthToken(token, { resource, jwks?, clockSkew?, issuer? })` | Verifies a token. The issuer defaults to this organization's issuer |
| `resolveIssuer()` | Returns the AAuth issuer. With `customDomain` it reads the issuer from the domain's issuer metadata once and caches it |
| `discoverIssuer()`, `discoverAgents()`, `discoverResource(url)` | Read the AAuth metadata documents |
| `issuer`, `publicJwk`, `publicJwkThumbprint` | The issuer URL and the agent's public key. With `customDomain`, `issuer` throws until `resolveIssuer()` has run, unless you passed `issuer` |

### Resource-server side

```ts
import { verifyAuthToken } from '@lumoauth/agent';

const claims = await verifyAuthToken(bearer, {
  issuer: 'https://app.lumoauth.dev/orgs/acme-corp/api/v1',
  resource: 'https://api.example.com',   // must equal the token's aud
});
// Then check the request signature against claims.cnf.jwk.
```

`verifyAuthToken()` fetches the issuer's keys unless you pass `jwks`, and
caches them as `verifyAccessToken()` does. With
`customDomain` in place of `issuer`, it reads the issuer and the keys from the
domain: see [AAuth on a custom domain](#aauth-on-a-custom-domain). It
accepts only asymmetric algorithms, so `HS*` and `none` always fail. It allows
no clock skew on `exp` unless you set `clockSkew` in seconds. It throws
`AAuthError` when a check fails.

### AAuth on a custom domain

AAuth requests go to the custom domain like every other request, without the
`/orgs/{orgId}` segment:

```ts
import { AAuthClient } from '@lumoauth/agent';

const aauth = new AAuthClient({
  agentIdentifier: 'https://my-agent.example.com',
  privateKeyPem: process.env.LUMOAUTH_AGENT_PRIVATE_KEY!,
  customDomain: 'auth.acme.com',
});

const issuer = await aauth.resolveIssuer();
// https://app.lumoauth.dev/orgs/acme-corp/api/v1
```

The AAuth issuer is the exception to the rule that the issuer is the bare
domain. LumoAuth names the AAuth issuer with the platform address on every
host. An AAuth token carries that address as `iss`, and an agent addresses it
as the audience. So the SDK never derives the AAuth issuer from the custom
domain, and never from a default base URL:

- `resolveIssuer()` reads the `issuer` member of
  `https://auth.acme.com/api/v1/.well-known/aauth-issuer` once and caches it.
  Pass `issuer` to the constructor to state it yourself. No request is then
  made.
- `aauth.verifyAuthToken()` uses that issuer. It fetches the key set from the
  custom domain.
- The plain `verifyAuthToken(token, { customDomain, resource })` does the
  same. A token whose issuer is the bare domain is refused.

### Exports

| Group | Exports |
|---|---|
| Client | `AAuthClient` |
| Keys | `generateKeypair`, `publicJwkFromPrivateKey`, `jwkThumbprint` |
| Signing primitives (RFC 9421) | `signRequest`, `buildSignatureBase`, `signatureParams`, `signSignatureBase`, `verifySignatureBase`, `contentDigestSha256`, `generateNonce`, `AAUTH_COVERED_COMPONENTS` |
| Verification | `verifyAuthToken`, `decodeJwt` |
| Errors | `AAuthError` |
| DPoP (RFC 9449) | `DpopProofSigner`, `dpopAth`, `dpopHtu`, `buildDpopHeaders`, `fetchWithDpop`, `DPOP_SCHEME`, `DPOP_NONCE_HEADER`, `USE_DPOP_NONCE`, `attestWorkload` |
| Capability matching | `normalizeCapability`, `capabilityCovers`, `anyCapabilityCovers` |
| JIT token verification | `verifyJitToken`, `JitTokenError` |
| Access token verification | `verifyAccessToken`, `createAccessTokenVerifier`, `verifyDpopProof`, `parseAuthorizationHeader`, `accessTokenScopes`, `AccessTokenError`, `JwksCache`, `InMemoryDpopReplayCache` |

The signing code is tested byte for byte against the shared test vector in
[`sdk-contract`](https://github.com/LumoAuth/sdk-contract). Signatures made
here therefore verify in the Python, Go, PHP, Java and .NET SDKs, and the
other way round.

## Errors

This package re-exports the error classes of
[`@lumoauth/shared`](../shared/README.md#errors). The ones that agents meet
most often are:

| Class | When |
|---|---|
| `LumoAuthConfigError` | The agent has no credential and no stored enrollment, a stored enrollment cannot be used, or `orgId` is missing |
| `LumoAuthApiError` | Sign-in failed: the server rejected the client credentials. `statusCode` holds the HTTP status |
| `LumoAuthAuthenticationError` | A later call got 401, for example because the agent was suspended |
| `LumoAuthPermissionDeniedError` | The server rejected the call. `requiredScopes` names a missing scope, when there is one |
| `LumoAuthRateLimitError` | Too many requests. `retryAfter` holds the wait in seconds (from a `Retry-After` of seconds or an HTTP date). The SDK does not retry by itself |
| `LumoAuthBudgetExceededError` | The agent's budget is spent (429 `budget_exceeded`). It is a `LumoAuthRateLimitError`; `retryAfter` holds the seconds until the spent window ends. See [When the budget is spent](#when-the-budget-is-spent) |
| `LumoAuthLimitExceededError` | A limit of the agent is reached (429 `limit_exceeded`). It is a `LumoAuthRateLimitError`; `limit` holds the limit object of the answer |
| `LumoAuthTooManyPendingApprovalsError` | The agent has too many approvals open (429 `too_many_pending_approvals`). It is a `LumoAuthRateLimitError`; see `scope`, `maxPending` and `pending` |
| `LumoAuthApprovalDeniedError`, `LumoAuthApprovalTimeoutError` | A person declined, or nobody answered in time |
| `LumoAuthApprovalNotDeliveredError` | The approval prompt reached no device. `reason` is `email_fallback_sent` or `no_enrolled_device`, and `taskId` names the task |
| `AAuthError` | An AAuth request or a token check failed |
| `AccessTokenError` | `verifyAccessToken` refused a token or its DPoP proof. `code` is `invalid_token`, `invalid_dpop_proof` or `jwks_fetch_failed` |
| `JitTokenError` | `verifyJitToken` refused a JIT token. `code` is `invalid_jit_token`, `jit_token_not_for_caller` or `jwks_fetch_failed` |

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `LumoAuthConfigError` on the first call: "This agent has no credential" | No credential is configured and no enrollment is stored for this organization and profile | Call `LumoAgent.enroll()` once, or set `LUMOAUTH_AGENT_CLIENT_ID` and `LUMOAUTH_AGENT_CLIENT_SECRET` |
| `LumoAuthConfigError` that says `chmod 600` | The stored key file can be read by the group or by other users | Run `chmod 600` on the file that the message names |
| `LumoAuthConfigError`: "More than one enrollment is stored" | The machine holds enrollments for several organizations and none is chosen | Set `LUMOAUTH_ORG_ID`, or pass `orgId` |
| `LumoAuthConfigError` that mentions `orgId` | `LUMOAUTH_ORG_ID` is not set | Set it, or pass `orgId` |
| 403 `test_token_not_accepted` from approvals, or 401 on a JIT route | The call used a portal test token | Use the agent's real credentials |
| 403 on `jit.listPendingRequests()` | It is the reviewer's view and needs a user token with `jit:approve` | Call it from the reviewer's app |
| `invalid_grant` from `delegation.exchange()` | The declared token type does not match, the user is no longer active, or the subject is a JIT token | Fix `subjectTokenType`, and use an active user token |
| 401 from an API with a delegated token | The token's `aud` is the agent ID | Pass `resource` to `exchange()` |
| `approvals.require()` throws `LumoAuthApprovalNotDeliveredError` | The user has no enrolled push device. With `reason` `email_fallback_sent`, the server emailed them a notice | Ask the user to enrol the LumoAuth app, then ask again |
| `mcp.getToken()` throws `LumoAuthValidationError` | The server ID is not an https URL, for example `urn:mcp:…` | Pass the MCP server's URL |
| 401 `invalid_dpop_proof` from an MCP server | The MCP server requires DPoP and the token is not bound, or the request has no proof | Pass `dpop: DpopProofSigner.generate()` to `LumoAgent`, and send each request with `buildDpopHeaders()` |
| `invalid_dpop_proof` on the token endpoint | The proof's `htu` or `iat` is off | Check the clock, and build the proof from the exact request URL |

## Related packages

| Package | How it relates |
|---|---|
| [`create-lumo-agent`](../create-lumo-agent/README.md) | Creates a complete agent app with one command |
| [`@lumoauth/backend`](../backend/README.md) | The same namespaces for a server that holds a user's token instead of agent credentials |
| [`@lumoauth/shared`](../shared/README.md) | The core that this package re-exports |
| [Workspace README](../../README.md) | How all of the packages fit together, with guides and the full API reference |

## Learn more

- [Enable security for AI agents](https://docs.lumoauth.dev/quickstarts/ai-agent-security/)
- [AAuth quickstart](https://docs.lumoauth.dev/agents/aauth-quickstart/)
- [SDK overview](https://docs.lumoauth.dev/developer/sdks/)

## License

[MIT](./LICENSE)
