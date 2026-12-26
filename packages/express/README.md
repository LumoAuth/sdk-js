# @lumoauth/express

[![npm](https://img.shields.io/npm/v/@lumoauth/express.svg)](https://www.npmjs.com/package/@lumoauth/express)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

`@lumoauth/express` adds LumoAuth sign-in to an Express app. One middleware adds three routes:
sign-in, callback and sign-out. It also puts the signed-in user on `req.user`. `requireAuth()`
then guards the routes that need a user. `poppySession()` guards the routes that personal agents
call. The package also re-exports the server client and the error classes from
[`@lumoauth/backend`](../backend/README.md), so an Express app needs only this one install.

It is part of the [LumoAuth JavaScript SDK](../../README.md).

## Contents

- [Is this the right package?](#is-this-the-right-package)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Core concepts](#core-concepts)
- [Configuration](#configuration)
- [Guides](#guides)
  - [How sign-in works](#how-sign-in-works)
  - [Guard routes with requireAuth()](#guard-routes-with-requireauth)
  - [Check access inside a handler](#check-access-inside-a-handler)
  - [Accept access tokens in an API](#accept-access-tokens-in-an-api)
  - [Run behind a proxy](#run-behind-a-proxy)
  - [Use a custom domain](#use-a-custom-domain)
  - [Verify requests from personal agents](#verify-requests-from-personal-agents)
- [Errors](#errors)
- [API reference](#api-reference)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Versioning and compatibility](#versioning-and-compatibility)
- [Related packages](#related-packages)
- [Licence](#licence)

## Is this the right package?

| You are running… | Use |
|---|---|
| Express 4.18+ with `express-session` | **This package** |
| Fastify, Hono, Koa or a plain Node service | [`@lumoauth/backend`](../backend/README.md) |
| Next.js | [`@lumoauth/nextjs`](../nextjs/README.md) |
| A browser app that calls your Express API | [`@lumoauth/react`](../react/README.md) or [`@lumoauth/client`](../client/README.md) in the browser |

## Requirements

- Node 20 or newer
- `express` 4.18 or newer and `express-session` 1.17 or newer (peer dependencies)
- A LumoAuth organization and an OAuth client. Register `<your origin>/auth/callback` as a
  redirect URI. A confidential client also needs its client secret.

## Install

```bash
npm install @lumoauth/express express-session
```

## Quick start

```ts
import express from 'express';
import session from 'express-session';
import { lumoAuthMiddleware, requireAuth } from '@lumoauth/express';

const app = express();

// 1. Mount sessions first. LumoAuth stores the sign-in state and the tokens in the session.
app.use(session({ secret: process.env.SESSION_SECRET!, resave: false, saveUninitialized: false }));

// 2. Mount LumoAuth once. This adds /auth/login, /auth/callback and /auth/logout,
//    and sets req.user on every request that has a signed-in session.
app.use(
  lumoAuthMiddleware({
    baseUrl: 'https://app.lumoauth.dev',             // EU region: https://eu.app.lumoauth.dev
    organization: 'acme-corp',
    clientId: process.env.LUMOAUTH_CLIENT_ID!,
    clientSecret: process.env.LUMOAUTH_CLIENT_SECRET, // leave out for a public client with PKCE
  }),
);

// 3. Guard the routes that need a signed-in user.
app.get('/dashboard', requireAuth(), (req, res) => {
  res.json({ hello: req.user!.email });
});

app.listen(3000);
```

Send users to `/auth/login` to sign in, and to `/auth/logout` to sign out.

## Core concepts

**The session is server-side.** The PKCE verifier, the `state` value and the tokens are stored in your
`express-session` store. They never appear in a URL or in browser storage. Use a production
session store, such as Redis, instead of the default memory store.

**`req.user` is the user's profile.** After sign-in, the middleware loads the user's profile from
the OIDC UserInfo endpoint. It stores the profile in the session and restores it on each request.

**Guards check the session, not LumoAuth.** `requireAuth()` checks that `req.user` exists and,
optionally, that the token was granted certain scopes. To check a permission, call LumoAuth
inside an `authorize` hook or the handler.

Credentials and scopes are explained in the [client README](../client/README.md#core-concepts).

## Configuration

`lumoAuthMiddleware(options)` takes these options:

| Option | Type | Default | Description |
|---|---|---|---|
| `baseUrl` | `string` | required unless `customDomain` is set | Root URL of LumoAuth |
| `organization` | `string` | required unless `customDomain` is set | Organization slug that owns the OAuth client |
| `customDomain` | `string` | none | The organization's own domain, for example `auth.acme.com`. It wins over `baseUrl`. See [Use a custom domain](#use-a-custom-domain). |
| `clientId` | `string` | required | OAuth client ID |
| `clientSecret` | `string` | none | Needed for a confidential client. A public client leaves it out and relies on PKCE. |
| `prefix` | `string` | `'/auth'` | Where the three routes are mounted |
| `postLoginRedirect` | `string` | `'/'` | Where to go after sign-in when there is no `return_to` |
| `postLogoutRedirect` | `string` | `'/'` | Where to go after sign-out. A path is resolved against the request's origin. Register the resulting absolute URL as a post-logout redirect URI on the OAuth client. See [Sign-out](#sign-out). |
| `autoRefresh` | `boolean` | `true` | Refresh the access token when it expires in less than 60 seconds |
| `endSessionOnLogout` | `boolean` | `true` | On sign-out, end the LumoAuth session too. `false` signs the person out of this app only. The app's tokens are revoked with both values. |
| `logoutAllowedOrigins` | `string[]` | none | Other origins whose pages may sign people out with a POST, for example `['https://portal.example.com']`. See [Sign-out](#sign-out). |
| `scope` | `string` | `'openid profile email'` | OAuth scopes to request. Add `authz:read` if the app lists the user's permissions, or `abac:read` for ABAC checks. The OAuth client must allow them. |
| `authorizationParams` | object or `(req) => object` | none | More parameters for the authorization request, such as `organization`, `login_hint` or `prompt`. See [Add parameters to the authorization request](#add-parameters-to-the-authorization-request). |
| `authorizationDetails` | list or `(req) => list` | none | RFC 9396 authorization details for each sign-in. See [Ask for authorization details](#ask-for-authorization-details). |
| `usePar` | `boolean` | `false` | Push the authorization request to LumoAuth first (RFC 9126). See [Push the authorization request (PAR)](#push-the-authorization-request-par). |
| `responseMode` | `'query'`, `'jwt'` or `'query.jwt'` | `'query'` | `'jwt'` asks for a signed authorization response (JARM). See [Ask for a signed response (JARM)](#ask-for-a-signed-response-jarm). |
| `clientAuth` | `ClientAuthentication` | none | How the application authenticates instead of `clientSecret`, for example `{ method: 'private_key_jwt', privateKey, kid }`. See [Run a FAPI 2 sign-in](#run-a-fapi-2-sign-in). |
| `requestObject` | `true` or `{ key, kid?, alg? }` | none | Sign each sign-in into a request object (JAR). `true` uses the key of `clientAuth`. |
| `dpop` | DPoP signer | none | Bind the session's tokens to a key (RFC 9449), for example `await WebCryptoDpopSigner.create(pem)`. |
| `fetch` | `typeof fetch` | global `fetch` | A custom `fetch`, for tests or a proxy |

`req.user` has this type, added to Express's `Request` for you:

```ts
interface SessionUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  [key: string]: unknown;   // any other UserInfo claim
}
```

## Guides

### How sign-in works

| Route | Method | What happens |
|---|---|---|
| `/auth/login` | GET | Builds an authorization URL with PKCE, saves the verifier and `state` in the session, and redirects to LumoAuth. Accepts `?return_to=/path`; only paths on your own site are accepted. |
| `/auth/callback` | GET | Checks `state` (and, with `responseMode: 'jwt'`, verifies the signed `response` first), exchanges the code for tokens, loads the profile, gives the session a new ID, saves the tokens and profile, and redirects to `return_to` |
| `/auth/logout` | GET or POST | Removes the LumoAuth data from the session, revokes the refresh token, and redirects through the LumoAuth end-session endpoint to `postLogoutRedirect`. A request from another site gets a confirmation page or `403` instead (see [Sign-out](#sign-out)) |
| any other path | any | Refreshes the access token when needed, restores `req.user` from the session, then calls `next()` |

The new session ID after sign-in prevents session fixation. The middleware waits for the session
store before it saves the tokens, so the tokens are only stored under the new ID. Data that your
app put on the session before sign-in does not carry over to the new session. If the store fails
at this step, nobody is signed in and the error goes to your Express error handler.

Sign-out gives the session a new ID and keeps your other session data. A request that is still
running at that moment does not sign the person in again. Call `req.session.destroy()` yourself if
you want to remove everything.

If `express-session` is not mounted first, every request fails with `500`
`session_middleware_missing`.

### Add parameters to the authorization request

`authorizationParams` adds parameters to the request that `/auth/login` sends to LumoAuth. Give
an object for values that never change, or a function that reads the request. A value of
`undefined` is left out.

```ts
app.use(
  lumoAuthMiddleware({
    baseUrl: 'https://app.lumoauth.dev',
    organization: 'acme-corp',
    clientId: process.env.LUMOAUTH_CLIENT_ID!,
    // /auth/login?org=globex signs the user in to the B2B organization "globex".
    authorizationParams: (req) => ({
      organization: typeof req.query.org === 'string' ? req.query.org : undefined,
    }),
  }),
);
```

A function also covers a step-up for one sign-in: an API answers `401` with
`insufficient_user_authentication` and names `acr_values` and `max_age` in its
`WWW-Authenticate` header. Send the user to `/auth/login` with a marker of your
own, and add the values only for that request:

```ts
authorizationParams: (req) =>
  req.query.step_up === '1'
    ? { acr_values: 'urn:lumoauth:acr:mfa', max_age: '300', resource: 'https://api.example.com' }
    : {},
// Then: res.redirect('/auth/login?step_up=1&return_to=/payouts');
```

`resource` makes the new access token one for that API (`aud`). Choose the
values on your server; do not copy them from the query string of
`/auth/login`, which any site can link to.

The middleware sets some parameters itself, and `authorizationParams` cannot name them:
`response_type`, `client_id`, `redirect_uri`, `scope` (use the `scope` option), `state`,
`code_challenge`, `code_challenge_method` and `response_mode` (use the `responseMode` option). An object that names one throws
`LumoAuthConfigError` when the middleware is created. A function that returns one makes
`/auth/login` pass a `LumoAuthConfigError` to your Express error handler.

### Ask for authorization details

A scope names a kind of access. Authorization details (RFC 9396) describe one action exactly,
for example the payment of one order. Give them as `authorizationDetails`: a list of
objects, each with a `type` that the application may request. A function of the request picks
them for each sign-in; `undefined` asks for none.

```ts
app.use(lumoAuthMiddleware({
  ...options,
  authorizationDetails: (req) =>
    req.session.orderId
      ? [{ type: 'payment_initiation', actions: ['initiate'], identifier: req.session.orderId }]
      : undefined,
}));

app.get('/checkout/done', requireAuth(), (req, res) => {
  res.json({ approved: req.lumoAuth?.authorizationDetails ?? [] });
});
```

The middleware sends the list as the `authorization_details` parameter, in the pushed request
with `usePar`, or as an array claim of the request object with `requestObject`. It checks only
that each object has a non-empty `type`: a list is checked when the middleware is created, the
result of a function on each sign-in (the error goes to your error handler). LumoAuth checks the
rest: it reads the common members of RFC 9396 (`actions`, `locations`, `datatypes`,
`identifier`, `privileges`). A refused list ends at the callback with `400`
`invalid_authorization_details`. The details that LumoAuth granted are kept with the session's tokens and shown as
`req.lumoAuth.authorizationDetails`. A refresh that returns none keeps them. As with
`authorizationParams`, build the details on your server, not from the query string of
`/auth/login`.

### Push the authorization request (PAR)

With `usePar: true`, `/auth/login` sends the parameters of the authorization request to LumoAuth
directly (RFC 9126 pushed authorization requests), with `clientSecret` when one is set. The
browser then goes to an authorization URL that carries only `client_id` and the `request_uri`
of the answer, so no parameter passes through the browser, and LumoAuth checks the request
before the person signs in. An application with "Require PAR" or a FAPI profile needs it.

```ts
app.use(lumoAuthMiddleware({ ...options, clientSecret: process.env.LUMOAUTH_CLIENT_SECRET, usePar: true }));
```

When LumoAuth refuses the push, for example for a wrong client secret
(`LumoAuthAuthenticationError`) or a callback address that is not registered
(`LumoAuthApiError` `invalid_request`), `/auth/login` passes the error to your Express error
handler and starts no sign-in.

### Ask for a signed response (JARM)

With `responseMode: 'jwt'` (or `'query.jwt'`), LumoAuth signs the authorization response with
the organization's key. The callback then gets one `response` parameter instead of `code` and
`state`. The middleware verifies it before it uses the code: the signature against the
organization's published keys, the issuer, the audience (`clientId`) and the expiry. A FAPI 2.0
Advanced application needs this, together with `usePar`.

```ts
app.use(lumoAuthMiddleware({ ...options, usePar: true, responseMode: 'jwt' }));
```

| Callback | Answer |
|---|---|
| A verified `response` with a code | Sign-in continues as usual |
| A verified `response` with an `error` | `400` with that `error` and `error_description` |
| A `code` without `response` (the signature was stripped), or no `response` | `400` `invalid_request`, nothing is exchanged |
| A `response` that does not verify | `400` `invalid_response`, nothing is exchanged |
| The organization's keys cannot be read | `503` `temporarily_unavailable` |

`'form_post.jwt'` and `'fragment.jwt'` are refused when the middleware is created: a form post
from LumoAuth carries no `SameSite=Lax` session cookie, and a fragment never reaches the server.

### Run a FAPI 2 sign-in

An application with the FAPI 2.0 Advanced profile signs its requests and receives signed
answers. The middleware does all of it:

```ts
import { lumoAuthMiddleware, WebCryptoDpopSigner } from '@lumoauth/express';

const dpop = await WebCryptoDpopSigner.create(process.env.LUMOAUTH_DPOP_PRIVATE_KEY!);

app.use(lumoAuthMiddleware({
  baseUrl: 'https://app.lumoauth.dev',
  organization: 'acme-corp',
  clientId: process.env.LUMOAUTH_CLIENT_ID!,
  clientAuth: { method: 'private_key_jwt', privateKey: process.env.CLIENT_PRIVATE_KEY!, kid: 'ledger-web-2026-11' },
  requestObject: true,   // sign each sign-in with the same key
  usePar: true,
  responseMode: 'jwt',
  dpop,
}));
```

| Step | What the middleware sends |
|---|---|
| `/auth/login` | A pushed request that holds only the signed request object, a new client assertion and a DPoP proof. The browser goes to a URL with `client_id` and `request_uri` only |
| `/auth/callback` | The signed response is verified; the code exchange carries a new assertion and a proof. The tokens come back DPoP-bound; UserInfo gets a proof |
| A request with an expiring token | The refresh carries a new assertion and a proof |
| `/auth/logout` | The refresh token is revoked with a new assertion, then the LumoAuth session ends |

A `use_dpop_nonce` answer is retried once, with a new assertion. Register the public half of the
client key on the application. The keys may be PKCS#8 PEM, a private JWK or a Web Crypto key;
`DpopProofSigner` of `@lumoauth/agent` works as `dpop` too. Use the same DPoP key on every
instance and for as long as the sessions: the tokens are bound to it.

Your handlers call APIs with the session's token through `req.lumoAuth.fetch()`, which adds the
token and, for a DPoP-bound token, a new proof for every request. List the origin of your API in
`allowedOrigins`:

```ts
app.get('/ledger', requireAuth(), async (req, res) => {
  const answer = await req.lumoAuth!.fetch('https://api.example.com/ledger', {
    allowedOrigins: ['https://api.example.com'],
  });
  res.json(await answer.json());
});
```

Without the list, the token goes to LumoAuth only. A URL with another origin rejects with
`LumoAuthValidationError`, and nothing is sent. An entry is an exact origin without a path, with
`https`, or `http` for a loopback host.

These combinations throw `LumoAuthConfigError` when the middleware is created: `clientSecret`
next to `clientAuth`; a fixed assertion string (`clientAssertion: 'eyJ…'`) or a fixed attestation
pair, each of which works for one request only; `requestObject: true` without a `privateKey` in
`clientAuth`; a `dpop` without `createProof()`. For attestation-based authentication pass
`clientAuth: lumo.auth.clientAttestationAuth({ attestation, instanceKey })`, which makes a new
proof for every request.

### Guard routes with requireAuth()

```ts
import { requireAuth } from '@lumoauth/express';

// Any signed-in user
app.get('/profile', requireAuth(), handler);

// Scopes that the user's token must have
app.get('/billing', requireAuth({ scopes: ['billing:read'] }), handler);

// Your own check; only the boolean true lets the request through
app.get(
  '/admin',
  requireAuth({ authorize: (user) => user.email?.endsWith('@acme.com') ?? false }),
  handler,
);
```

| Option | Type | Description |
|---|---|---|
| `scopes` | `string[]` | Every scope must be in the token's granted `scope`. A missing scope answers `403` with `insufficient_scope`. |
| `authorize` | `(user, req) => boolean \| Promise<boolean>` | Your own check. Only the boolean `true` lets the request through. Every other value answers `403` with `forbidden`. When the check asks LumoAuth and gets no decision, the answer is `503` or `502` ([When LumoAuth gives no decision](#when-lumoauth-gives-no-decision)). Any other error goes to your error handler. |
| `unauthorizedStatus` | `number` | Replaces the status code. The defaults are `401` without a user and `403` for a failed check. |

Without a signed-in user, `requireAuth()` answers `401` with `{ "error": "unauthenticated" }`.

### Check access inside a handler

`LumoAuthBackend` is re-exported from [`@lumoauth/backend`](../backend/README.md). It calls
LumoAuth with a server credential.

```ts
import { LumoAuthBackend, lumoAuthErrorHandler } from '@lumoauth/express';

const lumo = new LumoAuthBackend({
  baseUrl: 'https://app.lumoauth.dev',
  orgId: 'acme-corp',
  secretKey: process.env.LUMOAUTH_API_KEY!,   // lmk_…, with the authz:check scope
});

app.post('/documents/:id', requireAuth(), async (req, res) => {
  // RBAC: does the signed-in user hold the permission?
  const mayEdit = await lumo.permissions.check('document.edit', undefined, { userId: req.user!.sub });
  if (!mayEdit) return res.status(403).json({ error: 'forbidden' });
  res.json(await saveDocument(req.params.id, req.body));
});

app.get('/documents/:id', requireAuth(), async (req, res) => {
  // ReBAC: is the signed-in user a viewer of this document?
  const allowed = await lumo.zanzibar.check({
    object: `document:${req.params.id}`,
    relation: 'viewer',
    subject: `user:${req.user!.sub}`,
  });
  if (!allowed) return res.status(403).json({ error: 'forbidden' });
  res.json(await loadDocument(req.params.id));
});

// After the routes: answers 503 or 502 when LumoAuth gave no decision.
app.use(lumoAuthErrorHandler());
```

A check that fails throws, so the handler stops before it reads or saves the document. Express 5
passes the error of an `async` handler to the error handler. In Express 4, call `next(err)` in a
`catch`, because Express 4 does not see a rejected promise.

`LumoAuthBackend` sends an organization API key (`lmk_…`) in the `X-API-Key` header. Checks run
as the credential's owner unless you name a subject. To ask about the signed-in user, pass
`{ userId: req.user.sub }` to a permission check, or `user:<sub>` as the subject of a Zanzibar
check. The `sub` claim is the user's LumoAuth id. A check about another subject needs the
`authz:check` scope on the key.

### When LumoAuth gives no decision

An SDK error has a `statusCode`, and Express copies the `statusCode` of an error into its answer.
Without an error handler, a refused API key would reach your user as a `401` of your app.
Install `lumoAuthErrorHandler()` after your routes and before your own error handler. It answers
every LumoAuth error by this table:

| What happened at LumoAuth | The caller gets |
|---|---|
| No connection, a timeout, a status 5xx or 429 | `503` `temporarily_unavailable`, with LumoAuth's `Retry-After` when it is a whole number of seconds |
| LumoAuth refused your API key or request, or its answer could not be read | `502` `server_error` |
| LumoAuth does not know the named subject (404), or an approval was refused | `403` `forbidden` |

Each answer carries `Cache-Control: no-store` and one error code. It never holds LumoAuth's text or
status. The reason goes to `console.warn` once, without a credential, or to the `logger` option.
A `LumoAuthConfigError`, and every error that is not LumoAuth's, goes on to the next error handler.

When your checks send the caller's own access token, pass `{ credential: 'caller' }`. A `401` from
LumoAuth then stays a `401`, and a `403` stays a `403`.

### Accept access tokens in an API

`requireAccessToken()` is for an API that other applications and agents call with a LumoAuth
access token. It needs no session and no cookie. Each token is verified in your process, against
the organization's keys.

```ts
import express from 'express';
import { requireAccessToken } from '@lumoauth/express';

const app = express();
app.use('/api', requireAccessToken({ audience: 'https://api.acme.com' }));

app.get('/api/orders', (req, res) => {
  res.json({ caller: req.principal!.sub, scopes: req.principal!.scopes });
});
```

`audience` is the Resource URI of your API: the value that a client sends as `resource` when it
asks for a token, and that the token carries in `aud`. You can set it with `LUMOAUTH_AUDIENCE`
in place of the option. The organization comes from `LUMOAUTH_ORG_ID` and `LUMOAUTH_URL`, or
from `LUMOAUTH_CUSTOM_DOMAIN`.

```bash
LUMOAUTH_ORG_ID=acme
LUMOAUTH_AUDIENCE=https://api.acme.com
```

The audience is required. Without it, `requireAccessToken()` throws `LumoAuthConfigError` when
the application starts. There is no default audience, and no option switches the check off: a
token that LumoAuth issued for another API is refused.

For each request the middleware checks that:

- the token is a signed JWT with the type `at+jwt` and an asymmetric algorithm, so an ID token
  and a transaction token are refused;
- the signature verifies with a key of the organization;
- `iss` is the organization's issuer and `aud` contains your audience;
- the token is not expired and is not a portal test token;
- a DPoP-bound token (`cnf.jkt`) comes with the `DPoP` scheme and a valid proof for this method
  and URL, not older than 60 seconds and not used before.

The middleware does not call UserInfo. UserInfo answers for a token of LumoAuth's own API and
says nothing about the audience of your API.

| Option | Default | Description |
|---|---|---|
| `audience` | `LUMOAUTH_AUDIENCE` | Required. The Resource URI of this API |
| `requiredScopes` | none | Scopes that every request must carry, all of them: a list or one space-separated string |
| `orgId` | `LUMOAUTH_ORG_ID` | The organization slug |
| `baseUrl` | `LUMOAUTH_URL`, then `https://app.lumoauth.dev` | The LumoAuth address |
| `customDomain` | `LUMOAUTH_CUSTOM_DOMAIN` | The organization's custom domain; the issuer is then the bare domain |
| `requireDpop` | `false` | Refuse every token that is not DPoP-bound |
| `publicOrigin` | the origin of the request | The address that clients use, for an API behind a proxy. The URL of a DPoP proof is compared with it |
| `resourceMetadata` | none | The URL of your protected resource metadata (RFC 9728), added to `WWW-Authenticate` |
| `replayCache` | in memory | A store for used DPoP proofs, for an API that runs in several processes |
| `dpopMaxAgeSeconds` | `60` | The oldest DPoP proof that is accepted, in seconds. At most 300; a higher value throws `LumoAuthConfigError` |

A request that passes has `req.principal`, built from the verified claims only:

| Member | Description |
|---|---|
| `sub` | The user's ID, or `agent_<agent id>` for an agent |
| `scopes`, `scope`, `hasScope(name)` | The scopes of the token |
| `clientId` | The client that the token was issued to |
| `isAgent`, `agentId` | Whether an agent calls, and its ID |
| `act` | The actor chain of a delegated token |
| `roles`, `capabilities`, `authorizationDetails` | Present when the token carries them |
| `dpopBound` | `true` when the token is bound to a key and the proof was verified |
| `claims` | Every verified claim |
| `token` | The raw access token, for calls that your API makes as the caller. `JSON.stringify` and `console.log` leave it out |

A refused request gets one of three answers. The body and the header name the error code and
nothing else, so a caller cannot learn which check failed.

| Status | When | Header |
|---|---|---|
| 401 | No token, or a token that is not accepted | `WWW-Authenticate: Bearer error="invalid_token"` (`DPoP` for a bound token) |
| 403 | The token lacks a required scope | `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"` |
| 503 | The organization's keys cannot be read | none; the body has `error: "temporarily_unavailable"` |

To require a scope on one route, add a second middleware for that route:

```ts
app.post('/api/orders', requireAccessToken({ audience: 'https://api.acme.com', requiredScopes: ['orders:write'] }), createOrder);
```

An opaque token is refused. The middleware has no token introspection.

### Run behind a proxy

The middleware builds the callback URL from the request's protocol and `Host` header. Behind a
load balancer or a reverse proxy, tell Express which proxies it may trust. Express then reads their
`X-Forwarded-*` headers, and the callback URL matches the one that you registered.

```ts
app.set('trust proxy', 1);                        // one proxy in front of the app
app.set('trust proxy', 'loopback, 10.0.0.0/8');   // or the addresses of your proxies
```

Do not set it to `true`. Express then believes these headers from every client, so anyone can
choose the host and the address that your app sees. Give the exact number of proxies, and make sure
that nobody can reach the app without them.

### Use a custom domain

An organization can serve LumoAuth on its own domain, for example `https://auth.acme.com`. Pass
the domain as `customDomain`, and leave out `baseUrl` and `organization`:

```ts
import express from 'express';
import session from 'express-session';
import { lumoAuthMiddleware, requireAuth } from '@lumoauth/express';

const app = express();
app.use(session({ secret: process.env.SESSION_SECRET!, resave: false, saveUninitialized: false }));
app.use(
  lumoAuthMiddleware({
    customDomain: 'auth.acme.com',
    clientId: process.env.LUMOAUTH_CLIENT_ID!,
    clientSecret: process.env.LUMOAUTH_CLIENT_SECRET,
  }),
);

app.get('/me', requireAuth(), (req, res) => res.json(req.user));
app.listen(3000);
```

- `/auth/login` redirects to `https://auth.acme.com/api/v1/oauth/authorize`. The token
  exchange, the token refresh and sign-out use the domain too.
- No address has the `/orgs/{organization}` segment, so `organization` is not needed. When you
  pass it too, the middleware never puts it in an address.
- The custom domain wins over `baseUrl`. The middleware sends no request to `baseUrl`.
- The issuer is the bare domain, `https://auth.acme.com`.
- The value is a host name or an `https://` origin. `http://` is accepted only for `localhost`,
  `127.0.0.1` and `[::1]`. A malformed value throws `LumoAuthConfigError` when the middleware is
  created.

`poppySession()` and `LumoAuthBackend` take the same `customDomain` option.

### Verify requests from personal agents

A personal agent that follows the [Personal Agent Protocol](https://personalagentprotocol.org)
sends the `Poppy-Session` header to your API. `poppySession()` asks LumoAuth who the request is
from and puts the answer on `req.poppy`. It needs no `express-session` and no `lumoAuthMiddleware()`.

The middleware authenticates as a confidential application of your organization. That
application's allowed scopes must include **`poppy:verify`**. Add the scope under
**Applications** in the portal.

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

| Option | Type | Default | Description |
|---|---|---|---|
| `publicOrigin` | `string` | required | The address that personal agents call, for example `https://shop.example.com`. It may carry a base path. |
| `requiredScope` | `string \| string[]` | none | The scopes that the route needs |
| `resource` | `string` | none | The resource identifier of your service, when it takes only tokens issued for it |
| `allowReplay` | `boolean` | `false` | `true` accepts a Session JWT that was verified before |
| `onError` | `(err, req) => void` | one `console.error` line | Called when a request could not be verified, before the personal agent gets `503`. `err.cause` is the SDK error |
| `baseUrl`, `organization`, `clientId`, `clientSecret` | `string` | required without `lumo` | The LumoAuth host, the organization slug, and the credentials of the application that holds `poppy:verify` |
| `customDomain` | `string` | none | The organization's own domain. It replaces `baseUrl` and `organization`. |
| `lumo` | `LumoAuthBackend` | none | A server client that is configured with `clientId` and `clientSecret`. It replaces the four options above. |
| `fetch` | `typeof fetch` | global `fetch` | A custom `fetch`, for tests or a proxy |

`poppySession()` throws `LumoAuthConfigError` when `publicOrigin` or the credentials are missing.
It throws when the middleware is created, not at the first request.

**`publicOrigin` comes from configuration.** A Session JWT names the address that the personal
agent called. Behind a proxy, a request reaches your server with another host, and a `Host`
header is whatever the caller sent. So the middleware never reads the `Host` header or the
`X-Forwarded-*` headers. It
builds the URL from `publicOrigin` and `req.originalUrl`, without the query. A route inside a
router mounted at `/api` therefore sends `/api/...`, as the personal agent called it.

**What leaves your server.** The middleware sends the method, the URL and five headers to
LumoAuth: `Poppy-Session`, `Poppy-Version`, `Poppy-Extensions`, `Authorization` and `DPoP`. It
sends no cookie and no other header, and it does not read the request body.

**The three outcomes.**

- **Verified.** `req.poppy` holds the result, and the next handler runs. `req.poppy.clientId` is
  the personal agent, `req.poppy.session.id` is the Session, and `req.poppy.account` is `null`
  for a signed-out request. Find account data with `req.poppy.account.sub`, never with `userId`.
- **Refused.** LumoAuth returns the exact response for the personal agent. The middleware relays
  its status, its headers and its body unchanged, and the next handler does not run.
- **Not verified.** LumoAuth could not be reached, or it rejected your own application (401,
  403, 404 or 429; a 404 while the Personal Agent Protocol is switched off for the
  organization). Such an answer is about your service, so the middleware never relays it. The
  personal agent gets `503` with `{"error":"temporarily_unavailable"}`, and the next handler does
  not run. The `onError(err, req)` option gets a `LumoAuthError` with a fixed message and no
  status; the SDK error is `err.cause`. Without `onError`, the middleware writes one
  `console.error` line that names the cause.

A configuration error found at the first request (for example a `lumo` without client
credentials) and any other error go to `next(err)`, so your error handler sees them.

To verify a request yourself, call `lumo.poppy.verifyRequest()` and relay a refusal with
`relayPoppyRefusal()`:

```ts
import { LumoAuthBackend, relayPoppyRefusal } from '@lumoauth/express';

const lumo = new LumoAuthBackend({
  baseUrl: 'https://app.lumoauth.dev',
  secretKey: process.env.LUMOAUTH_API_KEY!,
  orgId: 'acme-corp',
  clientId: process.env.SHOP_API_CLIENT_ID,
  clientSecret: process.env.SHOP_API_CLIENT_SECRET,
});

app.post('/api/orders/:id/return', async (req, res, next) => {
  let result;
  try {
    result = await lumo.poppy.verifyRequest(
      {
        method: req.method,
        url: process.env.PUBLIC_ORIGIN + req.originalUrl, // the query is dropped
        headers: req.headers, // only the protocol's headers are sent on
      },
      { requiredScope: 'orders:write' },
    );
  } catch (err) {
    // About this service, not about the personal agent: answer 500.
    next(new Error('Session verification failed', { cause: err }));
    return;
  }
  if (!result.active) {
    relayPoppyRefusal(res, result);
    return;
  }
  res.json({ returned: req.params.id, account: result.account!.sub });
});
```

Do not pass the SDK error to `next()` as it is. Its `statusCode` is LumoAuth's answer to your
application, and Express's default error handler would send that status to the personal agent.

The same client looks up and ends Sessions:

```ts
// `verified` is the result of a verified request, for example `req.poppy`.
const status = await lumo.poppy.getSessionStatus(verified.clientId, verified.session.sid);
// { status: 'active' | 'ended' | 'unknown', userId, agentId, account, signedIn, lastSeenAt }

const { ended } = await lumo.poppy.endSession(verified.clientId, verified.session.sid);
```

The [workspace guide](../../README.md#verify-requests-from-personal-agents) describes the
namespace, and the guide to
[Session verification](https://docs.lumoauth.dev/agents/personal-agent-protocol-verify)
lists every check and every refusal.

## Errors

The sign-in routes answer with JSON errors:

| Status | `error` | Cause |
|---|---|---|
| 500 | `session_middleware_missing` | `express-session` is not mounted before this middleware. |
| 400 | `invalid_request` | The callback has no `code` or `state`, or no sign-in is in progress. |
| 400 | `invalid_state` | The `state` does not match the saved value. |
| 400 | the provider's error | LumoAuth returned an error to the callback, such as `access_denied`. |
| 400 | `invalid_grant` | LumoAuth refused the code. The person starts the sign-in again. |
| 502 | `server_error` | LumoAuth refused your client credential or request, or its answer could not be read. |
| 503 | `temporarily_unavailable` | LumoAuth could not answer. |

`LumoAuthBackend` throws the SDK error classes, which this package re-exports:
`LumoAuthError`, `LumoAuthApiError`, `LumoAuthAuthenticationError`,
`LumoAuthPermissionDeniedError` (with `requiredScopes`), `LumoAuthNotFoundError`,
`LumoAuthRateLimitError` (with `retryAfter`), `LumoAuthValidationError`, `LumoAuthConfigError`,
`LumoAuthNetworkError`, `LumoAuthApprovalDeniedError`, `LumoAuthApprovalTimeoutError` and
`LumoAuthBudgetExceededError`. The [client README](../client/README.md#errors) describes them.

Do not copy `err.statusCode` into your answer: it is LumoAuth's answer to your application, not to
your user. `lumoAuthErrorHandler()` writes the right one
([When LumoAuth gives no decision](#when-lumoauth-gives-no-decision)).

## API reference

| Export | Description |
|---|---|
| `lumoAuthMiddleware(options)` | Adds the sign-in routes and restores `req.user` |
| `requireAuth(options?)` | Guard that needs a signed-in user, with optional scope and custom checks |
| `lumoAuthErrorHandler(options?)` | Error handler that answers LumoAuth errors with `503`, `502` or `403`. See [When LumoAuth gives no decision](#when-lumoauth-gives-no-decision) |
| `requireAccessToken(options?)` | Bearer authentication for an API: verifies LumoAuth access tokens locally and sets `req.principal`. See [Accept access tokens in an API](#accept-access-tokens-in-an-api) |
| `poppySession(options)` | Guard for routes that personal agents call. Sets `req.poppy` on a verified request and relays a refusal |
| `relayPoppyRefusal(res, refusal)` | Writes the status, headers and body of a refusal to an Express or `node:http` response |
| `LumoAuthBackend` | The server client from `@lumoauth/backend` |
| `PoppyModule`, `buildPoppyVerifyBody()`, `buildPoppyRelay()` | The `poppy` namespace and its two pure functions, from `@lumoauth/backend` |
| Error classes | The SDK error classes, listed in [Errors](#errors) |
| Types | `LumoAuthMiddlewareOptions`, `AuthorizationParams`, `AuthorizationDetail`, `RequireAuthOptions`, `SessionUser`, `LumoAuthRequestHandler`, `LumoAuthBackendConfig`, `PoppySessionOptions`, `PoppyVerifier`, `PoppyVerification`, `PoppyVerified`, `PoppyRefused`, `PoppySession`, `PoppyAccount`, `PoppySessionStatus`, `PoppyEndSessionResult`, `PoppyVerifyOptions`, `PoppyModuleConfig` |

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `500 session_middleware_missing` | `express-session` is mounted after LumoAuth, or not at all. | Mount it first. |
| The callback answers `400 invalid_state` | The session was lost between sign-in and callback. This happens with a new memory store after a restart, a cookie that the browser did not send back, or several servers without a shared store. | Use a shared session store. Check the session cookie's `secure` and `sameSite` settings. |
| LumoAuth rejects the redirect URI | The callback URL that was built does not match a registered one. This is common behind a proxy. | Set `trust proxy` to the number or the addresses of your proxies, as in [Run behind a proxy](#run-behind-a-proxy), and register the exact URL. |
| `/auth/logout` shows "Do you want to sign out?" | The request came from another site, or the browser sent no `Sec-Fetch-Site` header. | Link to `/auth/logout` from your own pages, or let the person click the button. |
| A sign-out POST answers `403 forbidden` | Its `Origin` is not your app's origin. Behind a proxy, the app may see another origin than the browser. | Set `trust proxy`. For another origin of yours, add it to `logoutAllowedOrigins`. |
| After sign-out, the user stays on LumoAuth's "signed out" page | The post-logout address is not registered on the OAuth client. | Register the absolute address, for example `https://app.example.com/` for `postLogoutRedirect: '/'`. |
| `403 insufficient_scope` from `requireAuth({ scopes })` | The token was not granted that scope. | Add the scope to the middleware's `scope` option, allow it on the client, and sign in again. |
| `LumoAuthBackend` calls fail with `401` while using an `lmk_…` key | Organization API keys only work on the admin API, client registration and the authorization checks. ABAC, agent and JIT routes reject them. | Use the key for permission and Zanzibar checks only. |
| A permission check in a handler answers for the wrong user | No subject was named, so the check answered for the credential's owner. | Pass `{ userId: req.user.sub }` as the third argument. |
| A check with `userId` gets `403` `INSUFFICIENT_PERMISSIONS` | The key lacks the `authz:check` scope. | Add the scope to the key. |
| A route behind `poppySession()` answers `503` for every request | The middleware could not verify. The log line (or `err.cause` in `onError`) names the reason: a wrong client secret, a missing `poppy:verify` scope, or the protocol switched off for the organization (404). | Fix the application's credentials or scopes, or switch the protocol on. |
| Every personal agent gets `invalid_session` with "signed for another URL (htu)" | `publicOrigin` is not the address that personal agents call. | Set `publicOrigin` to the public address, with the base path if a proxy adds one. |

### Token refresh

Before a request reaches your handlers, the middleware checks the stored access token. When it
expires in less than 60 seconds and a refresh token is stored, the middleware gets a new one
with the `refresh_token` grant. It saves the new tokens in the session. If the server sends no
new refresh token, the old one is kept. Parallel requests on one session share a single refresh.

When LumoAuth refuses the refresh token, the middleware removes `user` and the tokens from the
session. The request then counts as signed out, so `requireAuth()` answers `401`.

Any other failure leaves the session as it is. A request goes on while the stored access token is
valid. After that, `requireAuth()` answers `503` when LumoAuth could not answer. It answers `502`
when LumoAuth refused your client secret or sent an answer that could not be read. The reason is in
the log.

Set `autoRefresh: false` to turn the refresh off.

### Sign-out

`/auth/logout` clears the LumoAuth data from the session. Then it does two more things:

1. It revokes the refresh token (RFC 7009). This also revokes the access tokens issued with it.
   Errors are ignored, so sign-out always completes.
2. It redirects to the LumoAuth end-session endpoint with `id_token_hint` and
   `post_logout_redirect_uri`. LumoAuth ends its own session and sends the user back to
   `postLogoutRedirect`.

The end-session step needs an absolute address. A path such as `/` is resolved against the
request's origin, the same origin that the callback address uses: `postLogoutRedirect: '/'` on
`https://app.example.com` sends `https://app.example.com/`. Register that exact address as a
post-logout redirect URI on the OAuth client. LumoAuth sends the user back only to a registered
address; for any other, it ends its session and shows its own "signed out" page. Behind a proxy,
set `app.set('trust proxy', …)` so that the origin comes from `X-Forwarded-Proto` and
`X-Forwarded-Host`, as Express does for `req.protocol` and `req.host`.

Set `endSessionOnLogout: false` to sign the person out of this app only. The route then skips
the second step: the LumoAuth session stays, and the next sign-in needs no password. The
refresh token is still revoked. A path stays a local redirect.

The app holds the ID token, so `/auth/logout` ends the LumoAuth session without asking. To keep
another site from signing people out with a link or a hidden form, the route looks at what the
browser reports:

| Request | Answer |
|---|---|
| GET with `Sec-Fetch-Site: same-origin` (a link on your own pages) or `none` (an address typed in, a bookmark) | Signs out at once |
| Any other GET: `cross-site`, `same-site`, or no `Sec-Fetch-Site` header | A small page, "Do you want to sign out?", with a button that POSTs to `/auth/logout`. Nothing changes until the person clicks |
| POST whose `Origin` is your app's origin, or with no `Origin` (or `Origin: null`) and `Sec-Fetch-Site: same-origin` | Signs out |
| Any other POST | `403` `forbidden` |

The page is never cached and cannot be framed. A sign-out link or form on your own pages works as
before. Your app's origin is the one that the callback address uses, so behind a proxy set
`trust proxy` (see [Run behind a proxy](#run-behind-a-proxy)). If pages on another origin of yours
must sign people out, list it in `logoutAllowedOrigins`: a POST from there signs out. A link from
there still shows the page, because a browser sends no `Origin` with a link.

## Limitations

- There is no session endpoint for `cookieStorageAdapter` from `@lumoauth/client`. If a browser
  app needs the token, add a same-origin route that returns `{ accessToken, expiresAt }` from
  the session (never the refresh token or the ID token), and point the adapter's
  `logoutEndpoint` at `/auth/logout`.

## Versioning and compatibility

This package follows semantic versioning. Its [npm page](https://www.npmjs.com/package/@lumoauth/express)
shows the latest version, and the [release notes](../../release-notes) describe each release.
It needs LumoAuth server API 1.0.0 or newer, Express 4.18 or newer, and `express-session` 1.17
or newer.

## Related packages

| Package | Relationship |
|---|---|
| [`@lumoauth/backend`](../backend/README.md) | The server client that this package re-exports |
| [`@lumoauth/client`](../client/README.md) | Checks as a user, from a browser or a server |
| [`@lumoauth/react`](../react/README.md) | Browser components and hooks |
| [`@lumoauth/nextjs`](../nextjs/README.md) | The same job for Next.js, including token refresh and a session endpoint |
| [Workspace README](../../README.md) | How the packages fit together |

More: [Node.js and Express quickstart](https://docs.lumoauth.dev/quickstarts/node/) and the
[SDK overview](https://docs.lumoauth.dev/developer/sdks/).

## Licence

[MIT](./LICENSE)
