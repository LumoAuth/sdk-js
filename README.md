# LumoAuth JavaScript SDK

[![@lumoauth/client on npm](https://img.shields.io/npm/v/@lumoauth/client.svg?label=%40lumoauth%2Fclient)](https://www.npmjs.com/package/@lumoauth/client)
[![@lumoauth/react on npm](https://img.shields.io/npm/v/@lumoauth/react.svg?label=%40lumoauth%2Freact)](https://www.npmjs.com/package/@lumoauth/react)
[![@lumoauth/nextjs on npm](https://img.shields.io/npm/v/@lumoauth/nextjs.svg?label=%40lumoauth%2Fnextjs)](https://www.npmjs.com/package/@lumoauth/nextjs)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](#requirements)

These are the official JavaScript and TypeScript packages for
[LumoAuth](https://lumoauth.dev). Use them to sign users in, to check what a
user or an AI agent may do, and to give agents their own identity. The
packages cover OAuth 2.0 with PKCE, sessions, three kinds of authorization
checks (RBAC, Zanzibar-style relationships and ABAC), human approvals,
just-in-time permissions and the AAuth agent protocol.

This repository is one npm workspace with eight packages. Every package is
typed, ships ESM and CommonJS builds, and runs on Node 20 or newer.

## Contents

- [Which package do I need?](#which-package-do-i-need)
- [The packages](#the-packages)
- [How the packages fit together](#how-the-packages-fit-together)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Core concepts](#core-concepts)
  - [Use a custom domain](#use-a-custom-domain)
- [Configuration](#configuration)
- [Guides](#guides)
  - [Workload Authorization Grant: tokens at another authorization server](#workload-authorization-grant-tokens-at-another-authorization-server)
  - [Verify requests from personal agents](#verify-requests-from-personal-agents)
- [Errors](#errors)
- [API reference](#api-reference)
- [Troubleshooting](#troubleshooting)
- [Versioning and compatibility](#versioning-and-compatibility)
- [Beyond these packages](#beyond-these-packages)
- [Development](#development)
- [Repository layout](#repository-layout)
- [Releasing](#releasing)
- [License](#license)

## Which package do I need?

Pick the row that matches what you are building. Each package is the **only**
LumoAuth package that kind of app needs, because it re-exports the layers
beneath it.

| You are building… | Install | Start here |
|---|---|---|
| A **Next.js** app (App Router) | `@lumoauth/nextjs` | [packages/nextjs](./packages/nextjs/README.md) |
| A **React** single-page app (Vite, Remix, React Router, …) | `@lumoauth/react` | [packages/react](./packages/react/README.md) |
| A browser app in **another framework** (Vue, Svelte, Angular, plain JavaScript) | `@lumoauth/client` | [packages/client](./packages/client/README.md) |
| An **Express** server | `@lumoauth/express` | [packages/express](./packages/express/README.md) |
| Any other **Node service** (Fastify, Hono, workers, cron jobs, scripts) | `@lumoauth/backend` | [packages/backend](./packages/backend/README.md) |
| An **AI agent** or an MCP server (LangChain.js, Vercel AI SDK, your own loop) | `@lumoauth/agent` | [packages/agent](./packages/agent/README.md) |
| A **new agent app** from a template | `npx create-lumo-agent` | [packages/create-lumo-agent](./packages/create-lumo-agent/README.md) |
| Your **own framework binding** on top of the raw modules | `@lumoauth/shared` | [packages/shared](./packages/shared/README.md) |

Still unsure? Code that runs in a browser uses `@lumoauth/client`, or a
framework package that is built on it. Code that runs on a server uses
`@lumoauth/backend` or `@lumoauth/express`. An agent that acts as itself uses
`@lumoauth/agent`.

## The packages

| Package | Version | Runs in | What it gives you |
|---|---|---|---|
| [`@lumoauth/shared`](./packages/shared/README.md) | [![npm](https://img.shields.io/npm/v/@lumoauth/shared.svg?label=)](https://www.npmjs.com/package/@lumoauth/shared) | Browser, Node, edge | **Internal core.** The namespace modules, Zod schemas, error classes, the `ROUTES` registry, PKCE helpers and the HTTP client. |
| [`@lumoauth/client`](./packages/client/README.md) | [![npm](https://img.shields.io/npm/v/@lumoauth/client.svg?label=)](https://www.npmjs.com/package/@lumoauth/client) | Browser (any framework) | The `LumoAuth` browser client for permission, Zanzibar and ABAC checks, OAuth 2.0 with PKCE, and a session runtime with pluggable token storage. |
| [`@lumoauth/backend`](./packages/backend/README.md) | [![npm](https://img.shields.io/npm/v/@lumoauth/backend.svg?label=)](https://www.npmjs.com/package/@lumoauth/backend) | Node (server only) | `LumoAuthBackend`, a server client with every namespace, including `poppy` for requests from personal agents, and the `api` escape hatch to the generated REST client. |
| [`@lumoauth/express`](./packages/express/README.md) | [![npm](https://img.shields.io/npm/v/@lumoauth/express.svg?label=)](https://www.npmjs.com/package/@lumoauth/express) | Node + Express | Login, callback and logout routes, `req.user` from the session, `requireAuth()` guards, and `poppySession()` for routes that personal agents call. Re-exports `@lumoauth/backend`. |
| [`@lumoauth/agent`](./packages/agent/README.md) | [![npm](https://img.shields.io/npm/v/@lumoauth/agent.svg?label=)](https://www.npmjs.com/package/@lumoauth/agent) | Node 20+ | `LumoAgent` for client-credentials sign-in, preflight checks, approvals, JIT and MCP tokens. `AAuthClient` for cryptographic agent identity with RFC 9421 signing. |
| [`@lumoauth/react`](./packages/react/README.md) | [![npm](https://img.shields.io/npm/v/@lumoauth/react.svg?label=)](https://www.npmjs.com/package/@lumoauth/react) | React 18+ | `<LumoAuthProvider>`, `<SignIn>`, `<UserButton>`, `<Protect>`, `useAuth()` and related hooks. Re-exports `@lumoauth/client`. |
| [`@lumoauth/nextjs`](./packages/nextjs/README.md) | [![npm](https://img.shields.io/npm/v/@lumoauth/nextjs.svg?label=)](https://www.npmjs.com/package/@lumoauth/nextjs) | Next.js 14+ App Router | Server-side `auth()`, middleware that protects routes, a backend-for-frontend that keeps tokens in an httpOnly cookie, and `withPoppySession()` for route handlers that personal agents call. Re-exports `@lumoauth/react`. |
| [`create-lumo-agent`](./packages/create-lumo-agent/README.md) | [![npm](https://img.shields.io/npm/v/create-lumo-agent.svg?label=)](https://www.npmjs.com/package/create-lumo-agent) | CLI (`npx`) | Creates a working Next.js agent app with sign-in, an API route that the agent authenticates to, and a push-approval demo. |

The seven `@lumoauth/*` packages share one version number and release
together. `create-lumo-agent` has its own version line.

## How the packages fit together

```
                         ┌─────────────────────────┐
                         │     @lumoauth/shared    │  isomorphic core: modules,
                         │        (internal)       │  schemas, errors, ROUTES,
                         └────────────┬────────────┘  PKCE, HttpClient
             ┌────────────────────────┼────────────────────────┐
             ▼                        ▼                        ▼
  ┌─────────────────────┐  ┌─────────────────────┐  ┌─────────────────────┐
  │   @lumoauth/client  │  │  @lumoauth/backend  │  │   @lumoauth/agent   │
  │   browser-safe      │  │  server credential  │  │   AI agents, Node   │
  └──────────┬──────────┘  └──────────┬──────────┘  └─────────────────────┘
             ▼                        ▼
  ┌─────────────────────┐  ┌─────────────────────┐
  │   @lumoauth/react   │  │  @lumoauth/express  │
  └──────────┬──────────┘  └─────────────────────┘
             ▼
  ┌─────────────────────┐       create-lumo-agent creates an app that
  │   @lumoauth/nextjs  │       uses @lumoauth/agent + @lumoauth/nextjs
  └─────────────────────┘
```

Two rules keep the layers safe:

- **The code checks the boundary between browser and server.**
  `@lumoauth/client` throws when it receives an organization API key
  (`lmk_…`), so a server secret cannot end up in a browser bundle.
  `@lumoauth/backend` throws when it is constructed in a browser.
- **One install per app.** Each framework package re-exports everything below
  it. For example, `import { LumoAuthApiError } from '@lumoauth/react'` works,
  and you never install `@lumoauth/shared` or `@lumoauth/client` yourself.

## Requirements

| Package | Needs |
|---|---|
| All packages | Node 20 or newer for server code and tests; a browser with `fetch` and Web Crypto for browser code |
| `@lumoauth/agent` | Node 20 or newer. It uses `node:crypto`, so it never runs in a browser |
| `@lumoauth/react` | React 18 or newer |
| `@lumoauth/nextjs` | Next.js 14 or newer with the App Router |
| `@lumoauth/express` | Express with `express-session` |

You also need a LumoAuth organization. The hosted service runs at
`https://app.lumoauth.dev`, and the EU region runs at
`https://eu.app.lumoauth.dev`.

## Install

Install the one package that matches your app:

```bash
npm install @lumoauth/nextjs     # Next.js
npm install @lumoauth/react      # React single-page app
npm install @lumoauth/client     # any other browser app
npm install @lumoauth/express express-session   # Express
npm install @lumoauth/backend    # any other Node server
npm install @lumoauth/agent      # AI agent
```

`pnpm add` and `yarn add` work the same way.

## Quick start

### Check a permission on a server

A permission check answers for the subject of the credential that you send.
To check a signed-in user, pass that user's access token. A server that holds
an organization API key can instead name the user; see
[Check permissions](#check-permissions-rbac).

```ts
import { LumoAuthBackend } from '@lumoauth/backend';

export async function canEdit(userAccessToken: string): Promise<boolean> {
  const lumo = new LumoAuthBackend({
    baseUrl: 'https://app.lumoauth.dev',
    secretKey: userAccessToken,
    orgId: 'acme-corp',
  });
  return lumo.permissions.check('document.edit');
}
```

`check()` returns `true` or `false`. Every check is a request to LumoAuth,
so a permission that you revoke stops working at once. The
[`cache` option](#check-permissions) keeps an answer for up to 60 seconds.

### Run an agent

An agent signs in as itself and asks before it acts. `LumoAgent.enroll()` gives the machine
its identity: the first run prints a link, a code and a key fingerprint, and a person approves
them in the portal. No secret goes into an environment file.

```ts
import { LumoAgent } from '@lumoauth/agent';

// Reads LUMOAUTH_ORG_ID. Later runs load the stored enrollment and make no request.
const agent = await LumoAgent.enroll({ capabilities: ['document:read'] });

if (await agent.isAllowed('document:read', { id: 'doc_99' })) {
  // Read the document.
}
```

### Sign users in

<details open>
<summary><strong>React</strong> (any bundler)</summary>

```tsx
import { LumoAuthProvider, SignedIn, SignedOut, SignIn, UserButton } from '@lumoauth/react';

export function App() {
  return (
    <LumoAuthProvider domain="https://app.lumoauth.dev" orgId="acme-corp" clientId="your-client-id">
      <SignedOut><SignIn /></SignedOut>
      <SignedIn><UserButton showName /></SignedIn>
    </LumoAuthProvider>
  );
}
```

Mount `<AuthCallback />` at `/auth/callback` to finish sign-in. The full guide
is in [packages/react](./packages/react/README.md).

</details>

<details>
<summary><strong>Next.js</strong> (App Router)</summary>

```ts
// app/api/auth/[...lumoauth]/route.ts
import { createRouteHandler } from '@lumoauth/nextjs/server';
export const { GET, POST } = createRouteHandler();
```

```tsx
// app/page.tsx: a server component
import { auth } from '@lumoauth/nextjs/server';

export default async function Page() {
  const { isSignedIn, userId } = await auth();
  return isSignedIn ? <p>Hello {userId}</p> : <a href="/api/auth/login">Sign in</a>;
}
```

The full guide, with middleware and environment variables, is in
[packages/nextjs](./packages/nextjs/README.md).

</details>

<details>
<summary><strong>Express</strong></summary>

```ts
import express from 'express';
import session from 'express-session';
import { lumoAuthMiddleware, requireAuth } from '@lumoauth/express';

const app = express();
app.use(session({ secret: process.env.SESSION_SECRET!, resave: false, saveUninitialized: false }));
app.use(lumoAuthMiddleware({
  baseUrl: process.env.LUMOAUTH_URL!,
  organization: 'acme-corp',
  clientId: process.env.LUMOAUTH_CLIENT_ID!,
}));

app.get('/dashboard', requireAuth(), (req, res) => res.json({ hello: req.user!.email }));
```

The full guide is in [packages/express](./packages/express/README.md).

</details>

## Core concepts

### Organization and base URL

Every LumoAuth customer has an **organization**. Its slug (for example
`acme-corp`) appears in most API paths as `/orgs/{orgId}/api/v1/…`, so the
SDK needs it as `orgId`. The **base URL** is the LumoAuth host:
`https://app.lumoauth.dev`, or `https://eu.app.lumoauth.dev` for the EU
region. The permission and Zanzibar checks are under `/api/v1/authz/…` and
need no `orgId`, because the server reads the organization from the
credential.

### Use a custom domain

An organization can serve LumoAuth on its own domain, for example
`https://auth.acme.com`. Pass that domain as `customDomain`. Every client and
helper that takes a base URL has the option.

```ts
import { LumoAuthBackend } from '@lumoauth/backend';

const lumo = new LumoAuthBackend({
  customDomain: 'auth.acme.com',
  secretKey: process.env.LUMOAUTH_API_KEY!,
});

const allowed = await lumo.abac.isAllowed('document', 'read');
// POST https://auth.acme.com/api/v1/abac/check
```

With a custom domain:

- **No path has the `/orgs/{orgId}` segment.**
  `/orgs/acme-corp/api/v1/oauth/token` is `/api/v1/oauth/token` on the
  domain. A path without the segment, such as `/api/v1/authz/check`, stays
  the same.
- **The organization ID is not needed.** When you pass `orgId` too, the SDK
  never puts it in a path.
- **The custom domain wins over the base URL.** The SDK sends no request to
  `baseUrl`.
- **The issuer is the bare domain**, `https://auth.acme.com`. An access token
  that the SDK verifies locally must name that issuer, and a client assertion
  uses it as the audience. The sign-in address, the sign-out address and the
  hosted pages are on the domain too.
- **AAuth is the one exception.** LumoAuth names the AAuth issuer with the
  platform address on every host. The SDK sends AAuth requests to the custom
  domain and reads the AAuth issuer from the domain's issuer metadata. See
  the [agent package README](./packages/agent/README.md#aauth-on-a-custom-domain).

The value is a host name or an `https://` origin. `http://` is accepted only
for `localhost`, `127.0.0.1` and `[::1]`. A value with a path, a query, a
fragment or credentials throws `LumoAuthConfigError` when the client is
created. An empty value means that no custom domain is set.

| Package | Where the option goes | Environment variable |
|---|---|---|
| `@lumoauth/backend` | `new LumoAuthBackend({ customDomain })` | none |
| `@lumoauth/client` | `new LumoAuth({ customDomain })` | none |
| `@lumoauth/react` | `<LumoAuthProvider customDomain="…">` | none |
| `@lumoauth/nextjs` | `customDomain` in the config of every server function | `NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN` |
| `@lumoauth/express` | `lumoAuthMiddleware({ customDomain })`, `poppySession({ customDomain })` | none |
| `@lumoauth/agent` | `LumoAgent`, `AAuthClient`, `attestWorkload()` and the token verifiers | `LUMOAUTH_CUSTOM_DOMAIN` |

`@lumoauth/nextjs` names its variables `NEXT_PUBLIC_LUMOAUTH_…`, so its
variable is `NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN`.

Two calls take a path that you write yourself: `delegation.request()` and the
generated client behind `lumo.api`. On a custom domain, give the path without
the `/orgs/{orgId}` segment. When the client has an `orgId`, the SDK removes
the segment of that organization from a path. It leaves the segment of another
organization as it is. `lumo.api` needs `orgId` on a custom domain, because
the generated client writes the segment into every path.

A path that you write must start with `/`. `delegation.request()` also takes a
full `https://` URL of the API that the delegated token is for, when you list
its origin in `allowedOrigins`. Every other
text throws `LumoAuthValidationError` before a token is read, so that a
credential never goes to a host that you did not name. An `http://` URL is
accepted for a loopback address only.

An ID that goes into a path, such as an approval token or a user ID, must not
be `.` or `..`. Such a value throws `LumoAuthValidationError` before any request.

Outside a browser page, no request follows a redirect to another origin. The
SDK follows a redirect of the same origin, at most 5 times. A redirect to
another origin throws `LumoAuthNetworkError`, and the other host receives no
request. Set `baseUrl` to the address that answers, with `https`.

### Credentials

A credential is visible ASCII text. A value with a line break, white space or
another character throws `LumoAuthConfigError`, and the message never holds the
value. Trim a secret that you read from a file. An option that you pass and
that is empty throws too: the SDK never uses the environment variable in its
place.

LumoAuth accepts three kinds of credential on the namespace calls. What you
can call depends on the kind. The `poppy` namespace uses a fourth one.

| Credential | How it is sent | What it may call |
|---|---|---|
| **User access token**, from sign-in | `Authorization: Bearer …` | Calls about that user: permission checks, Zanzibar checks, ABAC, `agents.me`, `agents.ask`, userinfo. Some calls also need a scope (see the next table) |
| **Agent credential**: a client-credentials token, or an agent API key (`agk_…`) | `Authorization: Bearer …` | Agent calls: `agents.ask`, `agents.me`, `agents.authorizeMcpTool`, approvals, JIT tasks and requests, delegation, MCP tokens. The agent's capabilities determine what it may do |
| **Organization API key** (`lmk_…`) | `X-API-Key: …` | The admin API, dynamic client registration and the authorization check family (`/api/v1/authz/check…`, Zanzibar check and expand). The server rejects it on the ABAC, agent and JIT routes |
| **Client id and client secret** of a confidential application | `Authorization: Basic …` | The `poppy` namespace only: `verifyRequest`, `getSessionStatus` and `endSession`. The application's allowed scopes must include `poppy:verify`. No token and no API key is sent on these calls |

Keep `lmk_…` keys, client secrets and agent secrets on the server. Never put them in a
browser bundle, and never expose them through `NEXT_PUBLIC_*` or `VITE_*`
variables.

### Scopes

A user access token carries **scopes**. Most calls about the user need no
extra scope, but some do:

| Call | Scope that a user access token needs |
|---|---|
| `permissions.list()`, `permissions.listSlugs()` | `authz:read` |
| ABAC checks and attribute reads | `abac:read` |
| ABAC attribute writes | `abac:write` |
| `jit.listPendingRequests()` (the human reviewer's view) | `jit:approve` |
| `agents.register()` | `admin:agents:write`. Organization API keys cannot register agents |
| Permission checks, Zanzibar `check`, `agents.ask`, `agents.me`, userinfo | none |

The blanket `admin` scope covers all of them. Asking about a different
subject than the caller (for example `zanzibar.expand()`, which lists other
subjects) needs the `authz:check` scope.
Agent credentials use the agent's capabilities instead of scopes.

Request the scopes that you need when the user signs in. For example, an app
that lists the user's permissions asks for `openid profile email authz:read`.
When a scope is missing, the server answers 403, and the SDK throws a
`LumoAuthPermissionDeniedError` whose `requiredScopes` names the scope. A user
token without `authz:read` gets an empty `capabilities` list from
`agents.me()`.

### Namespaces

Clients group their methods into the same **namespaces** in every LumoAuth
SDK: `auth`, `permissions`, `zanzibar`, `abac`, `agents`, `approvals`, `jit`,
`mcp`, `delegation` and `poppy`. The `poppy` namespace exists on the server
client only. A JavaScript call such as
`lumo.permissions.check('document.edit')` is
`client.permissions.check("document.edit")` in Python and
`client.Permissions.Check(ctx, …)` in Go.

## Configuration

### `LumoAuthBackend` (server)

| Option | Type | Required | Description |
|---|---|---|---|
| `baseUrl` | `string` | yes, unless `customDomain` is set | The LumoAuth host, for example `https://app.lumoauth.dev`. Default: `LUMOAUTH_URL` |
| `customDomain` | `string` | no | The organization's own domain, for example `auth.acme.com`. Every request then goes to it, without the `/orgs/{orgId}` segment. Default: `LUMOAUTH_CUSTOM_DOMAIN`. See [Use a custom domain](#use-a-custom-domain) |
| `secretKey` | `string \| () => string \| Promise<string>` | yes | The credential for every namespace call except `poppy`. An organization API key (`lmk_…`) is sent in `X-API-Key`. Any other value, such as an access token or an agent key, is sent as `Authorization: Bearer`. Default: `LUMOAUTH_API_KEY` |
| `orgId` | `string` | for org-scoped calls, unless `customDomain` is set | The organization slug. `abac`, `agents`, `approvals`, `jit`, `mcp`, `delegation` and `poppy` need it. Default: `LUMOAUTH_ORG_ID` |
| `clientId` | `string` | for `auth`, `delegation` and `poppy` | The OAuth client ID. Default: `LUMOAUTH_CLIENT_ID` |
| `clientSecret` | `string` | for `delegation` and `poppy` | The OAuth client secret. `delegation` uses it for the consent-code exchange and for revocation. `poppy` authenticates with the client ID and this secret, and the application needs the `poppy:verify` scope. Default: `LUMOAUTH_CLIENT_SECRET`, only when the client ID also comes from the environment |
| `redirectUri` | `string` | for `delegation` | The callback URL of the delegation consent flow |
| `timeout` | `number` | no | Request timeout in milliseconds. Default 30 000 |
| `fetch` | `typeof fetch` | no | A custom `fetch` |
| `headers` | `Record<string, string>` | no | Extra headers on every request |
| `cache` | `false \| { ttl: number; maxSize?: number }` | no | Keeps the answers of `permissions.check()` in memory. `ttl` is the lifetime in milliseconds, at most 60 000. `maxSize` is at most 1 000 entries, which is also the default. Default: no cache. See [Check permissions](#check-permissions) |

Every default is read when the option is not set, so `new LumoAuthBackend()` works with the
variables alone. An option always wins over the environment. A client ID that you pass as an
option never gets its secret from the environment: pass `clientSecret` with it.

### `LumoAgent` (agents)

Every option falls back to an environment variable.

| Option | Environment variable | Default | Description |
|---|---|---|---|
| `baseUrl` | `LUMOAUTH_URL` | `https://app.lumoauth.dev` | The LumoAuth host |
| `customDomain` | `LUMOAUTH_CUSTOM_DOMAIN` | none | The organization's own domain. It wins over `baseUrl` |
| `orgId` | `LUMOAUTH_ORG_ID` | none | The organization slug. Not needed with `customDomain` |
| `clientId` | `LUMOAUTH_AGENT_CLIENT_ID` | the enrolled agent | The agent's OAuth client ID |
| `clientSecret` | `LUMOAUTH_AGENT_CLIENT_SECRET` | none | The agent's OAuth client secret |
| `privateKey`, `keyId` | `LUMOAUTH_AGENT_PRIVATE_KEY`, `LUMOAUTH_AGENT_KEY_ID` | none | The PEM private key of a private key JWT agent, and the `kid` of its registered public key |
| `apiKey` | `LUMOAUTH_AGENT_API_KEY` | none | An agent API key (`agk_…`), sent as the bearer credential to LumoAuth only. It cannot be combined with `dpop` |
| `profile`, `home` | `LUMOAUTH_AGENT_PROFILE`, `LUMOAUTH_HOME` | `default`, `~/.lumoauth` | The name and the directory of the stored enrollment |
| `scopes` | none | the agent's defaults | Scopes to request |
| `redirectUri` | none | none | The callback URL of the delegation consent flow |
| `timeout` | none | 30 000 ms | Request timeout |
| `fetch` | none | global `fetch` | A custom `fetch` |
| `dpop` | none | a new key for an enrolled agent, otherwise none | A `DpopProofSigner` (RFC 9449). Every token the agent obtains is then bound to its key and presented with the `DPoP` scheme |
| `traceparentProvider` | none | none | A function that returns the `traceparent` of the current trace |
| `reportUsage` | `LUMOAUTH_REPORT_USAGE` | off | Report the usage that `trackUsage()` collects |

An agent authenticates with one method: a client secret, a private key, an API key, or the
enrollment that `LumoAgent.enroll()` stored on the machine. A credential that you configure
wins over a stored enrollment. When the SDK finds none, the first call that needs a token
throws `LumoAuthConfigError`; the message lists what the SDK looked for.

### Environment variables

Each package reads these variables when the matching option is not set. An option always wins.
Every name starts with `LUMOAUTH_`; Next.js needs its `NEXT_PUBLIC_` prefix in front of a
value that reaches the browser.

| Variable | Read by | Meaning |
|---|---|---|
| `LUMOAUTH_URL` | `agent`, `backend`, `express` and `nextjs` (`requireAccessToken`, `withAccessToken`) | The LumoAuth host. Default `https://app.lumoauth.dev` |
| `LUMOAUTH_ORG_ID` | `agent`, `backend`, `express`, `nextjs` (as above) | The organization slug |
| `LUMOAUTH_CUSTOM_DOMAIN` | `agent`, `backend`, `express`, `nextjs` (as above) | The organization's custom domain, for example `auth.acme.com`. It wins over `LUMOAUTH_URL`, and `LUMOAUTH_ORG_ID` is then not needed |
| `LUMOAUTH_API_KEY` | `backend` | The organization API key (`lmk_…`) of your back end. Never make it public |
| `LUMOAUTH_CLIENT_ID`, `LUMOAUTH_CLIENT_SECRET` | `backend`; `nextjs` reads the secret | The client ID and the secret of a confidential application |
| `LUMOAUTH_AUDIENCE` | `express`, `nextjs` | The Resource URI of your API, for `requireAccessToken()` and `withAccessToken()` |
| `LUMOAUTH_AGENT_CLIENT_ID`, `LUMOAUTH_AGENT_CLIENT_SECRET` | `agent` | The agent's OAuth client credentials. An enrolled agent needs neither |
| `LUMOAUTH_AGENT_PRIVATE_KEY`, `LUMOAUTH_AGENT_KEY_ID` | `agent` | The PEM private key of a private key JWT agent, and its `kid` |
| `LUMOAUTH_AGENT_API_KEY` | `agent` | An agent API key (`agk_…`) |
| `LUMOAUTH_AGENT_ID` | `agent` (`attestWorkload`) | The agent's registry ID (`agt_…`) |
| `LUMOAUTH_AGENT_PROFILE`, `LUMOAUTH_HOME` | `agent` | The name of the stored enrollment (default `default`) and the directory of LumoAuth's files (default `~/.lumoauth`) |
| `LUMOAUTH_REPORT_USAGE` | `agent` | `1` or `true` switches usage tracking on |
| `NEXT_PUBLIC_LUMOAUTH_URL`, `NEXT_PUBLIC_LUMOAUTH_ORG_ID`, `NEXT_PUBLIC_LUMOAUTH_CLIENT_ID`, `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI` | `nextjs` | Public OAuth settings. They are safe in the browser bundle. The URL defaults to `https://app.lumoauth.dev`. The redirect URI is optional: by default each request uses `<origin>/api/auth/callback` |
| `NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN` | `nextjs` | The organization's custom domain. It wins over `NEXT_PUBLIC_LUMOAUTH_URL`, and `NEXT_PUBLIC_LUMOAUTH_ORG_ID` is then not needed |
| `LUMOAUTH_SECRET` | `nextjs` | The secret that seals the session cookie. Server only |
| `LUMOAUTH_CLIENT_PRIVATE_KEY`, `LUMOAUTH_CLIENT_KEY_ID`, `LUMOAUTH_DPOP_PRIVATE_KEY` | `nextjs` | The private key of an application that authenticates with a key, the `kid` of that key, and the key of the DPoP proofs. Server only |

A secret never has a `NEXT_PUBLIC_` name. `@lumoauth/express` takes the settings of the session
middleware in code; only `requireAccessToken()` reads the environment.

The browser packages take their options in code; see
[packages/client](./packages/client/README.md) and
[packages/react](./packages/react/README.md).

## Guides

The server examples use a `LumoAuthBackend` called `lumo`, and the agent
examples use a `LumoAgent` called `agent`. The same namespace methods exist on
the browser `LumoAuth` client, except where a guide says otherwise.

### Check permissions (RBAC)

Use permission checks when your app grants access by role. A permission is a
slug such as `document.edit`.

```ts
const canEdit = await lumo.permissions.check('document.edit');

const { results } = await lumo.permissions.checkBulk(['document.edit', 'document.delete']);
// results → { 'document.edit': true, 'document.delete': false }

const canAccess = await lumo.permissions.checkAny(['document.owner', 'document.editor']); // OR
const canPublish = await lumo.permissions.checkAll(['document.edit', 'document.publish']); // AND

const detail = await lumo.permissions.checkDetailed('document.edit'); // full server response
```

To check a different user or an agent, pass a subject as the third argument.
The id of a user is the LumoAuth user id, a UUID, which is the `sub` claim of
that user's token. The id of an agent is its `agt_…` id.

```ts
const userMay = await lumo.permissions.check('document.edit', undefined, {
  userId: '0192f0c4-6c1b-7d4e-9a51-2f1e8f6c3b20',
});
const agentMay = await lumo.permissions.checkAll(['tickets.read'], undefined, { agentId: 'agt_c8ed16883d441af8' });
```

The caller needs the `authz:check` scope for this. An organization API key can
hold that scope. Without it, the server answers 403 with code
`INSUFFICIENT_PERMISSIONS`. An id that is not in the organization gets 404
`SUBJECT_NOT_FOUND`. Without a subject, every check answers for the caller.

To list every permission that the user holds, the user's token needs the
`authz:read` scope:

```ts
const { permissions } = await lumo.permissions.list();   // [{ slug, … }, …]
const slugs = await lumo.permissions.listSlugs();        // Set<string>
```

By default the SDK keeps no answer, and every check is a request to LumoAuth.
The `cache` option keeps the answers of `check()` in the memory of one
process, for a lifetime that you state:

```ts
const lumo = new LumoAuthBackend({ cache: { ttl: 30_000 } });   // 30 seconds; at most 60_000
```

With a cache, a permission that you revoked can keep passing for up to the
stated lifetime, at most 60 seconds, in each process. Leave the option out
where a revocation must count at once. An entry is used only for the same
question from the same credential: the same organization, subject,
permission and context. Errors are never kept. `checkBulk()` always asks
LumoAuth, and its answers fill the cache. After you change a user's roles,
call `lumo.permissions.clearCache()`.

`cache: true`, an object without `ttl` and a lifetime above 60 000 throw
`LumoAuthConfigError` when the client is created.

### Check relationships (Zanzibar)

Use relationship checks when access depends on a link between a user and a
resource, for example "Alice owns this folder". Objects and subjects use the
form `namespace:id`. A subject can also be a group of users, written as
`namespace:id#relation`.

```ts
const canView = await lumo.zanzibar.check({
  object: 'document:q4-report',
  relation: 'viewer',
  subject: 'user:carol',
});

await lumo.zanzibar.check({ object: 'document:api-docs', relation: 'viewer', subject: 'team:engineering#member' });

await lumo.zanzibar.isOwner('folder:projects', 'user:alice');   // also isViewer, isEditor, isMember, isAdmin
```

`expand()` returns the tree of every subject that holds a relation. It
reveals other subjects, so the caller needs the `authz:check` scope:

```ts
const tree = await lumo.zanzibar.expand({ object: 'document:q4-report', relation: 'viewer' });
```

### Check attributes (ABAC)

Use ABAC when a decision depends on attributes, such as a user's department
or a document's classification. ABAC calls are org-scoped, so `orgId` must be
set. A user access token needs `abac:read` for checks and reads and
`abac:write` for writes.

```ts
const decision = await lumo.abac.check({
  resourceType: 'document',
  resourceId: 'doc-123',
  action: 'read',
  context: { pep: { ip: endUserIp } },   // environment attributes for the policies
});
// decision.allowed, decision.reason, decision.matchedPolicies

if (await lumo.abac.isAllowed('document', 'read', 'doc-123')) {
  // Show the document.
}

const { results } = await lumo.abac.checkBulk({
  checks: [
    { resourceType: 'document', resourceId: 'doc-1', action: 'read' },
    { resourceType: 'document', resourceId: 'doc-2', action: 'write' },
  ],
  context: { pep: { ip: endUserIp } },   // one environment for every check
});
// results[i] → { index, resourceType, action, resourceId, allowed, reason, error? }

const mine = await lumo.abac.getMyAttributes();
await lumo.abac.setUserAttribute('user-123', 'department', 'engineering');
await lumo.abac.setResourceAttribute('document', 'doc-123', 'classification', 'confidential');
const defs = await lumo.abac.getAttributeDefinitions('user');
```

The SDK sends `context` to the server as the ABAC environment. The server
always sets `ip`, `userAgent`, `requestMethod` and `requestPath` in that
environment from the request that it received. A value that a caller sends
under one of those names is kept under `pep` instead, so policies can refer
to it as `pep.ip`. Resource attributes come only from the attributes that are
stored for the resource, so set them with `setResourceAttribute()`.

A bulk check takes up to 100 checks and one `context`, which applies to every
check in the call. A caller without the `policies.view` permission gets only
`id` and `name` for each matched policy.

### Sign users in

The framework packages handle the whole sign-in flow:

| App | Package |
|---|---|
| Next.js | [`@lumoauth/nextjs`](./packages/nextjs/README.md) |
| React | [`@lumoauth/react`](./packages/react/README.md) |
| Other browser apps | [`@lumoauth/client`](./packages/client/README.md) |
| Express | [`@lumoauth/express`](./packages/express/README.md) |

On another server you can run the OAuth 2.0 authorization code flow with PKCE
through `lumo.auth`. Set `clientId` (and `orgId`) on the backend first.

```ts
// 1. Start: store codeVerifier and state in the user's session, then redirect.
const { url, codeVerifier, state } = await lumo.auth.buildAuthorizationUrl({
  redirectUri: 'https://app.example.com/callback',
  scope: 'openid profile email authz:read',
});

// 2. Callback: check state, then exchange the code.
const tokens = await lumo.auth.exchangeCodeForTokens({
  code,
  codeVerifier,
  redirectUri: 'https://app.example.com/callback',
  clientSecret: process.env.LUMOAUTH_CLIENT_SECRET, // confidential clients only
});

const user = await lumo.auth.getUserInfo(tokens.access_token);
const fresh = await lumo.auth.refreshToken(tokens.refresh_token!);
await lumo.auth.revokeToken(tokens.refresh_token!);
```

`buildAuthorizationUrl()` asks for `openid profile email` when you do not
pass `scope`. Add `authz:read`, `abac:read` or another scope when the app
needs it.

### Run an agent

`LumoAgent.enroll()` gives a machine its agent identity without a secret in an environment
file. The first run creates a key pair, prints a link, a code and the fingerprint of the key,
and waits until a person approves them in the portal. Later runs load the stored enrollment.
An agent that already has a client ID and a secret is created with `new LumoAgent()`. Both
forms sign in on the first call and refresh the token 60 seconds before it expires.

```ts
import { LumoAgent } from '@lumoauth/agent';

const agent = await LumoAgent.enroll({ orgId: 'acme-corp', capabilities: ['tickets:read'] });

const decision = await agent.ask('tickets:read', { ticket: 'T-42' });
// decision.allowed, decision.action, decision.reason, decision.audit_id

const me = await agent.getCurrentAgent();       // identity, capabilities, workspace
const capabilities = await agent.capabilities(); // string[]
const budget = await agent.budget();             // {} when no budget is set

// LumoAuth does not see your model calls: report their tokens and cost so that
// token and cost limits apply. `budget.exhausted` means the next call gets 429.
const report = await agent.reportUsage({ tokens: resp.usage.total_tokens, costUsd: 0.0042 });
```

With `reportUsage: true` (or `LUMOAUTH_REPORT_USAGE=1`), `agent.trackUsage(answer)` adds up the
usage of each model answer and reports the total in the background. `agent.reportToolCalls()`
sends one receipt for each tool call to the audit log. Every request of the agent carries a
W3C `traceparent` header, and LumoAuth stores the trace ID with each audit event. The guides
are in the [`@lumoauth/agent` README](./packages/agent/README.md#guides): enrollment, trace
context, usage tracking, tool-call receipts, user authorization and transaction tokens.

The server always sets `ip`, `userAgent`, `requestMethod` and `requestPath`
in the `ask()` context. Values that you send under those names move to `pep`,
which is the same rule as ABAC.

### Ask a human before acting

Before an agent does something that cannot be undone, it can ask the user to
approve on their phone. `approvals.require()` sends the request and waits. It
returns only when the user approved. Every other outcome throws, so the code
after `require()` never runs for a denial or a timeout.

```ts
import { LumoAuthApprovalDeniedError, LumoAuthApprovalTimeoutError } from '@lumoauth/agent';

try {
  await agent.approvals.require({
    taskId: 'wire-001',
    reason: 'Wire $4,500 to vendor INV-7741',
    impact: 'high',                 // 'low' | 'medium' | 'high' | 'critical'
    onBehalfOf: 'ada@acme.com',     // email or user ID
    meta: { vendor: 'INV-7741', amount: 4500 },
  });
} catch (err) {
  if (err instanceof LumoAuthApprovalDeniedError) return 'The user denied the wire.';
  if (err instanceof LumoAuthApprovalTimeoutError) return 'Nobody answered in time.';
  throw err;
}

await sendWire(); // runs only after an approval
```

| Outcome | What `require()` does |
|---|---|
| The user approved | Returns the result: `token`, `taskId`, `impact`, `respondedAt`, `approvedBy` |
| The user denied | Throws `LumoAuthApprovalDeniedError` |
| The request expired, or the wait ended first | Throws `LumoAuthApprovalTimeoutError`; `err.approval.status` is `expired` or `pending` |
| LumoAuth answered a status that the SDK does not know | Throws `LumoAuthApprovalDeniedError`, and the message names the status |
| No prompt reached a device | Throws `LumoAuthApprovalNotDeliveredError` |
| A call failed | Throws the usual error (`LumoAuthApiError`, `LumoAuthNetworkError`) |

By default the SDK polls every 1.5 seconds until 5 seconds after the request
expires: 125 seconds without `expiresIn`, and `expiresIn` plus 5 seconds with it. Set
`pollIntervalMs` and `timeoutMs` to change that. Pass `signal` (an
`AbortSignal`) to stop the wait.

When your code handles a denial as a normal case, call
`approvals.requestAndWait()`. It makes the same two steps and returns the
outcome as a value. `status` is `approved`, `denied`, `expired`, or `pending`
when the wait ended first. Check `approved` before you act:

```ts
const result = await agent.approvals.requestAndWait({
  taskId: 'wire-001',
  reason: 'Wire $4,500 to vendor INV-7741',
  onBehalfOf: 'ada@acme.com',
});
if (!result.approved) return `Not sent: ${result.status}`;
```

To poll yourself later, call `approvals.getStatus(token)` or
`approvals.wait(token)`. Both return the last status as a value.

The user may have no enrolled push device. Then no prompt is sent, and
nobody can approve in this call. `require()` and `requestAndWait()` throw
`LumoAuthApprovalNotDeliveredError`. Its `reason` tells you what happened:

- `email_fallback_sent`: the server emailed the user a notice. The email has
  no approval link. The server gives the same answer for an unknown user, so
  the endpoint does not reveal which emails exist. The SDK does not poll.
- `no_enrolled_device`: the user has no device, and the email could not be
  sent.

```ts
import { LumoAuthApprovalNotDeliveredError } from '@lumoauth/agent';

try {
  await agent.approvals.require({ taskId: 'wire-001', reason: 'Wire $4,500', onBehalfOf: 'ada@acme.com' });
} catch (err) {
  if (err instanceof LumoAuthApprovalNotDeliveredError) {
    // Ask the user to check their email, or to enrol the LumoAuth app.
    console.log(err.reason, err.taskId);
  } else throw err;
}
```

To send the request without waiting, call `approvals.create()`. It returns
`status: 'pending'` with a `token` to poll, and `delivery`, the places where
the request went (`push` for the LumoAuth app, `slack`, `discord`), so that
you can tell the person where to look. When no prompt was sent, it returns
`status: 'email_fallback_sent'`, `token: null` and `delivery: []`, and it
does not throw.

Only agent credentials can create or read approvals. A portal test token gets
403 `test_token_not_accepted`.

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
Show the address to the owner only. `require()` and `requestAndWait()` pass the same result to
`onCreated` before they wait:

```ts
await agent.approvals.require({
  taskId: 'email-summary-doc-001',
  reason: 'Email the summary of doc-001 to the finance team',
  onCreated: (created) => console.log(`Approve at ${created.approvalUrl}`),
});
```

#### One approval, one action

An approval keeps the status `approved`, so code that only reads the status can run the action a
second time. For that reason `require()` redeems one use of the approval before it returns.
LumoAuth counts the use, and the result carries the answer in `redemption`.

Pass the call that the approval is for as `call`: the name of the tool and its arguments. The SDK
sends the SHA-256 digest of the call, and LumoAuth binds the approval to it. The arguments
themselves stay in your process.

```ts
import { callDigest } from '@lumoauth/agent';

const call = { name: 'refund_order', arguments: { order: 'order_8841', amount: '50.00', currency: 'USD' } };

const approval = await agent.approvals.require({
  taskId: 'refund-order-8841',
  reason: 'The customer reported a damaged item in order 8841',
  onBehalfOf: 'ada@acme.com',
  call,
});
// approval.redemption: { redeemed: true, use: 1, maxUses: 1, usesRemaining: 0 }
await refundOrder(call.arguments); // runs only after LumoAuth recorded the use
```

`require()` returns only when the person approved and LumoAuth answered the redemption with
`redeemed: true`. Every other answer throws, and the action must not run. A refused redemption
keeps the server's code in `error.code`, for example `grant_used`, `call_mismatch` or
`amount_mismatch`. The SDK sends one redemption request and never repeats it, because a second
request spends a second use.

`callDigest(name, args)` returns the digest that the SDK sends, as 64 hexadecimal characters. It
is the SHA-256 of the RFC 8785 canonical JSON of `{"arguments": args, "name": name}`. A call
whose arguments are not JSON, such as a `bigint` or a non-finite number, throws
`LumoAuthValidationError` before any request. A name has 1 to 128 characters.

When the action runs later, or in another process, pass `redeem: false` and redeem right before
the action yourself:

```ts
const approval = await agent.approvals.require({ taskId: 'refund-order-8841', reason: '…', call, redeem: false });
// Later, right before the action:
await agent.approvals.redeem(approval.token, { callSha256: callDigest(call.name, call.arguments) });
await refundOrder(call.arguments);
```

`requestAndWait()` takes `call` too, and it never redeems. An approval with an amount in
`authorizationDetails` works as before: `require()` redeems it with the `amount` and `currency`
that you stated. Write `amount` as a string such as `'50.00'`: a number is refused.

LumoAuth limits how many approvals an agent may have open, and how often an agent may ask. Both
refusals are status 429 and children of `LumoAuthRateLimitError`:

| Class | Server code | Members |
| --- | --- | --- |
| `LumoAuthLimitExceededError` | `limit_exceeded` | `limit`, `retryAfter` |
| `LumoAuthTooManyPendingApprovalsError` | `too_many_pending_approvals` | `scope`, `maxPending`, `pending`, `retryAfter` |

The message is the description that the server sent. The SDK does not send the request again.

### Request just-in-time permissions

JIT permissions give an agent narrow access for one task and a short time.
The agent creates a task, requests the access that it needs as
[RFC 9396 authorization details](https://www.rfc-editor.org/rfc/rfc9396), and
receives a short-lived token.

```ts
await agent.jit.createTask({ name: 'Analyse the Q4 report', type: 'analysis' });

const result = await agent.jit.requestPermission(
  {
    type: 'file_access',
    actions: ['read'],
    identifier: 'quarterly_report_q4.pdf',
    locations: ['https://storage.acme-corp.com/finance/'],
  },
  { justification: 'The user asked for Q4 revenue', ttl: 300 },
);

if (result.status === 'approved') {
  const token = await agent.jit.getToken(result.request_id);
  // Call the resource with `Authorization: Bearer ${token}`.
}

await agent.jit.completeTask(); // ends the task and revokes its tokens
```

LumoAuth approves low-risk requests at once. A high-risk request stays
pending until a person answers it. By default `requestPermission()` polls
every 5 seconds for up to 5 minutes; pass `waitForApproval: false` to return
at once. A token expires after at most 900 seconds (`JIT_MAX_TTL`).

A valid JIT token shows that the action was approved. It does not show whether the action was
done already. The API or MCP server that is about to act calls `jit.redeem()` first, and it acts
only when the call returns:

```ts
// In the API that received the JIT token: the token alone is the credential.
const redemption = await lumo.jit.redeem({ token: jitToken, call: { name: 'refund_order', arguments: args } });

// In the agent, with the agent's own credential and the ID of the grant.
await agent.jit.redeem({ grantId: 'grant_01J…', amount: '50.00', currency: 'USD' });
```

`redeem()` returns only for an answer with `redeemed: true`, and it throws in every other case.
A refusal keeps the server's code in `error.code`, such as `grant_used` or `call_mismatch`. The
SDK sends one request and never repeats it. With `token`, the request carries the JIT token and
no credential of the client.

The reviewer side needs a user access token with the `jit:approve` scope. The server rejects an
agent token there. `jit.listPendingRequests()` lists the requests that wait for a person, and
`jit.evaluateTask(taskId)` runs the risk evaluation of a task now. LumoAuth then suspends the task
when a risk rule applies; the call does not close it.

### Act on a user's behalf (delegation)

Delegation lets an agent act for a user, and lets that agent hand work to a
sub-agent. It uses RFC 8693 token exchange. Every delegated token carries an
`act` claim that records the chain of actors.

```ts
const agent = new LumoAgent({
  orgId: 'acme-corp',
  // The application that the person consents to: never the agent's own ID.
  application: { clientId: APP_CLIENT_ID, clientSecret: APP_CLIENT_SECRET, redirectUri: 'https://app.example.com/consent/callback' },
});

// 1. Send the person to consent to the application (PKCE), then redeem the
//    code as the application.
const { url } = await agent.delegation.buildConsentUrl('session-1', { scopes: ['documents:read'], offlineAccess: true });
await agent.delegation.handleConsentCallback('session-1', authorizationCode, state);

// Or, when you already hold a user access token:
agent.delegation.setUserToken('session-1', userAccessToken);

// 2. Exchange for a delegated token.
const delegated = await agent.delegation.exchange('session-1', ['documents:read'], {
  resource: 'https://api.example.com',
});

// 3. Or make the request directly with the delegated token.
const res = await agent.delegation.request('session-1', 'GET', 'https://api.example.com/documents/abc', {
  allowedOrigins: ['https://api.example.com'], // may get the delegated token
});
```

The delegated token goes to LumoAuth only, unless `allowedOrigins` lists the
origin of the API. A URL with another origin throws `LumoAuthValidationError`,
and nothing is sent. An entry is an exact origin: scheme, host and port,
without a path. It must use `https`, except on a loopback host. Write the list
in your code. Never build it from the URL of the call, because that URL can
come from a model or from the result of a tool.

The third argument of `exchange()` and the fourth of `delegateToSubAgent()`
take these options:

| Option | Meaning |
|---|---|
| `subjectTokenType`, `actorTokenType` | The RFC 8693 type of each token, from `TOKEN_TYPES`. The default is `ACCESS_TOKEN`. Use `JWT` for an at+jwt access token or an external workload JWT, and `ID_TOKEN` for an OpenID Connect ID token. The server rejects a token that does not match its declared type |
| `resource` | An RFC 8707 resource indicator: the https URL of the API that will receive the token. It becomes the token's `aud`. Without it, the token is bound to the agent's own ID |

A refresh token cannot be the subject of an on-behalf-of exchange. The
subject must still be active, and a JIT token is never accepted as a subject.

For a chain of user, agent and sub-agent, call
`delegation.delegateToSubAgent(sessionId, subAgentToken, scopes)`. LumoAuth
allows at most five actors in a chain (`MAX_DELEGATION_DEPTH`). A deeper
chain is refused with `400 invalid_request`, which the SDK throws as a
`LumoAuthApiError` with the code `delegation_depth_exceeded`.

The exchange sends no client authentication by default: an agent's exchange
is authenticated by its actor token. A confidential application that builds
its own `DelegationModule` sets `clientAuthentication` to
`'client_secret_basic'` or `'client_secret_post'` (with `clientSecret`), or
to `'private_key_jwt'` with `clientAssertion`, a function that returns a new
client assertion. The application needs token exchange switched on. An
application that exchanges a user's token without an actor uses
`lumo.auth.tokenExchange()` of `@lumoauth/backend`.
`DelegationModule.parseActorChain(token)` and
`DelegationModule.getSubject(token)` decode a token for display. They do not
verify it. Clean up with `revoke(sessionId)` or `revokeAll()`. `revoke()` revokes the person's
refresh token as the application (which ends every delegated token of that grant) and returns
`true`; without `application` or a refresh token it only forgets the local state and returns
`false`.

### Get a token for an MCP server

An agent can trade its token for one that a secured MCP server accepts. The
new token names exactly one MCP server. Pass the registered Resource URI of
that server, which is its https URL. The SDK sends it as the RFC 8707
`resource`, so the new token's `aud` is that URL.

```ts
const mcpToken = await agent.mcp.getToken('https://mcp.example.com/mcp');
const detail = await agent.mcp.getTokenDetailed('https://mcp.example.com/mcp'); // accessToken, expiresIn, scope
```

An ID that is not an absolute `https` URL throws `LumoAuthValidationError`
before any request. Plain `http` works only for localhost and private hosts.
A `urn:mcp:…` name cannot be bound, so the SDK rejects it.

The token works only at that MCP server. LumoAuth's own API rejects it. If
the MCP server requires DPoP, give the agent a signer: `new LumoAgent({ dpop:
DpopProofSigner.generate() })`. The exchange then carries an RFC 9449 proof,
`detail.tokenType` is `DPoP`, and each MCP request needs
`buildDpopHeaders(dpop, { method, url, accessToken })`. The
[agent package README](./packages/agent/README.md#dpop-sender-constrained-tokens)
has the details.

### Workload Authorization Grant: tokens at another authorization server

An agent often needs a token from an authorization server that is not its own, for
example the one in front of a partner's MCP server. With a
[Workload Authorization Grant](https://docs.lumoauth.dev/agents/workload-authorization-grant)
the agent needs no client registration and no secret there. LumoAuth signs a
short statement that names the agent, the grant. The other authorization server
trusts your organization and gives the agent an access token for the grant.

The agent makes two calls:

```ts
import { LumoAgent } from '@lumoauth/agent';

const agent = new LumoAgent();

// 1. Ask LumoAuth for a grant for that authorization server
const grant = await agent.requestWorkloadGrant('https://auth.tickets.example');

// 2. Present the grant there and get an access token for one resource
const token = await agent.redeemWorkloadGrant(grant, 'https://tickets.example/mcp', {
  tokenEndpoint: 'https://auth.tickets.example/oauth/token',
});
const accessToken = token.access_token;
```

Before the first call works, an administrator does two things in the portal under
**AI Agents → Agents → Agent platforms**: lists the authorization server with the agents that
get a grant for it, and switches **Issue grants for your own agents** on.

The first argument of `requestWorkloadGrant()` is the issuer identifier of the
other authorization server. Pass it exactly as it is listed in the portal. A
trailing slash counts. `{ scopes }` asks for some of the scopes that are listed for
that server, as a list or as one space-separated string. Without it the grant
carries all of them. The call returns a `WorkloadGrant` with `grant`, `expiresIn`,
`scope` and `audience`.

`redeemWorkloadGrant()` sends the grant with one `resource`, the API or MCP
server that the token is for. The grant is the only credential of this call. The
SDK sends no client ID, no secret and no API key with it. `tokenEndpoint` is the
token endpoint of the other authorization server, an absolute `https://` URL with
the scheme in lower case. The SDK posts the grant to that URL only and does not
follow a redirect. It throws `LumoAuthValidationError` before any request for a URL
with a fragment, user information (`user:password@`) or white space. Without
`tokenEndpoint` the grant goes to the token endpoint of your own organization. The
call returns the token response: `access_token`, `token_type`, `expires_in` and
`scope`.

A grant is valid for a few minutes and works once. The answer never holds a refresh
token. When the access token expires, request a new grant and redeem it. The grant
is a credential, so do not log it.

Three things to know:

- Use the agent's normal token. LumoAuth refuses a grant request that comes with a
  scope-narrowed agent token (`authenticate(scopes)`).
- An agent that was created with a `dpop` signer sends a DPoP proof with both calls,
  and the access token is bound to the agent's key when the other server supports
  DPoP. Check `token.token_type`. When it is `DPoP`, send the token with
  `buildDpopHeaders(dpop, { method, url, accessToken: token.access_token })`.
- LumoAuth answers `invalid_target` when the authorization server is not listed or
  the agent is not named for it, and `invalid_scope` for a scope that is not listed.
  Both throw `LumoAuthApiError` with that `code`.

On `LumoAuthBackend` the same calls are
`lumo.auth.requestWorkloadGrant(subjectToken, audience)`, which takes the agent's
access token, and `lumo.auth.redeemWorkloadGrant(grant, resource)`. Both take the
agent's DPoP signer as `{ dpop }`. They do not use the `dpop` signer of the
backend's configuration.

**Your organization as the authorization server.** When your organization accepts the
agents of another platform (the platform is registered under **AI Agents → Agents → Agent platforms**),
an agent of that platform redeems its grant at your token endpoint. With this SDK that is
`lumo.auth.redeemWorkloadGrant(grant, resource)` on a client that is configured for
your organization, without `tokenEndpoint`.

The constants are in `WORKLOAD_GRANT`: `TOKEN_TYPE`, `ASSERTION_TYPE` (the `typ`
header of a grant), `GRANT_TYPE` and `GRANT_PROFILE`.

### Check MCP tool calls

An MCP server can ask LumoAuth whether a caller may run a tool. The MCP
server must not forward the caller's token, as the MCP specification
(revision 2026-07-28) requires. Instead, it signs in with its own client
credentials and asks for the `mcp:authorize` scope. An admin must list its
client as a tool authorizer of the MCP server in LumoAuth.

First the MCP server verifies the caller's token. Then it passes the `sub`
claim of that token as the subject. `serverId` is the registered MCP server
ID, such as `mcp_0123456789abcdef01234567`. It is not the Resource URI.

```ts
import { LumoAgent, type McpSubject } from '@lumoauth/agent';

// The MCP server's own client, not the caller's token.
const authorizer = new LumoAgent({
    clientId: process.env.MCP_CLIENT_ID,
    clientSecret: process.env.MCP_CLIENT_SECRET,
    scopes: ['mcp:authorize'],
});

// `claims` holds the verified MCP token of the caller.
const subject: McpSubject = claims.sub.startsWith('agent_')
    ? { type: 'agent', id: claims.sub } // agent_agt_…, sent as is
    : { type: 'user', id: claims.sub }; // the user's UUID

const decision = await authorizer.mcp.authorizeTool({
    serverId: 'mcp_0123456789abcdef01234567',
    subject,
    tool: 'search_files',
});
if (!decision.allowed) {
    // Refuse the tool call.
}
```

An agent can also ask about itself with its own credential:

```ts
const self = await agent.agents.authorizeMcpTool('mcp_0123456789abcdef01234567', 'search_files');
// { allowed, agentId, resource: { type: 'mcp_tool', id: 'mcp_…/search_files' } }
```

A deny returns `allowed: false`. It does not throw. Real errors throw the
usual classes. For example, a token without `mcp:authorize` gets
`LumoAuthPermissionDeniedError`, and an unknown server gets
`LumoAuthNotFoundError`. Both methods check their input before the request.
A tool name or server ID must not be empty or contain `/`, `:`, `#` or `*`.
Each has at most 80 bytes of UTF-8 text, which is the limit that LumoAuth applies to this check.

### Verify requests from personal agents

A personal agent that follows the
[Personal Agent Protocol](https://personalagentprotocol.org) sends the
`Poppy-Session` header to your own API, not to LumoAuth. The `poppy` namespace
asks LumoAuth who such a request is from: the personal agent, its user, the
Session, and the account when the request carries an access token.

The three calls of the namespace authenticate as one of your organization's
confidential applications, with its client ID and client secret. They never
send `secretKey`. The application's allowed scopes must include
**`poppy:verify`**. Add the scope under **Applications**, on the application
that your API uses. The namespace is for server code: the browser `LumoAuth`
client does not have it.

#### Protect routes in Express

`poppySession()` from `@lumoauth/express` is a middleware for the routes that
personal agents call. This server is complete:

```ts
import express from 'express';
import { poppySession } from '@lumoauth/express';

const app = express();

// One middleware for each scope rule.
const poppy = (requiredScope?: string) =>
  poppySession({
    baseUrl: 'https://app.lumoauth.dev',
    organization: 'acme-corp',
    clientId: process.env.SHOP_API_CLIENT_ID,
    clientSecret: process.env.SHOP_API_CLIENT_SECRET,
    publicOrigin: process.env.PUBLIC_ORIGIN!, // https://shop.example.com
    requiredScope,
  });

// A signed-out personal agent may read the catalog.
app.get('/api/catalog', poppy(), (req, res) => {
  res.json({ items: ['stormline-shell-m'], session: req.poppy!.session.id });
});

// This route needs the user's account and the orders:read scope.
app.get('/api/orders', poppy('orders:read'), (req, res) => {
  res.json({ account: req.poppy!.account!.sub, orders: [] });
});

app.listen(8787);
```

For each request the middleware sends the method, the public URL and the
protocol's five headers to LumoAuth. No other header leaves your server, and
the request body is not read. There are three outcomes:

- **Verified.** `req.poppy` holds the result, and your handler runs. Store
  signed-out state under `req.poppy.session.id`. Find account data with
  `req.poppy.account.sub`. Never use `userId` to find an account, because the
  personal agent chose that value.
- **Refused.** LumoAuth returns the exact response for the personal agent:
  a status, headers and a body. The middleware relays that response
  unchanged, and your handler does not run.
- **An SDK error.** LumoAuth could not be reached, or it rejected your own
  application (401, 403, 404 or 429). Such an error is about your service,
  so it is never relayed. The middleware calls `next(err)`, and the personal
  agent gets a `500` that carries nothing of the error.

`publicOrigin` is the address that personal agents call. A Session JWT names
that address, so the value must come from your configuration. The helpers
never read the `Host` header or the `X-Forwarded-*` headers. They add the
full original path of the request to `publicOrigin`, so a router prefix is
included. The [Express README](./packages/express/README.md#verify-requests-from-personal-agents)
has the options and the error handling.

#### Protect route handlers in Next.js

```ts
// app/api/orders/route.ts
import { withPoppySession } from '@lumoauth/nextjs/server';

export const GET = withPoppySession(
  { publicOrigin: process.env.PUBLIC_ORIGIN!, requiredScope: 'orders:read' },
  async (request, { poppy }) => Response.json({ account: poppy.account!.sub, orders: [] }),
);
```

The wrapper reads the organization, the client ID and the client secret from
the environment of `@lumoauth/nextjs`. The
[Next.js README](./packages/nextjs/README.md#verify-requests-from-personal-agents)
has the details.

#### Call `verifyRequest` yourself

In another framework, call `lumo.poppy.verifyRequest()` and relay a refusal
with `buildPoppyRelay()`:

```ts
import { LumoAuthBackend, buildPoppyRelay } from '@lumoauth/backend';

const lumo = new LumoAuthBackend({
  baseUrl: 'https://app.lumoauth.dev',
  secretKey: process.env.LUMOAUTH_API_KEY!,
  orgId: 'acme-corp',
  clientId: process.env.SHOP_API_CLIENT_ID,
  clientSecret: process.env.SHOP_API_CLIENT_SECRET,
});

// A handler that takes a Fetch request, for example in Hono or in a worker.
export async function orders(request: Request): Promise<Response> {
  const result = await lumo.poppy.verifyRequest(
    {
      method: request.method,
      url: process.env.PUBLIC_ORIGIN + new URL(request.url).pathname,
      headers: request.headers, // only the protocol's headers are sent on
    },
    { requiredScope: 'orders:read' },
  );
  if (!result.active) {
    // The response that the personal agent must get, unchanged.
    const relay = buildPoppyRelay(result);
    return new Response(relay.body, { status: relay.status, headers: relay.headers });
  }
  return Response.json({ account: result.account!.sub, orders: [] });
}
```

`verifyRequest()` returns a refusal as a result with `active: false`. It
throws only for an SDK error. Do not catch that error to build a response for
the personal agent from it: answer with a `5xx` status and fix your
configuration.

| Option | Meaning |
|---|---|
| `requiredScope` | The scopes that the operation needs: a space-separated string or a list |
| `resource` | The resource identifier of your service, when it takes only tokens issued for it |
| `allowReplay` | `true` accepts a Session JWT that was verified before. Default `false` |

LumoAuth accepts each Session JWT once. Verify a request in one place and
pass the result inward, and do not cache a result. A service that checks one
request in several places passes `allowReplay: true`.

A service that makes no other LumoAuth call needs no `secretKey`. It can
construct the namespace directly, with the same three methods:

```ts
import { PoppyModule } from '@lumoauth/backend';

const poppy = new PoppyModule({
  baseUrl: 'https://app.lumoauth.dev',
  orgId: 'acme-corp',
  clientId: process.env.SHOP_API_CLIENT_ID,
  clientSecret: process.env.SHOP_API_CLIENT_SECRET,
});
```

#### Look up and end a Session

`getSessionStatus()` answers when the personal agent sent no request. A
website that joined a browser to a Session asks it on each page request.
`endSession()` ends a Session when your own rules call for it, for example
after a fraud signal. The user stays signed in.

```ts
// `verified` is the result of a verified request.
const status = await lumo.poppy.getSessionStatus(verified.clientId, verified.session.sid);
// { status: 'active' | 'ended' | 'unknown', userId, agentId, account, signedIn, lastSeenAt }

const { ended } = await lumo.poppy.endSession(verified.clientId, verified.session.sid);
// false when the Session had ended before
```

An unknown Session gives `status: 'unknown'` from `getSessionStatus()` and a
`LumoAuthNotFoundError` from `endSession()`. The guide to
[Session verification](https://docs.lumoauth.dev/agents/personal-agent-protocol-verify)
lists every check, every refusal and the rules for a joined browser.

### Give an agent a cryptographic identity (AAuth)

AAuth gives an agent an identity that a resource server can verify without a
shared secret. The agent holds an Ed25519 or RSA key, and it signs each
request with RFC 9421 HTTP message signatures.

```ts
import { AAuthClient, generateKeypair } from '@lumoauth/agent';

// Once: create a key pair and register the JWKS with your organization.
const { privateKeyPem, jwks } = generateKeypair();

const aauth = new AAuthClient({
  agentIdentifier: 'https://my-agent.example.com',
  privateKeyPem: process.env.LUMOAUTH_AGENT_PRIVATE_KEY!,
  orgId: 'acme-corp',
});

const result = await aauth.requestAuthToken({ resourceToken, agentToken, scope: 'read' });
if ('authorizationRequired' in result) {
  // Send the user to result.authorizationUri, then call aauth.exchangeCode().
} else {
  const res = await aauth.signedRequest('GET', 'https://api.example.com/v1/data', {
    authToken: result.authToken,
  });
}
```

The [agent package README](./packages/agent/README.md#aauth-cryptographic-agent-identity)
covers consent, multi-hop exchange, refresh, revocation and discovery.

### Verify tokens on a resource server

An API that other applications and agents call with a LumoAuth access token uses the bearer
middleware of its framework. The audience is the Resource URI of your API, and it is required:

```ts
// Express
import { requireAccessToken } from '@lumoauth/express';
app.use('/api', requireAccessToken({ audience: 'https://api.acme.com' }));   // sets req.principal

// Next.js route handler
import { withAccessToken } from '@lumoauth/nextjs/server';
export const GET = withAccessToken({ audience: 'https://api.acme.com' }, async (request, { principal }) =>
  Response.json({ caller: principal.sub }),
);
```

Both verify each token in your process: the type `at+jwt`, the signature, the issuer, the
audience, the expiry and the DPoP binding. Neither calls UserInfo. A refused request gets
`401` with `WWW-Authenticate`, `403` for a missing scope, or `503` when the keys cannot be
read. See [Accept access tokens in an API](./packages/express/README.md#accept-access-tokens-in-an-api)
and [Protect an API route with a bearer token](./packages/nextjs/README.md#protect-an-api-route-with-a-bearer-token).

Without a framework, an MCP server or another resource server can check a LumoAuth access token
(`at+jwt`) without calling LumoAuth for each request. The verifier fetches
the organization's keys through discovery and checks the signature, `typ`,
the issuer, the audience, the expiry, that the token is not a test token,
and the DPoP binding when the token carries `cnf.jkt`:

```ts
import { createAccessTokenVerifier } from '@lumoauth/agent';

const verifier = createAccessTokenVerifier({
  issuer: 'https://app.lumoauth.dev/orgs/acme-corp/api/v1',
  resource: 'https://mcp.example.com/mcp',
});
const claims = await verifier.verifyRequest({ method: req.method, url, headers: req.headers });
```

`@lumoauth/backend` exports the same `createAccessTokenVerifier` and `verifyAccessToken`, so an
API that already uses the backend package needs no second import.

Every verifier and bearer middleware applies the same rules to a DPoP proof. A proof is accepted
when its `iat` is at most 60 seconds old and at most 60 seconds ahead, and when its `jti` has 16
to 512 characters. Each proof passes once. The option `dpopMaxAgeSeconds` raises the accepted age
up to 300 seconds for callers whose clocks run behind, and a higher value is a
`LumoAuthConfigError`. The option `resourceMetadata` of a bearer middleware adds the address of
your API's protected resource metadata (RFC 9728) to every 401 challenge.

See [Verify LumoAuth access tokens on an MCP server](./packages/agent/README.md#verify-lumoauth-access-tokens-on-an-mcp-server).

For an AAuth token (`auth+jwt`), `verifyAuthToken()` does the same against
the AAuth issuer keys:

```ts
import { verifyAuthToken } from '@lumoauth/agent';

const claims = await verifyAuthToken(token, {
  issuer: 'https://app.lumoauth.dev/orgs/acme-corp/api/v1',
  resource: 'https://api.example.com',
});
// Then check the request signature against claims.cnf.jwk.
```

## Errors

Every error extends `LumoAuthError` and carries a stable `code`. The class
names and codes are the same in every LumoAuth SDK.

```
LumoAuthError
├── LumoAuthApiError                   any other 4xx or 5xx response (API_ERROR, or the server's code)
│   ├── LumoAuthAuthenticationError    401 or invalid_client: the credential is missing, invalid or expired
│   ├── LumoAuthPermissionDeniedError  403, unauthorized_client or access_denied: the caller is not allowed; see requiredScopes
│   ├── LumoAuthNotFoundError          404
│   └── LumoAuthRateLimitError         429; see retryAfter (the SDK does not retry by itself)
│       ├── LumoAuthBudgetExceededError 429 with the body code budget_exceeded: the agent's budget is spent
│       ├── LumoAuthLimitExceededError  429 with the body code limit_exceeded: a limit of the agent; see limit
│       └── LumoAuthTooManyPendingApprovalsError  429 with too_many_pending_approvals; see scope, maxPending, pending
├── LumoAuthValidationError            a response did not match its schema; see issues
├── LumoAuthConfigError                a required option is missing or invalid
├── LumoAuthNetworkError               the request failed or timed out before a response
├── LumoAuthApprovalDeniedError        a person declined an approval
├── LumoAuthApprovalTimeoutError       nobody answered an approval in time
└── LumoAuthApprovalNotDeliveredError  the approval prompt reached no device; see reason
```

API errors also carry `statusCode` and the parsed response `body`. Six
body codes decide the class whatever the status (OAuth endpoints answer some
of them with 401 or 400): `invalid_client` raises `LumoAuthAuthenticationError`,
`unauthorized_client` and `access_denied` raise
`LumoAuthPermissionDeniedError`, `budget_exceeded` raises
`LumoAuthBudgetExceededError`, `limit_exceeded` raises
`LumoAuthLimitExceededError`, and `too_many_pending_approvals` raises
`LumoAuthTooManyPendingApprovalsError`. `statusCode` keeps the real status. Any other
OAuth refusal is a `LumoAuthApiError` with the server's `error` as `code`.
The device and CIBA polls raise `LumoAuthApprovalDeniedError` for
`access_denied` instead. Handle them by class:

```ts
import {
  LumoAuthPermissionDeniedError,
  LumoAuthRateLimitError,
  LumoAuthAuthenticationError,
} from '@lumoauth/backend';

try {
  await lumo.permissions.list();
} catch (err) {
  if (err instanceof LumoAuthPermissionDeniedError && err.requiredScopes.length > 0) {
    // The token lacks a scope. Ask the user to sign in again with err.requiredScopes.
  } else if (err instanceof LumoAuthRateLimitError) {
    // Wait err.retryAfter seconds (when the server sent it), then retry.
  } else if (err instanceof LumoAuthAuthenticationError) {
    // Refresh the token, or sign the user in again.
  } else {
    throw err;
  }
}
```

`requiredScopes` lists the scopes that a scope refusal names, for example
`['authz:read']`. It is empty for other 403 responses. On a scope refusal the
error's `code` is `forbidden`, because the SDK takes the code from the
response body. Branch on the class, not on the code.

## API reference

The tables list the methods on the server and agent clients. "Credential"
says which credential the server accepts; see [Credentials](#credentials).

### `permissions`

| Method | Returns | Credential |
|---|---|---|
| `check(permission, context?, { userId? \| agentId? }?)` | `boolean` | any credential; naming another subject needs `authz:check` |
| `checkDetailed(permission, context?, subject?)` | the full check response | as `check` |
| `checkBulk(permissions, context?, subject?)` | `{ results: Record<string, boolean>, … }` | as `check` |
| `checkAny(permissions, context?, subject?)`, `checkAll(…)` | `boolean` | as `check` |
| `checkAnyDetailed(…)`, `checkAllDetailed(…)` | the full response | as `check` |
| `list()` | `{ permissions: PermissionObject[], … }` | user token with `authz:read` |
| `listSlugs()` | `Set<string>` | user token with `authz:read` |
| `clearCache()` | `void` | none |

### `zanzibar`

| Method | Returns | Credential |
|---|---|---|
| `check({ object, relation, subject })` | `boolean` | user token |
| `checkDetailed({ object, relation, subject })` | the full response | user token |
| `expand({ object, relation })` | the userset tree | `authz:check` scope |
| `isViewer`, `isEditor`, `isOwner`, `isMember`, `isAdmin` `(object, subject)` | `boolean` | user token |

### `abac` (needs `orgId`)

| Method | Returns | Credential |
|---|---|---|
| `check({ resourceType, action, resourceId?, context? })` | `{ allowed, reason?, matchedPolicies?, … }` | user token with `abac:read` |
| `isAllowed(resourceType, action, resourceId?, context?)` | `boolean` | user token with `abac:read` |
| `checkBulk({ checks, context? })` | `{ results }`, one result per check | user token with `abac:read` |
| `getMyAttributes()` | attribute map | user token with `abac:read` |
| `getResourceAttributes(resourceType, resourceId)` | attribute map | user token with `abac:read` |
| `getAttributeDefinitions(type?)` | `AbacAttributeDefinition[]` | user token with `abac:read` |
| `setUserAttribute(userId, slug, value)` | `void` | user token with `abac:write` and the `abac.manage` permission |
| `setResourceAttribute(resourceType, resourceId, slug, value)` | `void` | user token with `abac:write` and the `abac.manage` permission |

### `auth`

| Method | Returns | Notes |
|---|---|---|
| `buildAuthorizationUrl({ redirectUri, scope?, extraParams?, usePar?, clientAuth?, requestObject? })` | `{ url, codeVerifier, state, requestUri?, expiresIn? }` | PKCE with S256; `usePar` pushes the request first (RFC 9126); `requestObject` signs it (JAR) |
| `buildAuthorizationUrl({ requestUri })` | `{ url }` | only `client_id` and `request_uri` |
| `createRequestObject(params, { key, alg?, kid?, lifetime?, clientId?, audience? })` | the signed request object (JWT) | RFC 9101, Web Crypto (PKCS#8 PEM, JWK, Web Crypto key; `@lumoauth/backend` also any PEM and `KeyObject`); pass it to `buildAuthorizationUrl({ requestObject })` |
| `pushAuthorizationRequest(params, { clientAuth? })` | `{ requestUri, expiresIn }` | RFC 9126 |
| `verifyAuthorizationResponse(response, { expectedState?, clientId?, issuer?, clockSkew? })` | `{ iss, code?, state?, error?, error_description? }` | JARM: verifies the signed `response` of a callback (keys from discovery); browser-safe |
| `verifyIdToken(token, { clientId?, nonce?, clockSkew? })` | the claims of the ID token | `@lumoauth/backend` only; signature, `iss`, `aud`, `azp`, `exp`, `iat`, `nonce`; `IdTokenError` with a `code` |
| `introspect(token, { tokenTypeHint?, clientAuth? })` | RFC 7662 answer; `{ active: false }` is a result | `@lumoauth/backend` only; older form `introspectToken(token, { tokenTypeHint?, clientSecret? })` |
| `registerClient(metadata, { initialAccessToken? })` | the RFC 7591 answer (`client_id`, `client_secret?`, `registration_access_token?`, `registration_client_uri?`, the metadata) | `@lumoauth/backend` only; sends only the initial access token |
| `getClientConfiguration(clientId, registrationAccessToken)` | the stored metadata | `@lumoauth/backend` only (RFC 7592 read) |
| `backchannelAuthorize({ loginHint \| idTokenHint \| loginHintToken, scope, bindingMessage?, requestedExpiry?, acrValues? }, { clientAuth? })` | `{ authReqId, expiresIn, interval, raw }` | `@lumoauth/backend` only: OpenID CIBA for a confidential application |
| `pollBackchannelToken(authReqId, { interval?, expiresIn?, signal?, clientAuth? })` | `TokenResponse` | `@lumoauth/backend` only; the polling rules of the device flow |
| `exchangeCodeForTokens({ code, codeVerifier, redirectUri, clientSecret?, clientAuth? })` | `TokenResponse` | `clientAuth`: any client authentication |
| `refreshToken(refreshToken, { clientSecret?, clientAuth? })` | `TokenResponse` | |
| `clientAttestationHeaders({ attestation, instanceKey, alg?, challenge?, lifetime? })` | `{ 'OAuth-Client-Attestation', 'OAuth-Client-Attestation-PoP' }` | attestation-based client authentication |
| `clientAttestationAuth({ attestation, instanceKey, … })` | a `clientAuth` value | a new proof for every request |
| `deviceAuthorization({ scope?, resource?, clientId?, clientAuth? })` | `{ deviceCode, userCode, verificationUri, verificationUriComplete?, expiresIn, interval, raw }` | RFC 8628 device flow |
| `pollDeviceToken(deviceCode, { interval?, expiresIn?, signal?, clientAuth? })` | `TokenResponse` | waits `interval` s, +5 s on `slow_down`; `LumoAuthApprovalDeniedError` / `LumoAuthApprovalTimeoutError` |
| `requestWorkloadGrant(subjectToken, audience, { scopes?, subjectTokenType?, dpop? })` | `WorkloadGrant`: `{ grant, expiresIn, scope, audience }` | asks LumoAuth for a grant with the agent's access token; no client authentication. See [Workload Authorization Grant](#workload-authorization-grant-tokens-at-another-authorization-server) |
| `redeemWorkloadGrant(grant, resource, { scopes?, dpop?, tokenEndpoint? })` | `TokenResponse` | presents a grant; no client authentication; `tokenEndpoint` names another authorization server |
| `requestTransactionToken(subjectToken, { purpose?, scopes?, subjectTokenType?, clientAuth?, dpop? })` | `TransactionToken`: `{ token, expiresIn, issuedTokenType }` | exchanges the token of an incoming request for a transaction token (300 seconds) for internal services; client authentication. See [`@lumoauth/backend`](./packages/backend/README.md#pass-a-transaction-token-to-internal-services) |
| `requestIdentityAssertion(idToken, audience, { scopes?, resource?, clientAuth? })` | `IdentityAssertion`: `{ assertion, expiresIn, scope, audience }` | exchanges the user's ID token for an identity assertion (ID-JAG) for another authorization server; a client credential is required |
| `redeemIdentityAssertion(assertion, { scopes?, clientAuth?, dpop? })` | `TokenResponse` | presents an identity assertion for an access token; a client credential is required; no refresh token |
| `revokeToken(token, accessToken?, { clientSecret?, clientAuth?, tokenTypeHint?, timeoutMs?, keepalive? })` | `void` | best effort; revoking the refresh token also ends its access tokens; gives up after `timeoutMs` (5000) |
| `getUserInfo(accessToken, { tokenType? })` | `UserInfo` | `tokenType: 'DPoP'` sends a proof (with `dpop` in the configuration) |
| `passwordGrant(username, password, scope?, redirectUri?)` | `TokenResponse` | only for a client that allows the password grant |

### `agents` (needs `orgId`)

| Method | Returns | Credential |
|---|---|---|
| `ask(action, context?)` | `AgentAskResult` | agent or user token |
| `isAllowed(action, context?)` | `boolean` | agent or user token |
| `me()`, alias `getCurrentAgent()` | `{ identity, capabilities, workspace }` | agent or user token; a user token without `authz:read` gets no capabilities |
| `capabilities()` | `string[]` | as for `me()` |
| `budget()` | `AgentBudget` | the agent's client-credentials token (read from userinfo) |
| `register({ name, clientId?, description?, capabilities?, jwksUri? })` | the registration response | user token with `admin:agents:write` |
| `authorizeMcpTool(serverId, tool)` | `AgentMcpToolDecision`: `{ allowed, agentId, resource }`. A deny returns `allowed: false` | agent credential |
| `reportToolCalls(receipts, { signal? })` | `number`: the receipts that LumoAuth recorded | agent credential. A receipt holds a digest of the arguments, never the arguments. See [Report tool calls](./packages/agent/README.md#report-tool-calls) |
| `startEnrollment({ name, publicJwk, capabilities, host?, hostLabel?, delegation? })` | `EnrollmentStart`: `{ userCode, verificationUri, verificationUriComplete, keyFingerprint, expiresIn, interval, enrollmentCode }` | none: the request carries no credential |
| `pollEnrollment(enrollmentCode, { signal? })` | `{ status: 'pending', slowDown }` or `{ status: 'approved', agent }` | none. A refusal throws `LumoAuthApprovalDeniedError`, an expired code `LumoAuthApprovalTimeoutError` |

`LumoAgent` also has `ask`, `isAllowed`, `getCurrentAgent`, `capabilities`,
`budget` and `authorizeMcpTool` at the top level, plus `authenticate(scopes?)`,
`getAccessToken()`, `ensureAuthenticated()` and the `tokenScopes` getter, `LumoAgent.enroll()`,
`trackUsage()` and `flushUsage()`, `reportToolCalls()`, the user authorization
calls (`startUserAuthorization`, `pollUserAuthorization`,
`requireUserAuthorization`), `requestTransactionToken()`, and the token vault:
`listConnections()` (the connections the agent may use) and
`getConnectionToken(connectionId, { userId? })` (a live third-party token;
the server's reason for a refusal, such as `grant_not_found`, is in
`err.body.error`).

### `approvals` (needs `orgId`, agent credentials only)

| Method | Returns |
|---|---|
| `require({ taskId, reason, onBehalfOf?, impact?, meta?, authorizationDetails?, call?, redeem?, expiresIn?, pollIntervalMs?, timeoutMs?, signal?, onCreated? })` | `ApprovedResult`, only for an approval of which one use was redeemed: the result has `redemption`, and `callSha256` when `call` was given. `redeem: false` leaves the redemption to you. Throws `LumoAuthApprovalDeniedError` for a denial and an unknown status, `LumoAuthApprovalTimeoutError` for an expired request and a wait that ended first, `LumoAuthApprovalNotDeliveredError` when no prompt was sent, and the error of `redeem()` for a refused redemption |
| `requestAndWait(...)` with the same options except `redeem` | `ApprovalResult` with `status` `approved`, `denied`, `expired` or `pending`, and the boolean `approved`. It never redeems. Throws `LumoAuthApprovalNotDeliveredError` when no prompt was sent, and `LumoAuthValidationError` for an unknown status |
| `create({ taskId, reason, onBehalfOf?, impact?, meta?, authorizationDetails?, call?, expiresIn? })` | `{ status: 'pending' \| 'email_fallback_sent', token, taskId, impact, expiresAt, message, delivery, approvalUrl?, maxUses?, authorizationDetails? }`. `token` is `null` when no prompt was sent; `delivery` lists `push`, `slack`, `discord` |
| `getStatus(approvalToken)` | `ApprovalResult`. `approved` is `true` only for the status `approved`. `maxUses`, `usesRemaining` and `redeemableUntil` are present when LumoAuth states them |
| `redeem(approvalToken, { callSha256?, amount?, currency?, signal? })` | `ApprovalRedemption` (`redeemed: true`, `use`, `maxUses`, `usesRemaining`, `expiresAt`), only for `200` with `redeemed: true`. Throws in every other case, and is never repeated by the SDK |
| `wait(approvalToken, { pollIntervalMs?, timeoutMs?, signal? })` | `ApprovalResult`, the last status when the wait ended |

### `jit` (needs `orgId`)

| Method | Returns | Credential |
|---|---|---|
| `createTask({ name?, type?, onBehalfOf?, parentTaskId? })` | `JitTask`. `parentTaskId` names the task of the agent that handed this work over; the result has `parentTaskId` | agent |
| `requestPermission(authorizationDetails, { justification?, ttl?, waitForApproval?, pollIntervalMs?, pollTimeoutMs?, taskId? })` | `JitPermissionResult` | agent |
| `getRequestStatus(requestId)` | `JitPermissionResult` | agent |
| `getToken(requestId)` | `string` | agent |
| `redeem({ token } \| { grantId }, plus callSha256? or call?, amount?, currency?, signal?)` | `JitRedemption` (`redeemed: true`, `grantId`, `use`, `maxUses`, `usesRemaining`, `expiresAt`), only for `200` with `redeemed: true`. Throws in every other case, and is never repeated by the SDK | `token`: the JIT token alone, with no credential of the agent. `grantId`: agent |
| `evaluateTask(taskId?)` | the result of the risk evaluation (`action` is `continue`, `suspended` or `none`) | user token with `jit:approve` |
| `completeTask(taskId?)` | `boolean` | agent |
| `listPendingRequests()` | pending requests | user token with `jit:approve` |

### `delegation` (needs `orgId`)

| Method | Returns |
|---|---|
| `buildConsentUrl(sessionId, { scopes?, offlineAccess?, state? })` | `{ url, state, codeVerifier }`; needs `application` |
| `handleConsentCallback(sessionId, code, state)` | `boolean`; the application redeems the code |
| `getConsentUrl(sessionId, scopes?, state?)` | deprecated: throws `LumoAuthConfigError` |
| `setUserToken(sessionId, accessToken)` | `void` |
| `exchange(sessionId, scopes?, { subjectTokenType?, actorTokenType?, resource? })` | the delegated token |
| `request(sessionId, method, endpoint, { body?, headers? })` | `Response` |
| `delegateToSubAgent(sessionId, subAgentToken, scopes?, options?)` | the nested token |
| `revoke(sessionId)`, `revokeAll()` | `boolean` (`true` when LumoAuth revoked the grant), `void` |
| `hasDelegation(sessionId)`, `activeSessions` | `boolean`, `string[]` |
| `DelegationModule.parseActorChain(token)`, `DelegationModule.getSubject(token)` | `string[]`, `string \| null` |

### `mcp` (needs `orgId`)

| Method | Returns |
|---|---|
| `getToken(serverId)` | `string`. `serverId` is the MCP server's https URL |
| `getTokenDetailed(serverId)` | `{ accessToken, expiresIn, tokenType, scope }`. `tokenType` is `DPoP` when the agent has a `dpop` signer |
| `authorizeTool({ serverId, subject: { type, id }, tool })` | `McpToolDecision`: `{ allowed, subject, resource }`. `serverId` is the registered `mcp_…` ID. Call it with the MCP server's own token that holds `mcp:authorize`. A deny returns `allowed: false` |

### `poppy` (needs `orgId`, `clientId` and `clientSecret`; server only)

| Method | Returns |
|---|---|
| `verifyRequest({ method, url, headers }, { requiredScope?, resource?, allowReplay?, signal? }?)` | `PoppyVerification`. Verified: `{ active: true, clientId, clientName, userId, agentId, session: { id, sid, isNew, startedAt }, signedIn, account, version, extensions }`, where `account` is `null` or `{ sub, scope, scopes, aud, exp, tokenType }`. Refused: `{ active: false, error, errorDescription, scope, response: { status, headers, body } }` |
| `getSessionStatus(personalAgent, sid)` | `PoppySessionStatus`: `{ status: 'active' \| 'ended' \| 'unknown', userId, agentId, account, signedIn, lastSeenAt }` |
| `endSession(personalAgent, sid)` | `{ ended }`. `false` when the Session had ended before. Throws `LumoAuthNotFoundError` for an unknown Session |

The calls send the client ID and the client secret with HTTP Basic. The
application's allowed scopes must include `poppy:verify`. Every answer that is
not a verified result or a well-formed refusal throws.

| Function | Returns |
|---|---|
| `buildPoppyVerifyBody({ publicOrigin, method, target, headers }, options?)` | The JSON body of `verifyRequest`, built without I/O. `target` is the raw path of the request, with or without a query |
| `buildPoppyRelay(refusal)` | `{ status, headers, body }`: the response for the personal agent. `body` is JSON text or `null`. `headers` has `Content-Type: application/json` only when there is a body |
| `normalizePoppyPublicOrigin(publicOrigin)` | The public origin without trailing slashes. Throws `LumoAuthConfigError` when it is missing or not an absolute http(s) address |
| `poppySession(options)`, `relayPoppyRefusal(res, refusal)` | The Express middleware and its relay step, from `@lumoauth/express` |
| `withPoppySession(options, handler)`, `verifyPoppyRequest(request, options)`, `poppyRefusalResponse(refusal)` | The Next.js wrapper, the same check as a function, and the relay step, from `@lumoauth/nextjs/server` |

The AAuth API is listed in the
[agent package README](./packages/agent/README.md#exports).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| 401 on an ABAC, agent or JIT route with an `lmk_` API key | Organization API keys only work on the admin API, client registration and the authorization check family | Use a user access token for ABAC, or agent credentials for agent and JIT calls |
| 403 on `permissions.list()` with `requiredScopes` `['authz:read']` | The user token lacks `authz:read`; API keys can never hold it | Request `authz:read` at sign-in |
| 403 on an ABAC call | The user token lacks `abac:read` or `abac:write` | Request the scope at sign-in |
| `agents.me()` returns an empty `capabilities` list | A user token without `authz:read` | Request `authz:read`, or call with an agent credential |
| 403 `agent_token_required` from approvals | Approvals accept agent credentials only | Call them from `LumoAgent` |
| 403 `test_token_not_accepted` from approvals, or 401 on a JIT route | A portal test token only works on the read and ask endpoints | Use the agent's real credentials |
| `invalid_grant` from `delegation.exchange()` | The declared token type does not match the token, the subject is no longer active, or the subject is a JIT token | Declare the right type in `subjectTokenType`, and use an active user or agent token |
| `invalid_request` when the subject is a refresh token | A refresh token cannot be the subject of an on-behalf-of exchange | Exchange the access token instead |
| 401 from a resource server with a delegated token | The token's `aud` is the agent ID | Pass `resource` to `exchange()` |
| `LumoAuthApprovalNotDeliveredError` from `approvals.require()` | The user has no enrolled push device. With `reason` `email_fallback_sent`, the server emailed them a notice. With `no_enrolled_device`, the email failed too | Ask the user to enrol the LumoAuth app, then ask again |
| `LumoAuthValidationError` from `mcp.getToken()` | The server ID is not an https URL, for example `urn:mcp:…` | Pass the MCP server's URL, such as `https://mcp.example.com/mcp` |
| `LumoAuthPermissionDeniedError` from `mcp.authorizeTool()` | The token lacks `mcp:authorize`, or its client is not a tool authorizer of this MCP server | Request `mcp:authorize`, and add the client as a tool authorizer of the server |
| `LumoAuthNotFoundError` from `agents.authorizeMcpTool()` | The server ID is not an active registered MCP server. The Resource URI does not work here | Pass the `mcp_…` server ID |
| `LumoAuthConfigError` that names `poppy:verify` | The `poppy` namespace has no `clientId` or no `clientSecret` | Pass the credentials of a confidential application whose allowed scopes include `poppy:verify` |
| `LumoAuthPermissionDeniedError` from a `poppy` call | The application lacks the `poppy:verify` scope | Add the scope to the application's allowed scopes under **Applications** |
| Every personal agent gets `invalid_session` with "signed for another URL (htu)" | `publicOrigin` is not the address that personal agents call | Set `publicOrigin` to the public address, with the base path if your API has one |
| `LumoAuthRateLimitError` | Too many requests | Wait `retryAfter` seconds, then retry |
| `LumoAuthConfigError` mentioning `orgId` | An org-scoped namespace without `orgId` | Pass `orgId` to the constructor, or `customDomain` for an organization on its own domain |
| 404 on every call to an organization's own domain | The client was given the domain as `baseUrl`, so it sends `/orgs/{orgId}/…` paths, which a custom domain does not serve | Pass the domain as `customDomain` |
| `LumoAuthConfigError` mentioning `customDomain` | The value has a path, a query, a fragment or credentials, or it uses `http://` for a host that is not local | Pass the host name, such as `auth.acme.com` |
| 403 `INSUFFICIENT_PERMISSIONS` from a check with `userId` or `agentId` | The caller may not ask about other subjects | Give the API key the `authz:check` scope, or check with the subject's own token |
| 404 `SUBJECT_NOT_FOUND` from a check with `userId` | The id is not a LumoAuth user id in this organization | Pass the user's LumoAuth id (the `sub` claim), not your app's own id or an email |

## Versioning and compatibility

The `@lumoauth/*` packages share one version number and follow semantic
versioning. The npm page of each package shows the latest version (the
badges under [The packages](#the-packages) link to them), and the
[release notes](./release-notes) describe each release. The packages need
LumoAuth server API 1.0.0 or newer. The routes, error
classes and token types come from the shared
[SDK contract](https://github.com/LumoAuth/sdk-contract), so they match the
Python, Go, PHP, Java and .NET SDKs. Deprecated names (`LumoAuthAuthError`,
`AgentModule`, `lumo.agent`, `agents.requireApproval()`) still work and will
be removed in a later major version.

## Beyond these packages

- **An endpoint that these packages do not wrap.** Every REST endpoint,
  including the admin, SCIM and audit APIs, is in the generated clients in
  [`LumoAuth/api-clients`](https://github.com/LumoAuth/api-clients). For
  TypeScript that is `@lumoauth/api-client`. `@lumoauth/backend` exposes it,
  already configured, as `lumo.api`.
- **Other languages.** SDKs with the same namespaces and error classes exist
  for [Python](https://github.com/LumoAuth/sdk-python),
  [Go](https://github.com/LumoAuth/sdk-go) and
  [PHP](https://github.com/LumoAuth/sdk-php).
- **The contract.** The routes, errors, feature parity and the AAuth signing
  test vector are in
  [`LumoAuth/sdk-contract`](https://github.com/LumoAuth/sdk-contract). The
  conformance tests in `packages/shared/tests` read it.
- **Product docs.** See [docs.lumoauth.dev](https://docs.lumoauth.dev/), in
  particular the [SDK overview](https://docs.lumoauth.dev/developer/sdks/) and
  the quickstarts for [React](https://docs.lumoauth.dev/quickstarts/react/),
  [Next.js](https://docs.lumoauth.dev/quickstarts/nextjs/),
  [Node.js and Express](https://docs.lumoauth.dev/quickstarts/node/),
  [Vue](https://docs.lumoauth.dev/quickstarts/vue/) and
  [AI agents](https://docs.lumoauth.dev/quickstarts/ai-agent-security/).

The [`examples/nextjs`](./examples/nextjs/README.md) app is a Next.js 15
showcase. It uses every component and hook in `@lumoauth/react` and
`@lumoauth/nextjs` against a running LumoAuth server, and it is also the
fixture for the browser test suite. Start it with `npm run example`.

## Development

You need Node 20 or newer and npm 7 or newer, for workspaces. The repository
has one lockfile at the root.

```bash
npm install          # installs every workspace; local packages link to each other
npm run build        # builds all packages in dependency order
npm run typecheck    # tsc --noEmit in every package
npm test             # node --test in the packages that have suites
npm run test:guard   # the LumoAuth Guard against the real agent frameworks (downloads them)
npm run lint         # where a package defines one
npm run clean        # removes dist/ and node_modules everywhere
npm run example      # builds, then starts examples/nextjs on http://localhost:3100
```

**Build order matters.** A package reads the `.d.ts` files of the packages
that it depends on. So `@lumoauth/shared` must be built before
`@lumoauth/client`, which must be built before `@lumoauth/react`, and so on.
`npm run build` at the root already follows that order. To work on one
package, build its dependencies first, for example
`npm run build -w @lumoauth/shared -w @lumoauth/client`. Then run
`npm run dev -w @lumoauth/react` for a watch build.

**Workspace links.** In this workspace, a dependency on `@lumoauth/client`
in `packages/react` resolves to `packages/client` on disk, not to the
registry. A fresh clone builds without
any package being published.

**Tests.** `shared`, `client`, `backend`, `express`, `agent`, `react` and
`nextjs` have `node --test` suites, which run against the built `dist/`. The
`react` and `nextjs` suites also build one source file into `tests/.build`.
The adapters of the LumoAuth Guard have one more suite for each framework, in
`packages/agent/guard-tests`. `npm test` does not run them, because each suite installs a framework.
`npm run test:guard` installs each framework from its own lock file, then runs the suite and the
type check. `npm run test:guard -- langchain mastra` runs only the suites that you name. The
`langchain` and `mastra` suites need Node 22.15 or newer.
`create-lumo-agent` has a `node --test` suite that runs its CLI and compares its template with the
starter of the examples repository. The chat route of the template runs in the `ai-sdk` suite of
`npm run test:guard`.
The browser test suite also covers `react`. Two suites in `packages/shared/tests` compare the
SDK with its sources of truth. Each one skips with a message when its source
is missing:

| Suite | Compares `ROUTES` with | Looks for |
|---|---|---|
| `route-drift.test.mjs` | the server's OpenAPI spec | `../server/openapi.json`, then `../api-clients/openapi.json`, next to this repo |
| `contract.test.mjs` | the shared SDK contract | `../sdk-contract` next to this repo, or the path in `LUMO_SDK_CONTRACT` |

A third suite, `poppy-verification.test.mjs`, runs every case of
`vectors/poppy-verification.json` from the same contract against the `poppy`
namespace. The `express` and `nextjs` suites run the refused cases and the
error cases of that file against their helpers. A fourth suite,
`custom-domain.test.mjs`, runs every route, derived address and option value
of `vectors/custom-domain.json`. Each package that builds addresses has its
own `custom-domain.test.mjs` too.

## Repository layout

```
sdk-js/
├── package.json              # workspace root: build / typecheck / test / example scripts
├── packages/
│   ├── shared/               # @lumoauth/shared      isomorphic core (internal)
│   ├── client/               # @lumoauth/client      browser SDK + session runtime
│   ├── backend/              # @lumoauth/backend     server SDK
│   ├── express/              # @lumoauth/express     Express middleware
│   ├── agent/                # @lumoauth/agent       LumoAgent + AAuth
│   ├── react/                # @lumoauth/react       components and hooks
│   ├── nextjs/               # @lumoauth/nextjs      App Router server auth + BFF
│   └── create-lumo-agent/    # create-lumo-agent     npx scaffolder (templates/ inside)
└── examples/
    └── nextjs/               # showcase app and browser-test fixture
```

Each package has the same shape: `src/` for TypeScript, `tests/` where
present, `tsup.config.ts` (which builds ESM, CJS and `.d.ts` into `dist/`),
and its own `README.md` and `LICENSE`.

## Releasing

All eight packages are published to npm with public access. The seven
`@lumoauth/*` packages are released together under one version, tagged
`js-v<version>`. `create-lumo-agent` has its own version. The step-by-step
procedure (checks, version bumps, publish order, registry checks and the
smoke test) is the "SDK 1" section of
[`playbooks/sdk-release.md`](https://github.com/LumoAuth/playbooks/blob/main/sdk-release.md)
in the `LumoAuth/playbooks` repo, checked out next to this repo as
`../playbooks`. The registry steps are in
[`sdk-publish-npm.md`](https://github.com/LumoAuth/playbooks/blob/main/sdk-publish-npm.md).

## License

The `@lumoauth/*` packages and `create-lumo-agent` are released under the [MIT License](./LICENSE).
Each package also carries the same `LICENSE` file in its own directory.
