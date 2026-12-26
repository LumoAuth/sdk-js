# @lumoauth/client

[![npm](https://img.shields.io/npm/v/@lumoauth/client.svg)](https://www.npmjs.com/package/@lumoauth/client)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

`@lumoauth/client` is the LumoAuth SDK for code that runs in the browser, or anywhere else that
holds a **user's** access token. It gives you one `LumoAuth` client for four jobs:

- checking permissions (RBAC), relationships (Zanzibar) and attribute policies (ABAC);
- signing users in with OAuth 2.0 and PKCE;
- keeping the session alive, with token refresh and sync across browser tabs;
- storing tokens in the place that you choose.

It works with any framework, or with none. It is part of the
[LumoAuth JavaScript SDK](../../README.md).

## Contents

- [Is this the right package?](#is-this-the-right-package)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Core concepts](#core-concepts)
  - [Credentials](#credentials)
  - [Scopes](#scopes)
- [Configuration](#configuration)
- [Use a custom domain](#use-a-custom-domain)
- [Guides](#guides)
  - [Check permissions (RBAC)](#check-permissions-rbac)
  - [Check relationships (Zanzibar)](#check-relationships-zanzibar)
  - [Evaluate attribute policies (ABAC)](#evaluate-attribute-policies-abac)
  - [Sign users in (OAuth 2.0 and PKCE)](#sign-users-in-oauth-20-and-pkce)
  - [Sign in on a device without a browser](#sign-in-on-a-device-without-a-browser)
  - [Passwordless, email-first and embedded sign-in](#passwordless-email-first-and-embedded-sign-in)
  - [Keep the session alive](#keep-the-session-alive)
  - [Choose where tokens are stored](#choose-where-tokens-are-stored)
  - [Read an agent's identity and poll an approval](#read-an-agents-identity-and-poll-an-approval)
  - [Use it from other frameworks](#use-it-from-other-frameworks)
- [Caching](#caching)
- [Errors](#errors)
- [API reference](#api-reference)
- [Troubleshooting](#troubleshooting)
- [Versioning and compatibility](#versioning-and-compatibility)
- [Related packages](#related-packages)
- [Licence](#licence)

## Is this the right package?

| You are building… | Use |
|---|---|
| A React app | [`@lumoauth/react`](../react/README.md). It wraps this package in a provider, components and hooks. |
| A Next.js App Router app | [`@lumoauth/nextjs`](../nextjs/README.md) |
| A browser app in Vue, Svelte, Angular, Solid or plain JavaScript | **This package** |
| A Node API that receives the user's bearer token and checks permissions as that user | **This package** |
| Server code that holds an organization API key (`lmk_…`) | [`@lumoauth/backend`](../backend/README.md). This package rejects API keys in the browser. |
| An AI agent | [`@lumoauth/agent`](../agent/README.md) |

## Requirements

- A runtime with `fetch` and Web Crypto: every current browser, Node 20 or newer, Deno or Bun.
- TypeScript 5 or newer is recommended. It is not required.
- A LumoAuth organization and an OAuth client. For browser apps, use a **public** client with PKCE.

## Install

```bash
npm install @lumoauth/client
# or
pnpm add @lumoauth/client
yarn add @lumoauth/client
```

This package re-exports all of `@lumoauth/shared`, so you need only one install.

## Quick start

Check a permission for the signed-in user:

```ts
import { LumoAuth } from '@lumoauth/client';

const client = new LumoAuth({
  baseUrl: 'https://app.lumoauth.dev',   // EU region: https://eu.app.lumoauth.dev
  orgId: 'acme-corp',
  token: () => getAccessToken(),         // returns the user's current access token
});

if (await client.permissions.check('document.edit')) {
  showEditButton();
}
```

`getAccessToken()` is your own function. If you do not have a token yet, see
[Sign users in](#sign-users-in-oauth-20-and-pkce).

This package is for users, not agents. For an agent, start with
[`@lumoauth/agent`](../agent/README.md).

## Core concepts

**Organization.** Every LumoAuth organization has a slug, such as `acme-corp`. Pass it as `orgId`.
The ABAC, agent, approval and sign-in calls need it. Permission and Zanzibar checks do not,
because LumoAuth reads the organization from the token.

**Base URL.** Use `https://app.lumoauth.dev`, or `https://eu.app.lumoauth.dev` for the EU region.
Pass the root URL, not an `/orgs/…` path. An organization on its own domain passes
`customDomain` instead: see [Use a custom domain](#use-a-custom-domain).

### Credentials

LumoAuth accepts three kinds of credential. This package uses only the first.

| Credential | How it is sent | What it may call |
|---|---|---|
| A user access token | `Authorization: Bearer` | The calls in this package, as that user. Some calls also need a scope (see below). |
| An organization API key (`lmk_…`) | `X-API-Key` | The admin API, client registration and the permission-check routes. Never in a browser. |
| An agent credential | `Authorization: Bearer` | Agent, JIT and approval routes, governed by the agent's capabilities |

If you pass a static `lmk_…` string as `token` in a browser, the constructor throws a
`LumoAuthConfigError`. A key in a browser bundle is readable by every user of the app, and it
acts for the whole organization. Move that code to the server and use
[`@lumoauth/backend`](../backend/README.md).

### Scopes

Some calls need an OAuth scope on the user's access token. You request scopes when the user
signs in, and the OAuth client must allow them.

| Call | Scope that the user access token needs |
|---|---|
| `permissions.list()`, `permissions.listSlugs()` | `authz:read` |
| `abac.check`, `abac.isAllowed`, `abac.checkBulk`, `abac.getMyAttributes`, `abac.getResourceAttributes`, `abac.getAttributeDefinitions` | `abac:read` |
| `abac.setUserAttribute`, `abac.setResourceAttribute` | `abac:write` |
| `agents.register` | `admin:agents:write`. Organization API keys cannot register agents. |
| `permissions.check*`, `zanzibar.check` and `expand`, `agents.ask`, `agents.me`, `auth.getUserInfo` | none |

The blanket `admin` scope satisfies all of them. A Zanzibar check about a subject other than
the caller needs `authz:check`.

When a scope is missing, LumoAuth answers `403`. The SDK throws a
`LumoAuthPermissionDeniedError`, and its `requiredScopes` lists the scopes that the token lacks.
To request a scope, add it to `scope` when you build the authorization URL:

```ts
await client.auth.buildAuthorizationUrl({
  redirectUri: 'https://myapp.example.com/auth/callback',
  scope: 'openid profile email authz:read abac:read',
});
```

## Configuration

`new LumoAuth(config)` accepts these options:

| Option | Type | Default | Description |
|---|---|---|---|
| `baseUrl` | `string` | required unless `customDomain` is set | Root URL of LumoAuth |
| `customDomain` | `string` | none | The organization's own domain, for example `auth.acme.com`. It wins over `baseUrl`. |
| `token` | `string \| () => string \| Promise<string>` | none | The user's access token. A function is called before each request, so it can return a fresh token. You can leave it out before the user signs in. |
| `orgId` | `string` | none | Organization slug. Needed for `auth`, `abac`, `agents` and `approvals`, unless `customDomain` is set. |
| `clientId` | `string` | none | OAuth client ID. Needed for `auth`. |
| `authStrategy` | `'pkce' \| 'password'` | `'pkce'` | PKCE is the flow for browsers. `'password'` is deprecated: LumoAuth does not offer the password grant. |
| `timeout` | `number` | `30000` | Request timeout in milliseconds |
| `cache` | `false \| { ttl: number; maxSize?: number }` | off | Keeps permission-check results in memory for `ttl` milliseconds, at most 60 000. See [Caching](#caching). |
| `headers` | `Record<string, string>` | none | Extra headers on every request |
| `fetch` | `typeof fetch` | global `fetch` | A custom `fetch`, for tests or older runtimes |

Ways to supply the token:

```ts
token: 'eyJhbGciOi…'                                   // static: tests and scripts
token: async () => (await getSession()).accessToken    // from your own session store
token: () => session.getToken().then((t) => t ?? '')   // from LumoAuthSession (see below)
```

## Use a custom domain

An organization can serve LumoAuth on its own domain, for example `https://auth.acme.com`. Pass
the domain as `customDomain`:

```ts
import { LumoAuth } from '@lumoauth/client';

const lumo = new LumoAuth({
  customDomain: 'auth.acme.com',
  clientId: 'your-client-id',
  token: () => session.getToken().then((t) => t ?? ''),
});

const { url } = await lumo.auth.buildAuthorizationUrl({ redirectUri: `${location.origin}/callback` });
// https://auth.acme.com/api/v1/oauth/authorize?…
```

- No address has the `/orgs/{orgId}` segment, so `orgId` is not needed. When you pass it too,
  the client never puts it in a path.
- The custom domain wins over `baseUrl`. The client sends no request to `baseUrl`.
- The issuer is the bare domain, `https://auth.acme.com`. The sign-in address, the token
  exchange and the sign-out address are on the domain.
- The value is a host name or an `https://` origin. `http://` is accepted only for `localhost`,
  `127.0.0.1` and `[::1]`. A value with a path, a query, a fragment or credentials throws
  `LumoAuthConfigError` in the constructor.

## Guides

### Check permissions (RBAC)

Use permission checks when access depends on the user's roles and groups. A permission is a slug
such as `document.edit`.

```ts
const canEdit = await client.permissions.check('document.edit');

// Optional context for ABAC policies: `resource_id` selects the resource whose stored
// attributes the policies read. Other keys count only when they are the slug of an
// environment attribute that your organization defined; anything else is ignored.
const canEditThis = await client.permissions.check('document.edit', { resource_id: 'doc-456' });

// Many permissions in one request
const { results } = await client.permissions.checkBulk(['document.edit', 'document.delete']);
deleteButton.hidden = !results['document.delete'];

// Any one of them, or all of them
const canOpen = await client.permissions.checkAny(['document.owner', 'document.editor']);
const canPublish = await client.permissions.checkAll(['document.edit', 'document.publish']);
```

`check`, `checkAny` and `checkAll` return a boolean. The `…Detailed` variants return the full
response from the server. These calls check the user whose token you passed. To check a
different user or an agent, pass `{ userId }` or `{ agentId }` as the third argument. That needs
the `authz:check` scope; see the
[workspace README](../../README.md#check-permissions-rbac).

To list every permission that the user holds, the token needs the `authz:read` scope:

```ts
const slugs = await client.permissions.listSlugs();   // Set<string>
if (slugs.has('settings.manage')) showSettingsNav();
```

Without `authz:read`, `list()` and `listSlugs()` throw a `LumoAuthPermissionDeniedError` whose
`requiredScopes` is `['authz:read']`.

### Check relationships (Zanzibar)

Use relationship checks for sharing, ownership and hierarchies. The question is: does this
subject have this relation to this object?

```ts
const canView = await client.zanzibar.check({
  object: 'document:q4-report',
  relation: 'viewer',
  subject: 'user:carol',
});

// A subject can also be a set, such as the members of a team
await client.zanzibar.check({
  object: 'document:api-docs',
  relation: 'viewer',
  subject: 'team:engineering#member',
});

// Shorthands for common relations: isViewer, isEditor, isOwner, isMember, isAdmin
await client.zanzibar.isOwner('folder:projects', 'user:alice');

// Who has a relation, as a tree of subjects and sets
const tree = await client.zanzibar.expand({ object: 'document:q4-report', relation: 'viewer' });
```

Objects are written `namespace:id`. Subjects are `namespace:id` or `namespace:id#relation`. A
check about the caller needs no scope. A check about someone else needs the `authz:check`
scope or permission.

### Evaluate attribute policies (ABAC)

Use ABAC when the answer depends on attributes of the user, the resource or the request, such
as a department, a classification or the time of day. ABAC calls need `orgId`. A user access
token needs `abac:read` for checks and reads, and `abac:write` for writes. Organization API keys
are not accepted on the ABAC routes.

```ts
const decision = await client.abac.check({
  resourceType: 'document',
  resourceId: 'doc-123',
  action: 'read',
  context: { channel: 'web' },   // environment attributes that policies can read
});
decision.allowed;           // boolean
decision.reason;            // the reason that the server gave, when there is one
decision.matchedPolicies;   // the policies that matched, when the server returns them

if (await client.abac.isAllowed('document', 'read', 'doc-123')) showDocument();

// Up to 100 checks in one request, with one context for all of them
const { results } = await client.abac.checkBulk({
  checks: [
    { resourceType: 'document', resourceId: 'doc-1', action: 'read' },
    { resourceType: 'document', resourceId: 'doc-2', action: 'write' },
  ],
  context: { channel: 'web' },
});
// results[i] → { index, resourceType, action, resourceId, allowed, reason, error? }
```

The SDK sends `context` as the ABAC environment of the request. Resource attributes come only
from the attributes that are stored for the resource. Set them with `setResourceAttribute()`.
A caller without the `policies.view` permission gets only `id` and `name` for each matched
policy.

LumoAuth fills in `ip`, `userAgent`, `requestMethod` and `requestPath` from the request that it
received. You cannot override them. If you pass a value under one of those names, LumoAuth keeps
it as `pep.<name>`. To forward the end user's IP address from your own server, send
`context: { pep: { ip } }` and write the policy against `pep.ip`.

Attribute calls:

```ts
const { attributes } = await client.abac.getMyAttributes(); // { user_id, attributes: { email, roles, department, … } }
await client.abac.setUserAttribute('user_42', 'department', 'finance');          // abac:write
await client.abac.getResourceAttributes('document', 'doc-123');
await client.abac.setResourceAttribute('document', 'doc-123', 'classification', 'internal');
await client.abac.getAttributeDefinitions('user');   // 'user', 'resource' or 'environment'; optional
```

Setting attributes also needs the `abac.manage` permission.

### Sign users in (OAuth 2.0 and PKCE)

`client.auth` runs the OAuth 2.0 authorization-code flow with PKCE. It needs `baseUrl`, `orgId`
and `clientId`. Register your callback URL as a redirect URI on the OAuth client. Also add your
app's origin to the client's allowed origins, because the browser calls the token endpoint
directly.

Most browser apps should use the [session runtime](#keep-the-session-alive), which does these
steps for you. The steps below show what it does.

```ts
const client = new LumoAuth({ baseUrl, orgId: 'acme-corp', clientId: 'your-client-id' });
const redirectUri = 'https://myapp.example.com/auth/callback';

// 1. Build the authorization URL. Save the verifier and state, then redirect.
const { url, codeVerifier, state } = await client.auth.buildAuthorizationUrl({
  redirectUri,
  scope: 'openid profile email',   // the default; add scopes such as authz:read here
});
sessionStorage.setItem('pkce', JSON.stringify({ codeVerifier, state }));
location.assign(url);

// 2. On the callback page, check that `state` matches, then exchange the code.
const params = new URLSearchParams(location.search);
const saved = JSON.parse(sessionStorage.getItem('pkce')!);
if (params.get('state') !== saved.state) throw new Error('state mismatch');

const tokens = await client.auth.exchangeCodeForTokens({
  code: params.get('code')!,
  codeVerifier: saved.codeVerifier,
  redirectUri,
});

// 3. Later
const profile = await client.auth.getUserInfo(tokens.access_token);
const fresh = await client.auth.refreshToken(tokens.refresh_token!);
await client.auth.revokeToken(fresh.refresh_token ?? tokens.refresh_token!);
```

`TokenResponse` has `access_token`, `token_type`, `expires_in`, and, when they are issued,
`refresh_token`, `id_token`, `scope` and `authorization_details`. LumoAuth rotates refresh tokens. Each refresh returns a
new refresh token, and the old one stops working, so always save the new one.

`buildAuthorizationUrl` also takes `extraParams`. For example, `{ provider: 'google' }` sends the
user straight to that social provider.

`authorizationDetails` asks the person to approve one action exactly (RFC 9396), for example the
payment of one order, beyond what a scope says. It is a list of objects, each with a `type` that
the application may request:

```ts
const { url, codeVerifier, state } = await client.auth.buildAuthorizationUrl({
  redirectUri: `${window.location.origin}/callback`,
  authorizationDetails: [{ type: 'payment_initiation', actions: ['initiate'], identifier: 'order-4711' }],
});
```

The SDK sends the list as the JSON string `authorization_details` (in the URL, or in the pushed
request with `usePar`). It checks only that each object has a non-empty `type`. LumoAuth checks
the rest: it reads the common members of RFC 9396 (`actions`, `locations`, `datatypes`,
`identifier`, `privileges`). The granted details come back as `authorization_details` in the token response.
`pushAuthorizationRequest()` and `deviceAuthorization()` take the same option.

With `usePar: true`, `buildAuthorizationUrl()` first pushes the parameters to LumoAuth (RFC 9126
pushed authorization requests). The URL then carries only `client_id` and the `request_uri` of
the answer, so the parameters never pass through the address bar, and LumoAuth checks them before
the person signs in. An application with "Require PAR" needs it. In the browser the request
names only the public client (`client_id`); a confidential application pushes from its server
with [`@lumoauth/backend`](../backend/README.md#push-the-authorization-request-par).

```ts
const { url, codeVerifier, state, requestUri, expiresIn } = await client.auth.buildAuthorizationUrl({
  redirectUri,
  usePar: true,
});
```

A signed authorization response (JARM) carries the result as one JWT. Ask for it with
`extraParams: { response_mode: 'jwt' }`; the callback then gets a `response` parameter. Verify it
before you use the code: `verifyAuthorizationResponse()` checks the signature against the
organization's published keys, the issuer, the audience (your client ID), the expiry and, when
you pass it, the `state`. It uses Web Crypto, so it works in the browser.

```ts
const response = new URLSearchParams(location.search).get('response')!;
const { code, error } = await client.auth.verifyAuthorizationResponse(response, { expectedState: saved.state });
```

A response that does not verify throws `LumoAuthValidationError`, whose `issues[0]` is
`{ code: 'invalid_authorization_response', reason }`. A signed error answer is returned as
`error` and `error_description`.

**An app instance with an attestation.** With attestation-based client authentication
(`attest_jwt_client_auth`), each installed copy of an app proves who it is with two headers
instead of a client secret: an attestation that your attester issued to the instance, and a proof
that the instance holds its key. `client.auth.clientAttestationAuth({ attestation, instanceKey })`
gives the client authentication for a call; it signs a new proof for every request (each proof
works once). The instance key can be a non-extractable Web Crypto key.

```ts
const clientAuth = client.auth.clientAttestationAuth({ attestation, instanceKey: keyPair.privateKey });
const tokens = await client.auth.exchangeCodeForTokens({ code, codeVerifier, redirectUri, clientAuth });
```

`clientAttestationHeaders()` returns the header pair itself. The proof has the header
`typ: oauth-client-attestation-pop+jwt` and the claims `iss` (the client ID), `aud` (the
organization's issuer), `iat`, `exp` (one minute by default, at most 10), `jti`, and `challenge`
when you pass one. The application needs attestation-based client authentication switched on,
with the attester's issuer and key set address.

`client.auth.pushAuthorizationRequest(params)` pushes parameters that you built yourself and
returns `{ requestUri, expiresIn }`. `client.auth.buildAuthorizationUrl({ requestUri })` then
gives the URL. The parameters may not contain `request_uri` or a client credential.

### Sign in on a device without a browser

A command-line tool, a TV app or an agent on a server has no browser to sign in with. The device
flow (RFC 8628) lets the person approve the device on another screen: the device shows a short
code, and the person enters it on LumoAuth's page on their phone or laptop.

The application needs the device code grant (`urn:ietf:params:oauth:grant-type:device_code`).

```ts
const client = new LumoAuth({ baseUrl, orgId: 'acme-corp', clientId: 'your-cli-client-id' });

const start = await client.auth.deviceAuthorization({ scope: 'openid profile offline_access' });
console.log(`Open ${start.verificationUri} and enter ${start.userCode}`);
// start.verificationUriComplete has the code filled in, for a link or a QR code.

try {
  const tokens = await client.auth.pollDeviceToken(start.deviceCode, start);
} catch (err) {
  if (err instanceof LumoAuthApprovalDeniedError) console.log('The sign-in was declined.');
  else if (err instanceof LumoAuthApprovalTimeoutError) console.log('The code expired. Start again.');
  else throw err;
}
```

`pollDeviceToken()` waits `interval` seconds (5 by default) before each request. It keeps polling
while the person has not answered, and it adds 5 seconds to the wait when the server answers
`slow_down`. It stops when `expiresIn` passes. Pass `signal` (an `AbortSignal`) to stop it
earlier: the promise then rejects with the signal's reason.

| Option | Of | Description |
|---|---|---|
| `scope` | `deviceAuthorization` | A space-separated string or a list. Without it the person grants `openid profile email`, as far as the application may have them |
| `resource` | `deviceAuthorization` | The address of the API that the tokens are for (RFC 8707). One value |
| `authorizationDetails` | `deviceAuthorization` | RFC 9396 authorization details for the person to approve: a list of objects with a `type` |
| `clientId` | both | Another client ID than the client's |
| `clientAuth` | both | How a confidential application authenticates. In a browser leave it out: a public client sends only `client_id`. On a server use `@lumoauth/backend`, which sends its client secret |
| `interval`, `expiresIn` | `pollDeviceToken` | The timings of the start answer. Pass the whole answer, as above |
| `signal` | `pollDeviceToken` | Stops the polling |

| Outcome | Result |
|---|---|
| The person approved | `TokenResponse` |
| The person declined | `LumoAuthApprovalDeniedError` |
| The code expired, or `expiresIn` passed | `LumoAuthApprovalTimeoutError` |
| Any other refusal | `LumoAuthApiError`, `code` is the server's `error`. A refused client (`invalid_client`) is `LumoAuthAuthenticationError`; an application without the device grant (`unauthorized_client`) is `LumoAuthPermissionDeniedError` |

### Passwordless, email-first and embedded sign-in

These calls let you build your own sign-in screen.

```ts
// Which sign-in methods does the organization offer?
const methods = await client.auth.checkEmailExists('ada@example.com');
// methods.passwordEnabled, methods.passkeyEnabled, methods.magicLinkEnabled
// methods.exists is true whenever the server answered. It does not say
// whether the address has an account.

// Email a one-time sign-in link. The answer is { sent: true } whether or not
// the account exists, so the response never reveals that.
await client.auth.requestMagicLink({ email: 'ada@example.com', returnTo: 'https://myapp.example.com/signed-in' });

// Sign in with a password on your own form
const result = await client.auth.loginWithPassword({ email, password });
if (result.status === 'complete') {
  // A LumoAuth session now exists. Start the PKCE redirect: LumoAuth issues a code
  // without showing its own login page.
} else if (result.status === 'mfa_required') {
  location.assign(result.challengeUrl!);
}
```

`checkEmailExists` names your application (`clientId`) and sends no cookie. From a browser, the
origin of your app must be one of the application's allowed origins. The answer holds the
sign-in methods of the organization and is the same for every address. A known address and a new
one cannot be told apart, so show the same next step to everyone. An unknown address fails at
that step in the same way as a wrong password. `hasPasskey` and `hasPushDevice` are always
`false`. Offer a passkey when `passkeyEnabled` is `true`.

`checkEmailExists` never throws. When the check is not available (a network failure, a rate
limit, or a refused request such as an origin that is not allowed), it returns an object in
which every flag is `false`, `exists` included. Your screen can then fall back to the hosted
login page.

`requestMagicLink` names your application (`clientId`) and sends no cookie. From a browser, the
origin of your app must be one of the application's allowed origins. The link opens a
confirmation page at LumoAuth. After the person confirms, they are signed in at LumoAuth and sent
to `returnTo`: a page of your app on an allowed origin or on the origin of a redirect URI, with at
most 1,024 characters. Start the PKCE redirect on that page. LumoAuth issues a code without
showing its own login page. The call throws a `LumoAuthApiError` when the server refuses the
request. `code` holds the reason: `magic_link_disabled`, `invalid_client`, `origin_not_allowed`,
`invalid_return_to`, `captcha_required`, `captcha_failed` or `rate_limited`. When the organization
protects sign-in link requests with a CAPTCHA, pass the token of the widget as `captchaToken`.

`loginWithPassword` returns one of these statuses: `complete`, `mfa_required`,
`invalid_credentials`, `blocked`, `inactive`, `rate_limited`, `invalid_request` or `error`. From
a browser, the call works only when your form is served from the same origin as LumoAuth's own
pages: the hosted domain, or your organization's custom domain. The endpoint sets the session
cookie, so LumoAuth answers no cross-origin request for it, and an allowed origin of your
application does not open it. From another origin the browser blocks the request and the status
is `error`. Use the hosted sign-in page or `requestMagicLink` there.

### Keep the session alive

`LumoAuthSession` manages a browser session without depending on a framework. It handles these
jobs:

- building the PKCE authorization URL;
- saving tokens in the storage that you choose;
- refreshing the access token 60 seconds before it expires;
- sharing the session across tabs, with one tab doing each refresh.

`@lumoauth/react` is built on it. A Vue or Svelte binding can use it in the same way.

```ts
import { LumoAuthSession, AuthModule, LumoAuth, localStorageAdapter } from '@lumoauth/client';

const auth = new AuthModule({ baseUrl, orgId: 'acme-corp', clientId: 'your-client-id' });

const session = new LumoAuthSession({
  auth,
  redirectUri: `${location.origin}/auth/callback`,
  scope: 'openid profile email',     // default
  storage: localStorageAdapter(),    // default: sessionStorage in a browser, memory on a server
  crossTab: true,                    // default
});

await session.hydrate();             // load saved tokens and schedule the next refresh

// Sign in
const { url, codeVerifier, state } = await session.buildAuthorizationUrl();
// …save codeVerifier and state, redirect to url, then on the callback page:
await session.adopt(await auth.exchangeCodeForTokens({ code, codeVerifier, redirectUri }));

// Use the session's token for API calls
const client = new LumoAuth({ baseUrl, orgId: 'acme-corp', token: () => session.getToken().then((t) => t ?? '') });

// React to changes
const unsubscribe = session.subscribe(() => render(session.getSnapshot()));

// Sign out: clear the tokens in every tab and revoke them
const { idToken } = await session.signOut();
location.assign(auth.buildEndSessionUrl({ idTokenHint: idToken ?? undefined, postLogoutRedirectUri: `${location.origin}/` }));
```

| Member | What it does |
|---|---|
| `hydrate()` | Loads saved tokens, sets the state and schedules a refresh |
| `getToken()` | Returns a valid access token. It refreshes first when the token expires within 30 seconds. Returns `null` when there is no session. |
| `refresh()` | Refreshes now. Callers that run at the same time share one request. |
| `adopt(tokenResponse)` | Stores tokens that you obtained elsewhere, such as from a code exchange |
| `buildAuthorizationUrl(extraParams?)` | Builds the PKCE URL with the session's redirect URI and scope |
| `signOut({ emit? })` | Drops the tokens, tells other tabs, and revokes the refresh token, which also ends the access tokens of the sign-in. Returns the dropped tokens. An error or a missing answer never keeps the user signed in. |
| `clearSession(error?, { broadcast?, emit? })` | Drops the tokens and tells other tabs. They stay valid at LumoAuth. |
| `subscribe(listener)` / `getSnapshot()` | Store interface; works with React's `useSyncExternalStore` |
| `getTokens()` | The stored tokens |
| `dispose()` | Stops timers and listeners |

`getSnapshot()` returns `{ status, isLoaded, isSignedIn, error, identity }`. `status` is `'loading'`,
`'authenticated'` or `'unauthenticated'`. `error` says why the last step failed, for example
`'refresh_failed'`. `identity` is a number that goes up when another person may have signed in, here
or in another tab. Load the profile again, and ask permission checks again, when it changes.

`signOut()` does not end the LumoAuth session of the browser. Send the browser to
`auth.buildEndSessionUrl()` for that, as in the example. Otherwise the next sign-in needs no
password. `@lumoauth/react` does both in `signOut()`. With the cookie adapter, your server revokes
the tokens: send the browser to its logout route instead.

### Choose where tokens are stored

Where tokens are stored is a security decision, so the SDK makes you choose it. This is what each
adapter promises:

| Adapter | Access token readable by injected script | Refresh token readable | Survives reload | Other tabs |
|---|---|---|---|---|
| `sessionStorageAdapter()` (browser default) | yes | yes | yes, per tab | get the tokens through the cross-tab channel |
| `localStorageAdapter()` | yes | yes | yes | share the stored tokens |
| `memoryStorageAdapter()` (server default) | only through the SDK in this tab | only through the SDK | no | never get the tokens; a sign-out still signs them out |
| `cookieStorageAdapter(options?)` | yes, from your server's session endpoint | **never** | yes | re-read the session endpoint |

**The cross-tab channel.** With `crossTab` on (the default), tabs talk over a `BroadcastChannel`,
which any script of your origin can listen to. It carries the tokens only for the two web-storage
adapters, whose tokens such a script can read anyway, and only those stores accept tokens from the
channel. For the memory and cookie adapters, and for your own adapters, it carries only "changed"
and "signed out" signals.

**The cookie adapter.** The refresh token and the ID token stay on your server, in an httpOnly
cookie. Your same-origin server owns the code exchange and the refresh, and it serves these
endpoints:

| Option | Default | What the endpoint does |
|---|---|---|
| `sessionEndpoint` | `/auth/session` | Returns `{ accessToken, expiresAt }` as JSON, read from the cookie. The browser hooks need the access token to call LumoAuth. When the token is about to expire, the browser reads the endpoint again: the server refreshes, the browser never does. A stale token never signs the tab out; only an answer without a token does, and the browser then sends no logout request of its own |
| `logoutEndpoint` | `/auth/logout` | Sign-out: the browser goes there (`GET`); the server revokes the tokens, clears the cookie and redirects through LumoAuth's end-session endpoint |

`createRouteHandler()` of `@lumoauth/nextjs` provides both endpoints (`/api/auth/session` and
`/api/auth/logout`), and `<LumoAuthNextProvider>` sets this adapter up for you. An app whose
browser code does not call LumoAuth can switch the session endpoint off there
(`sessionRoute: false`), so that no token reaches page scripts at all. `@lumoauth/express` has no
session endpoint.

To store tokens somewhere else, implement the `TokenStorage` interface: `name`, `get()`,
`set(tokens)`, `clear()`, and the optional members `subscribe(onExternalChange)`,
`serverManaged`, `signOutUrl`, `broadcastTokens` (only `true` when any script of your origin can
read the tokens anyway) and `survivesReload`.

### Read an agent's identity and poll an approval

This client includes two parts of the agent API that are safe in a browser:

```ts
// The caller's identity and capabilities
const me = await client.agents.me();
// For an agent credential, me.capabilities lists the agent's capability roles.
// A user access token without authz:read gets an empty list.

// Wait for a human approval that an agent created on the server
const result = await client.approvals.wait(approvalToken, { timeoutMs: 90_000 });
// result.status: 'approved' | 'denied' | 'expired' | 'pending'
```

`client.approvals` can only read approvals (`getStatus` and `wait`). An agent creates approvals
on the server with `@lumoauth/agent` or `@lumoauth/backend`.

### Use it from other frameworks

For React and Next.js, use [`@lumoauth/react`](../react/README.md) and
[`@lumoauth/nextjs`](../nextjs/README.md). For other frameworks, a small wrapper is enough.

<details>
<summary><strong>Vue 3</strong> (Composition API)</summary>

```ts
// composables/useLumoAuth.ts
import { inject, provide, ref, type InjectionKey } from 'vue';
import { LumoAuth } from '@lumoauth/client';

const LumoAuthKey: InjectionKey<LumoAuth> = Symbol('LumoAuth');

export function provideLumoAuth(baseUrl: string, getToken: () => Promise<string>) {
  const client = new LumoAuth({ baseUrl, token: getToken });
  provide(LumoAuthKey, client);
  return client;
}

export function useLumoAuth() {
  const client = inject(LumoAuthKey);
  if (!client) throw new Error('Call provideLumoAuth() in a parent component');
  return client;
}

export function usePermission(permission: string) {
  const client = useLumoAuth();
  const allowed = ref(false);
  const loading = ref(true);
  client.permissions.check(permission)
    .then((r) => { allowed.value = r; })
    .finally(() => { loading.value = false; });
  return { allowed, loading };
}
```

```vue
<script setup>
import { usePermission } from '@/composables/useLumoAuth';
const { allowed, loading } = usePermission('document.edit');
</script>

<template>
  <button v-if="allowed && !loading">Edit</button>
</template>
```

</details>

<details>
<summary><strong>Svelte</strong></summary>

```ts
// lib/lumoauth.ts
import { LumoAuth } from '@lumoauth/client';
import { writable } from 'svelte/store';
import { session } from './session'; // your LumoAuthSession, as shown above

export const lumoAuth = new LumoAuth({
  baseUrl: import.meta.env.VITE_LUMOAUTH_URL,
  token: async () => (await session.getToken()) ?? '',
});

export function createPermissionStore(permission: string) {
  const store = writable({ allowed: false, loading: true });
  lumoAuth.permissions.check(permission)
    .then((allowed) => store.set({ allowed, loading: false }))
    .catch(() => store.set({ allowed: false, loading: false }));
  return store;
}
```

```svelte
<script>
  import { createPermissionStore } from '$lib/lumoauth';
  const perm = createPermissionStore('document.edit');
</script>

{#if !$perm.loading && $perm.allowed}
  <button>Edit</button>
{/if}
```

</details>

<details>
<summary><strong>A Node API that checks permissions as the calling user</strong> (Express shown)</summary>

When your API receives the user's bearer token, you can run checks as that user. For checks that
use your organization's credential, or for admin calls, use
[`@lumoauth/backend`](../backend/README.md).

```ts
import express from 'express';
import { LumoAuth, lumoAuthFailureAnswer } from '@lumoauth/client';

const app = express();

app.use((req, res, next) => {
  const token = req.headers.authorization?.replace(/^Bearer /, '');
  if (!token) return res.status(401).json({ error: 'missing token' });
  req.lumoAuth = new LumoAuth({ baseUrl: process.env.LUMOAUTH_URL!, token });
  next();
});

function requirePermission(...permissions: string[]) {
  return async (req, res, next) => {
    try {
      if (!(await req.lumoAuth.permissions.checkAll(permissions))) {
        return res.status(403).json({ error: 'forbidden' });
      }
      next();
    } catch (err) {
      // The check carried the caller's own token, so a 401 or 403 stays. An outage is 503.
      const answer = lumoAuthFailureAnswer(err, { credential: 'caller' });
      if (!answer) return next(err);
      res.status(answer.status).set(answer.headers).json(answer.body);
    }
  };
}

app.delete('/api/documents/:id', requirePermission('document.delete'), (req, res) => res.json({ deleted: true }));
```

</details>

## Caching

The client keeps no permission answer by default: every check is a request to LumoAuth. The `cache`
option keeps the answers for a lifetime that you state. It saves repeated calls from a user
interface.

```ts
new LumoAuth({ baseUrl, token, cache: { ttl: 30_000 } });          // 30 seconds; at most 60_000
client.clearCache();                                               // after a role change
```

With the option on, a revoked permission can keep passing for up to that lifetime. Call
`clearCache()` after the user's roles, groups or attributes change. `cache: true` and a lifetime
above 60 000 throw `LumoAuthConfigError`.

## Errors

Every error is a `LumoAuthError` with a stable `code`. The classes are exported from this package.

```
LumoAuthError
├── LumoAuthApiError                   any other non-2xx response   API_ERROR
│   ├── LumoAuthAuthenticationError    401, or body code invalid_client  AUTHENTICATION_ERROR
│   ├── LumoAuthPermissionDeniedError  403, or body code unauthorized_client / access_denied  PERMISSION_DENIED
│   ├── LumoAuthNotFoundError          404                          NOT_FOUND
│   └── LumoAuthRateLimitError         429                          RATE_LIMITED
│       └── LumoAuthBudgetExceededError 429 + body code budget_exceeded BUDGET_EXCEEDED
├── LumoAuthValidationError            the response did not match its schema
├── LumoAuthConfigError                bad options, such as an API key in the browser
├── LumoAuthNetworkError               the request failed or timed out
├── LumoAuthApprovalDeniedError        a human declined an approval
├── LumoAuthApprovalTimeoutError       nobody answered an approval in time
└── LumoAuthApprovalNotDeliveredError  the approval prompt reached no device
```

`LumoAuthApiError` has `statusCode` and `body`. `LumoAuthPermissionDeniedError` also has
`requiredScopes`, and `LumoAuthRateLimitError` has `retryAfter` in seconds, read from a
`Retry-After` header of seconds or an HTTP date. The SDK does not retry a 429 by itself.
`LumoAuthBudgetExceededError` (an agent's budget is spent) is a `LumoAuthRateLimitError`.
Four body codes decide the class, whatever the status. `invalid_client` (LumoAuth refused the
application's own credentials, for example a wrong client secret) raises
`LumoAuthAuthenticationError`. `unauthorized_client` and `access_denied` raise
`LumoAuthPermissionDeniedError`. `budget_exceeded` raises `LumoAuthBudgetExceededError`. OAuth
endpoints answer the first three with 401 and 400, so `statusCode` keeps the real status, and
`body.error` keeps the server's code. Any other OAuth refusal is a `LumoAuthApiError` whose
`code` is the server's `error`, such as `invalid_grant`.
`LumoAuthAuthError` is an older name for `LumoAuthAuthenticationError`. It will be removed in the next major version.

```ts
import {
  LumoAuthAuthenticationError,
  LumoAuthPermissionDeniedError,
  LumoAuthRateLimitError,
  LumoAuthApiError,
  LumoAuthNetworkError,
} from '@lumoauth/client';

try {
  const slugs = await client.permissions.listSlugs();
} catch (err) {
  if (err instanceof LumoAuthAuthenticationError) {
    redirectToSignIn();                                   // 401: the token is missing or expired
  } else if (err instanceof LumoAuthPermissionDeniedError) {
    if (err.requiredScopes.length > 0) {
      requestScopes(err.requiredScopes);                  // e.g. ['authz:read']
    } else {
      showForbidden();
    }
  } else if (err instanceof LumoAuthRateLimitError) {
    retryLater(err.retryAfter);                           // seconds, when the server sent Retry-After
  } else if (err instanceof LumoAuthApiError) {
    console.error(err.code, err.statusCode, err.body);
  } else if (err instanceof LumoAuthNetworkError) {
    showOfflineMessage();
  } else {
    throw err;
  }
}
```

Every request and response also has a Zod schema, exported with its type, such as
`ZanzibarCheckRequestSchema` and `AbacCheckResponse`. You can use them to check your own input.

## API reference

| Namespace | Method | Returns | Needs |
|---|---|---|---|
| `permissions` | `check(permission, context?, subject?)` | `boolean` | user token; `authz:check` for a `subject` other than the user |
| | `checkDetailed(permission, context?, subject?)` | full response | as above |
| | `checkBulk(permissions, context?, subject?)` | `{ results }` | as above |
| | `checkAny` / `checkAll(permissions, context?, subject?)` | `boolean` | as above |
| | `checkAnyDetailed` / `checkAllDetailed` | full response | user token |
| | `list()` | `{ permissions }` | `authz:read` |
| | `listSlugs()` | `Set<string>` | `authz:read` |
| | `clearCache()` | `void` | none |
| `zanzibar` | `check({ object, relation, subject })` | `boolean` | user token; `authz:check` for another subject |
| | `checkDetailed(…)` | full response | as above |
| | `expand({ object, relation })` | subject tree | as above |
| | `isViewer` / `isEditor` / `isOwner` / `isMember` / `isAdmin(object, subject)` | `boolean` | as above |
| `abac` | `check(request)` | `{ allowed, reason?, matchedPolicies? }` | `orgId`, `abac:read` |
| | `isAllowed(type, action, id?, context?)` | `boolean` | `orgId`, `abac:read` |
| | `checkBulk({ checks, context? })` | `{ results }` | `orgId`, `abac:read` |
| | `getMyAttributes()` | attributes | `orgId`, `abac:read` |
| | `getResourceAttributes(type, id)` | attributes | `orgId`, `abac:read` |
| | `getAttributeDefinitions(kind?)` | definitions | `orgId`, `abac:read` |
| | `setUserAttribute(userId, slug, value)` | `void` | `orgId`, `abac:write`, `abac.manage` |
| | `setResourceAttribute(type, id, slug, value)` | `void` | `orgId`, `abac:write`, `abac.manage` |
| `auth` | `buildAuthorizationUrl({ redirectUri, scope?, extraParams?, authorizationDetails?, usePar?, clientAuth? })` | `{ url, codeVerifier, state, requestUri?, expiresIn? }` | `orgId`, `clientId`; `usePar` pushes the request first |
| | `exchangeCodeForTokens({ code, codeVerifier, redirectUri, clientSecret?, clientAuth?, authorizationDetails? })` | `TokenResponse` | `orgId`, `clientId` |
| | `refreshToken(refreshToken, { clientSecret?, clientAuth?, authorizationDetails? })` | `TokenResponse` | `orgId`, `clientId`; `authorizationDetails` asks for a subset of the granted details (`[]`: none) |
| | `buildAuthorizationUrl({ requestUri })` | `{ url }`: only `client_id` and `request_uri` | `orgId`, `clientId` |
| | `pushAuthorizationRequest(params, { clientAuth?, authorizationDetails? })` | `{ requestUri, expiresIn }` | `orgId`, `clientId` |
| | `verifyAuthorizationResponse(response, { expectedState?, clientId?, issuer?, clockSkew? })` | `{ iss, code?, state?, error?, error_description? }` | `orgId` (the issuer's keys from discovery) |
| | `clientAttestationHeaders({ attestation, instanceKey, alg?, challenge?, lifetime? })` | `{ 'OAuth-Client-Attestation', 'OAuth-Client-Attestation-PoP' }` | `orgId`, `clientId` |
| | `clientAttestationAuth({ attestation, instanceKey, … })` | a `clientAuth` value: a new proof per request | as above |
| | `deviceAuthorization({ scope?, resource?, authorizationDetails?, clientId?, clientAuth? })` | `{ deviceCode, userCode, verificationUri, verificationUriComplete?, expiresIn, interval, raw }` | `orgId`, `clientId`, the device code grant |
| | `pollDeviceToken(deviceCode, { interval?, expiresIn?, signal?, clientAuth? })` | `TokenResponse` | as above |
| | `revokeToken(token, accessToken?, { clientSecret?, clientAuth?, tokenTypeHint?, timeoutMs?, keepalive? })` | `void` | `orgId`, `clientId`. Revoke the refresh token to end a sign-in; a revoked access token leaves it usable. Never throws, and waits at most `timeoutMs` (5000) |
| | `getUserInfo(accessToken, { tokenType? })` | `UserInfo` | `orgId`; `tokenType: 'DPoP'` sends a proof (needs `dpop` in the configuration) |
| | `checkEmailExists(email)` | `EmailCheckResult` | `orgId`, `clientId` |
| | `requestMagicLink({ email, returnTo?, captchaToken? })` | `{ sent: true }` | `orgId`, `clientId` |
| | `loginWithPassword({ email, password })` | `{ status, challengeUrl? }` | `orgId` |
| | `passwordGrant(username, password, …)` | `TokenResponse` | older grant; the organization must allow it |
| `agents` | `ask(action, context?)` / `isAllowed(action, context?)` | decision / `boolean` | `orgId` |
| | `me()` / `getCurrentAgent()` / `capabilities()` | identity / `string[]` | `orgId` |
| | `budget()` | budget policy | `orgId`, agent token |
| | `register(request)` | registration | `orgId`, `admin:agents:write` |
| `approvals` | `getStatus(token)` / `wait(token, options?)` | `ApprovalResult` | `orgId` |
| client | `clearCache()` | `void` | none |

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `LumoAuthConfigError: Refusing to use a LumoAuth tenant API key` | You passed an `lmk_…` key as `token` in a browser. | Move the code to your server and use `@lumoauth/backend`. |
| `403` with `requiredScopes: ['authz:read']` on `list()` or `listSlugs()` | The user's token lacks `authz:read`. | Allow the scope on the OAuth client and add it to `scope` at sign-in. |
| `403` with `requiredScopes: ['abac:read']` on an ABAC call | The user's token lacks `abac:read`. | Request `abac:read`, or `abac:write` for writes. |
| `401` on ABAC, agent or approval calls with an API key | API keys work only on the admin API, client registration and the permission-check routes. | Use a user access token or an agent credential. |
| `agents.me()` returns `capabilities: []` | A user token without `authz:read` gets an empty list. | Request `authz:read`. For an agent, call it with the agent's credential. |
| The token exchange fails with a CORS error | Your origin is not in the OAuth client's allowed origins. | Add the origin to the client in the LumoAuth dashboard. |
| A refresh succeeds once, then the user is signed out | The old refresh token was used again. LumoAuth rotates refresh tokens. | Save the new `refresh_token` from every refresh, or use `LumoAuthSession`. |
| `LumoAuthRateLimitError` | Too many requests | Wait for `retryAfter` seconds, then retry. |
| A permission change does not show up | The `cache` option is set, and the kept answer has not expired yet. | Call `client.clearCache()`. |

## Versioning and compatibility

This package follows semantic versioning. Its [npm page](https://www.npmjs.com/package/@lumoauth/client)
shows the latest version, and the [release notes](../../release-notes) describe each release.
It needs LumoAuth server API 1.0.0 or newer. Every `@lumoauth/*` package in this repository
has the same version number.

To run the tests, see [Development](../../README.md) in the workspace README.

## Related packages

| Package | Relationship |
|---|---|
| [`@lumoauth/react`](../react/README.md) | Provider, components and hooks built on this package |
| [`@lumoauth/nextjs`](../nextjs/README.md) | Next.js App Router integration, with an httpOnly-cookie session |
| [`@lumoauth/backend`](../backend/README.md) | Server code that holds an organization credential |
| [`@lumoauth/express`](../express/README.md) | Sign-in routes and route guards for Express |
| [`@lumoauth/agent`](../agent/README.md) | AI agents that act as themselves |
| [`@lumoauth/shared`](../shared/README.md) | The core modules that this package re-exports |
| [Workspace README](../../README.md) | How the packages fit together |

More: [SDK overview](https://docs.lumoauth.dev/developer/sdks/),
[React quickstart](https://docs.lumoauth.dev/quickstarts/react/),
[Vue quickstart](https://docs.lumoauth.dev/quickstarts/vue/), and the
[example app](../../examples/nextjs/README.md), which has `/storage` and `/cross-tab` pages.

## Licence

[MIT](./LICENSE)
