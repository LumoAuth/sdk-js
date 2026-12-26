# @lumoauth/backend

[![npm](https://img.shields.io/npm/v/@lumoauth/backend.svg)](https://www.npmjs.com/package/@lumoauth/backend)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> The LumoAuth server SDK for Node. It holds a server credential, throws an error
> in a browser, and gives you every namespace plus an escape hatch to the
> full generated REST client.

This package is part of the [LumoAuth JavaScript SDK](../../README.md). Not
sure that it is the package that you need? See
[Which package do I need?](../../README.md#which-package-do-i-need).

## Contents

- [Is this the right package?](#is-this-the-right-package)
- [Install](#install)
- [Quick start](#quick-start)
- [Which credential to use](#which-credential-to-use)
- [Configuration](#configuration)
- [Use a custom domain](#use-a-custom-domain)
- [Namespaces](#namespaces)
- [Read who signed in from an ID token](#read-who-signed-in-from-an-id-token)
- [Verify an access token in an API](#verify-an-access-token-in-an-api)
- [Tokens for the application itself](#tokens-for-the-application-itself)
- [OAuth flows of a confidential application](#oauth-flows-of-a-confidential-application)
- [Verify requests from personal agents](#verify-requests-from-personal-agents)
- [The `api` escape hatch](#the-api-escape-hatch)
- [Security model](#security-model)
- [Troubleshooting](#troubleshooting)
- [Related packages](#related-packages)
- [Learn more](#learn-more)
- [License](#license)

## Is this the right package?

| You are… | Use |
|---|---|
| Running **Express** | [`@lumoauth/express`](../express/README.md). It adds the login routes for you and re-exports this package |
| Running **Next.js** | [`@lumoauth/nextjs`](../nextjs/README.md) |
| Running any other Node server, worker, cron job or script | **This package** |
| Writing an **AI agent** that signs in as itself | [`@lumoauth/agent`](../agent/README.md) |
| Writing browser code | [`@lumoauth/client`](../client/README.md). This package throws an error in a browser |

## Install

```bash
npm install @lumoauth/backend
```

This package needs Node 20 or newer.

## Quick start

A permission check answers for the subject of the credential. To check a
signed-in user, pass that user's access token as `secretKey`. A server that
holds an organization API key can name the user instead; see
[Which credential to use](#which-credential-to-use).

```ts
import { LumoAuthBackend } from '@lumoauth/backend';

function lumoFor(accessToken: string) {
  return new LumoAuthBackend({
    baseUrl: process.env.LUMOAUTH_URL!,   // https://app.lumoauth.dev
    secretKey: accessToken,
    orgId: 'acme-corp',
  });
}

const lumo = lumoFor(userAccessToken);

const canEdit = await lumo.permissions.check('documents.edit');                      // RBAC
const isOwner = await lumo.zanzibar.isOwner('folder:projects', 'user:alice');       // relationships
const decision = await lumo.abac.check({ resourceType: 'document', resourceId: 'doc-123', action: 'read' }); // ABAC, needs abac:read
```

The ABAC call needs the `abac:read` scope on the user's token. The
[workspace README](../../README.md#scopes) lists every scope.

## Which credential to use

`secretKey` is the credential for every namespace call except `poppy`. An
organization API key (`lmk_…`) is sent in `X-API-Key`. Any other value is sent
as `Authorization: Bearer`. The `poppy` namespace authenticates with
`clientId` and `clientSecret` instead; see
[Verify requests from personal agents](#verify-requests-from-personal-agents).

| You pass | Namespace calls answer for | Notes |
|---|---|---|
| A user access token | that user | The usual choice. Some calls need a scope, for example `authz:read` for `permissions.list()` |
| An agent's access token | that agent | Agents usually use [`@lumoauth/agent`](../agent/README.md), which gets and refreshes this token for you |
| An organization API key (`lmk_…`) | the key's owner, or the user that you name | The key works on the permission and Zanzibar checks and in the [`api` escape hatch](#the-api-escape-hatch). The server rejects it on the ABAC, agent and JIT routes |

With an API key, name the user whose permission you want to check. The id is
the LumoAuth user id, which is the `sub` claim of that user's token. The key
needs the `authz:check` scope for this.

```ts
import { LumoAuthBackend, lumoAuthFailureAnswer } from '@lumoauth/backend';

const lumo = new LumoAuthBackend({
  baseUrl: process.env.LUMOAUTH_URL!,
  secretKey: process.env.LUMOAUTH_API_KEY!,   // lmk_…, with the authz:check scope
});

export async function mayEdit(userId: string): Promise<{ status: 200 | 403 | 502 | 503 }> {
  try {
    const allowed = await lumo.permissions.check('documents.edit', undefined, { userId });
    return { status: allowed ? 200 : 403 };
  } catch (err) {
    const answer = lumoAuthFailureAnswer(err);   // 503, 502 or 403; null for another error
    if (!answer) throw err;
    console.warn(answer.reason);                 // for your log, without a credential
    return { status: answer.status as 403 | 502 | 503 };
  }
}
```

A check throws when LumoAuth gives no decision. Do not send `err.statusCode` to your user: a `401`
there means that LumoAuth refused your key. `lumoAuthFailureAnswer()` returns the status, the
headers and the body for your answer. `@lumoauth/express` has the same table as an error handler,
`lumoAuthErrorHandler()`.

Approvals, JIT tasks and delegation accept agent credentials only. Call them
from `@lumoauth/agent`.

## Configuration

`new LumoAuthBackend(config)` accepts:

| Option | Type | Required | Description |
|---|---|---|---|
| `baseUrl` | `string` | yes, unless a custom domain is set; defaults to `LUMOAUTH_URL` | The LumoAuth host, for example `https://app.lumoauth.dev` |
| `customDomain` | `string` | no; defaults to `LUMOAUTH_CUSTOM_DOMAIN` | The organization's own domain, for example `auth.acme.com`. See [Use a custom domain](#use-a-custom-domain) |
| `secretKey` | `string \| () => string \| Promise<string>` | yes; defaults to `LUMOAUTH_API_KEY` | The credential, as described above. A function is called before each request. Load secrets from the environment. Never put them in code or in `NEXT_PUBLIC_*` or `VITE_*` variables |
| `orgId` | `string` | for org-scoped calls, unless `customDomain` is set; defaults to `LUMOAUTH_ORG_ID` | The organization slug. `abac`, `agents`, `approvals`, `jit`, `mcp`, `delegation` and `poppy` need it |
| `clientId` | `string` | for `auth`, `delegation` and `poppy`; defaults to `LUMOAUTH_CLIENT_ID` | The OAuth client ID |
| `clientSecret` | `string` | for `delegation`, `poppy` and the `auth` calls of a confidential application; defaults to `LUMOAUTH_CLIENT_SECRET` when the client ID comes from the environment too | The OAuth client secret. `delegation` uses it for the consent-code exchange and for revocation. `poppy` authenticates with the client ID and this secret, and the application needs the `poppy:verify` scope. The `auth` calls (`clientCredentials()`, `introspect()`, the device flow, PAR, CIBA) send it as `client_secret` unless a call passes `clientAuth` |
| `redirectUri` | `string` | for `delegation` | The callback URL of the delegation consent flow |
| `timeout` | `number` | no | Request timeout in milliseconds. Default 30 000 |
| `fetch` | `typeof fetch` | no | A custom `fetch` |
| `headers` | `Record<string, string>` | no | Extra headers on every request |
| `cache` | `false \| { ttl: number; maxSize?: number }` | no | Keeps the answers of `permissions.check()` in memory. Default: off, and every check is a request. `ttl` is the lifetime in milliseconds, at most 60 000. `maxSize` is at most 1 000 entries |
| `dpop` | `DpopProofProvider` | no | A DPoP signer, for example `await WebCryptoDpopSigner.create(pem)`. The `auth` calls to the token and PAR endpoints then carry a proof, and the tokens come back DPoP-bound |

The constructor throws `LumoAuthConfigError` when `secretKey` is missing,
when both `baseUrl` and `customDomain` are missing, or when `customDomain` is
malformed.

Each setting with a default falls back to its environment variable, as in the other LumoAuth
SDKs, so `new LumoAuthBackend()` works with the variables alone:

```bash
LUMOAUTH_ORG_ID=acme-corp
LUMOAUTH_API_KEY=lmk_…
```

An option wins over the variable of the same setting, and an empty variable counts as unset.
A custom domain from either source wins over `baseUrl`. The client ID and its secret are one
pair: when you pass `clientId` as an option, the SDK does not read `LUMOAUTH_CLIENT_SECRET`,
so the secret of one application is never sent for another.

`traceparentProvider` is one more option. Every request to LumoAuth carries a W3C
`traceparent` header: from this function when it returns a valid value, else from the current
OpenTelemetry span, else from a new trace. LumoAuth stores the trace ID with each audit event.

## Use a custom domain

An organization can serve LumoAuth on its own domain, for example
`https://auth.acme.com`. Pass the domain as `customDomain`:

```ts
import { LumoAuthBackend } from '@lumoauth/backend';

const lumo = new LumoAuthBackend({
  customDomain: 'auth.acme.com',
  secretKey: process.env.LUMOAUTH_API_KEY!,
});

const allowed = await lumo.abac.isAllowed('document', 'read');
// POST https://auth.acme.com/api/v1/abac/check
```

- No path has the `/orgs/{orgId}` segment, so `orgId` is not needed. When
  you pass it too, the client never puts it in a path.
- The custom domain wins over `baseUrl`. The client sends no request to
  `baseUrl`.
- The issuer is the bare domain, `https://auth.acme.com`. The addresses from
  `lumo.auth`, such as the sign-in address, are on the domain.
- The value is a host name or an `https://` origin. `http://` is accepted
  only for `localhost`, `127.0.0.1` and `[::1]`.

`lumo.api` works on a custom domain when the config also has `orgId`. The
generated client writes `/orgs/{orgId}` into every path, and the backend
removes that segment for its own organization. Pass the same `orgId` to each
generated call. `lumo.delegation.request()` takes a path that you write: give
it without the segment.

## Namespaces

| Namespace | What it does | Methods |
|---|---|---|
| `permissions` | RBAC checks for the credential's subject | `check`, `checkDetailed`, `checkBulk`, `checkAny`, `checkAll`, `checkAnyDetailed`, `checkAllDetailed`, `list`, `listSlugs`, `clearCache` |
| `zanzibar` | Relationship checks | `check`, `checkDetailed`, `expand`, `isViewer`, `isEditor`, `isOwner`, `isMember`, `isAdmin` |
| `abac` | Attribute-based decisions and attributes | `check`, `isAllowed`, `checkBulk`, `getMyAttributes`, `setUserAttribute`, `getResourceAttributes`, `setResourceAttribute`, `getAttributeDefinitions` |
| `auth` | OAuth 2.0 flows on the server | `buildAuthorizationUrl`, `exchangeCodeForTokens`, `refreshToken`, `revokeToken`, `getUserInfo`, `clientCredentials`, `verifyIdToken`, `introspect` (older form `introspectToken`), `tokenExchange`, `deviceAuthorization`, `pollDeviceToken`, `pushAuthorizationRequest`, `backchannelAuthorize`, `pollBackchannelToken`, `registerClient`, `getClientConfiguration`, `createRequestObject`, `requestTransactionToken`, `requestIdentityAssertion`, `redeemIdentityAssertion`. See [Tokens for the application itself](#tokens-for-the-application-itself) and [OAuth flows of a confidential application](#oauth-flows-of-a-confidential-application). `passwordGrant` is deprecated: LumoAuth does not offer the password grant |
| `agents` | Agent identity | `ask`, `isAllowed`, `me`, `getCurrentAgent`, `capabilities`, `budget`, `register` |
| `approvals` | Push approval for agent actions (agent credentials only) | `require`, `create`, `getStatus`, `wait` |
| `delegation` | Act for a user with RFC 8693 token exchange | `buildConsentUrl`, `handleConsentCallback`, `setUserToken`, `exchange`, `request`, `delegateToSubAgent`, `revoke`, `revokeAll`. The consent, the code redemption and `revoke()` use `clientId`, `clientSecret` and `redirectUri` of the configuration (the application). `getConsentUrl` is deprecated and throws |
| `jit` | Just-in-time permissions | `createTask`, `requestPermission`, `getRequestStatus`, `getToken`, `evaluateTask`, `completeTask`, `listPendingRequests` |
| `mcp` | Secured MCP servers | `getToken`, `getTokenDetailed`. The server ID is the MCP server's https URL, which becomes the token's `aud`. `authorizeTool({ serverId, subject, tool })` checks one tool call. The `secretKey` must be the MCP server's own client-credentials token with `mcp:authorize`. A deny returns `allowed: false` |
| `poppy` | Requests from personal agents (Personal Agent Protocol) | `verifyRequest`, `getSessionStatus`, `endSession`. The calls send `clientId` and `clientSecret` with HTTP Basic, never `secretKey`. A refusal returns `active: false` with the response to relay |

`lumo.clearCache()` removes the permission answers that the `cache` option keeps. The parameters, return
values and required credentials of every method are in the
[workspace API reference](../../README.md#api-reference), with a guide for
each namespace. This package re-exports all of
[`@lumoauth/shared`](../shared/README.md), so one import covers the client and
the error classes:

```ts
import { LumoAuthBackend, LumoAuthPermissionDeniedError } from '@lumoauth/backend';
```

## Read who signed in from an ID token

`lumo.auth.verifyIdToken()` verifies the `id_token` of a sign-in and returns its claims. Call it
before you use a claim, and always when the token came through a browser or another service.

```ts
const tokens = await lumo.auth.exchangeCodeForTokens({ code, codeVerifier, redirectUri });
const who = await lumo.auth.verifyIdToken(tokens.id_token!, { nonce: session.nonce });
who.sub; // the key of the account; an email address can change
```

| Option | Description |
|---|---|
| `clientId` | The application that the token must be for. Default: the `clientId` of the configuration |
| `nonce` | The `nonce` that you sent with the sign-in. The token must carry the same value. An empty value is an error, because it means a lost session |
| `clockSkew` | Seconds of clock skew. Default 60 |

The check covers the signature (with the organization's keys, which are cached), `alg` (RS, PS and
ES only), `typ`, `iss`, `aud`, `azp`, `sub`, `exp`, `iat` and the `nonce`. A refused token throws
`IdTokenError`, and `code` says why: `ID_TOKEN_MALFORMED`, `ID_TOKEN_WRONG_TYPE`,
`ID_TOKEN_BAD_ALG`, `ID_TOKEN_BAD_SIGNATURE`, `ID_TOKEN_WRONG_ISSUER`, `ID_TOKEN_WRONG_AUDIENCE`,
`ID_TOKEN_WRONG_AZP`, `ID_TOKEN_MISSING_CLAIM`, `ID_TOKEN_EXPIRED`, `ID_TOKEN_NOT_YET_VALID`,
`ID_TOKEN_NONCE_MISMATCH` or `TOKEN_UNKNOWN_KEY`. `TOKEN_KEYS_UNAVAILABLE` means that the keys
could not be read, so nothing is known about the token.

An ID token is not an access token. An API must not accept one in place of it.

## Verify an access token in an API

An API that receives a LumoAuth access token verifies it in its own process. The audience is
the Resource URI of your API, and the token must carry it in `aud`.

```ts
import { createAccessTokenVerifier } from '@lumoauth/backend';

const verifier = createAccessTokenVerifier({
  issuer: 'https://app.lumoauth.dev/orgs/acme-corp/api/v1',
  resource: 'https://api.acme.com',
});
const claims = await verifier.verifyRequest({ method: req.method, url: publicUrl, headers: req.headers });
```

`verifyAccessToken(token, { issuer, resource })` checks one token without a request. Both are
the functions of `@lumoauth/agent`, and a refused token throws `AccessTokenError`. The
[agent package README](../agent/README.md#verify-lumoauth-access-tokens-on-an-mcp-server) lists
every check and the rules for a DPoP proof. An Express application uses
[`requireAccessToken`](../express/README.md#accept-access-tokens-in-an-api) in place of both.

## Tokens for the application itself

`lumo.auth.clientCredentials()` gets an access token for the application
(the OAuth 2.0 client credentials grant). `lumo.auth.introspect()` asks
LumoAuth whether a token is active (RFC 7662). Both authenticate with
`clientId` and `clientSecret` from the configuration, never with
`secretKey`. `introspect()` also takes another client authentication as
`clientAuth` (see [OAuth flows of a confidential application](#oauth-flows-of-a-confidential-application)).
`introspectToken(token, { tokenTypeHint, clientSecret })` is the older form
of the same call.

```ts
const lumo = new LumoAuthBackend({
  baseUrl: process.env.LUMOAUTH_URL!,
  orgId: 'acme-corp',
  secretKey: process.env.LUMOAUTH_API_KEY!,
  clientId: process.env.LUMOAUTH_CLIENT_ID!,
  clientSecret: process.env.LUMOAUTH_CLIENT_SECRET!,
});

// A token for one API: `aud` is that address.
const { access_token } = await lumo.auth.clientCredentials({
  scope: 'reports:read',
  resource: 'https://reports.example.com',
});

// Is a token still active?
const info = await lumo.auth.introspect(access_token, { tokenTypeHint: 'access_token' });
if (!info.active) {
  // Expired, revoked, unknown, or issued to another application.
}
```

| Option | Of | Description |
|---|---|---|
| `scope` | `clientCredentials` | A space-separated string or a list. Without it the token carries the application's default scopes |
| `resource` | `clientCredentials` | The address of the API that the token is for (RFC 8707). It becomes the token's `aud`. Without it `aud` is the client ID. One value only. When the application lists audience URIs, the address must be one of them or start with one, or the server answers `invalid_target` |
| `tokenTypeHint` | `introspect` | `access_token` or `refresh_token` |
| `clientAuth` | `introspect` | Another client authentication, for example `{ method: 'private_key_jwt', clientAssertion }` |
| `clientSecret` | `clientCredentials`, `introspectToken` | Another secret than the one in the configuration |

`introspect()` returns the RFC 7662 answer: `active`, and for an active
token `scope`, `client_id`, `sub`, `exp`, `aud` and the other members that
are known. LumoAuth answers only about tokens that were issued to the calling
application, or whose `aud` names it. Any other token is `{ active: false }`.

Both calls throw `LumoAuthConfigError` without `clientId` or a client
secret. A wrong secret is `LumoAuthAuthenticationError` (the server answers
401 `invalid_client`, which stays in `body.error`). An application that may
not use the grant is `LumoAuthPermissionDeniedError` (`unauthorized_client`,
400). Any other refusal is `LumoAuthApiError` with the server's `error` as
`code`, for example `invalid_scope`.

`lumo.auth.tokenExchange()` exchanges a token as the application (RFC 8693),
for example a user's token for a narrower one for another API. It
authenticates the application with `client_secret_post` (the default),
`client_secret_basic`, or `private_key_jwt` with a `clientAssertion`. Or pass
`clientAuth`, as for the [OAuth flows](#oauth-flows-of-a-confidential-application). The
application needs token exchange switched on.

```ts
const { access_token } = await lumo.auth.tokenExchange({
  subjectToken: userAccessToken,       // issued to this application
  resource: 'https://inventory.example.com',
  scope: 'inventory:read',
  clientAuthentication: 'client_secret_basic',
});
```

Without `actorToken` the new token names the same user, and its `client_id`
is this application. With `actorToken` (a user or agent token) it also carries
an `act` claim. An application's own client credentials token is refused as
actor (`invalid_grant`). An agent that acts for a user uses
`lumo.delegation.exchange()` instead.

For a DPoP-bound token, pass `dpop` (or set `dpop` in the configuration).
Every attempt carries a new proof. When LumoAuth asks for a nonce
(`use_dpop_nonce`), the call tries once more with the nonce and a new client
assertion, so the client authentication must be able to sign again:
`clientAuth: { method: 'private_key_jwt', privateKey, kid }`, or
`clientAssertion` as a function. A fixed assertion string works for one
request only, so `tokenExchange()` refuses it with DPoP
(`LumoAuthConfigError`).

```ts
const exchanged = await lumo.auth.tokenExchange({
  subjectToken: userAccessToken,
  resource: 'https://inventory.example.com',
  clientAuth: { method: 'private_key_jwt', privateKey: process.env.LUMOAUTH_CLIENT_PRIVATE_KEY!, kid: 'app-2026-11' },
  dpop: await WebCryptoDpopSigner.create(process.env.LUMOAUTH_DPOP_PRIVATE_KEY!),
});
// exchanged.token_type is 'DPoP'
```

## OAuth flows of a confidential application

These calls of `lumo.auth` authenticate the application with its
`clientSecret` (`client_secret_post`) unless a call passes `clientAuth`.
`clientAuth` takes one of these methods:

| `clientAuth` | Sends |
|---|---|
| `{ method: 'client_secret_post', clientSecret }` | `client_id` and `client_secret` in the body (the default, with the configured secret) |
| `{ method: 'client_secret_basic', clientSecret }` | An HTTP Basic header |
| `{ method: 'private_key_jwt', privateKey, kid }` | An RFC 7523 client assertion that the SDK signs for every request with the application's key (PKCS#8 PEM, a JWK or a Web Crypto key) |
| `{ method: 'private_key_jwt', clientAssertion }` | An RFC 7523 client assertion. Pass a function, for example `() => signer.create(clientId, issuer)` of `@lumoauth/agent`: each assertion is single use |
| `{ method: 'attest_jwt_client_auth', attestationHeaders }` | The `OAuth-Client-Attestation` header pair and `client_id`. `lumo.auth.clientAttestationAuth({ attestation, instanceKey })` builds it, with a new proof for every request; the instance key may be PEM, a `KeyObject`, a private JWK or a Web Crypto key |
| `{ method: 'none' }` | `client_id` only (a public client) |

`clientCredentials()`, `exchangeCodeForTokens()`, `refreshToken()` and
`revokeToken()` take `clientAuth` too.

With `dpop` in the configuration (`new LumoAuthBackend({ …, dpop: await
WebCryptoDpopSigner.create(pem) })`, or the same option of
`BackendAuthModule`), every request to the token and PAR endpoints carries a
new DPoP proof, retried once on `use_dpop_nonce` with a new assertion, and the
tokens come back DPoP-bound. This covers the code exchange, the refresh,
`clientCredentials()`, `tokenExchange()` and the polls. `getUserInfo(token, {
tokenType: 'DPoP' })` then sends a proof too.

The body code decides the error class, whatever the status:
`invalid_client` (a refused client authentication) is
`LumoAuthAuthenticationError`, and `unauthorized_client` and `access_denied`
are `LumoAuthPermissionDeniedError`. `statusCode` keeps the real status and
`body.error` the server's code. Any other refusal is `LumoAuthApiError` with
the server's `error` as `code`.

### Push the authorization request (PAR)

`lumo.auth.buildAuthorizationUrl({ redirectUri, usePar: true })` pushes the parameters of the
authorization request (RFC 9126) with the client secret, and returns a URL that carries only
`client_id` and `request_uri`, with the PKCE verifier and `state` to keep. An application with
"Require PAR" or a FAPI profile needs it. `lumo.auth.pushAuthorizationRequest(params, { clientAuth })`
pushes parameters that you built yourself, or a signed request object (`{ request: jwt }`, see
[Sign the request (JAR)](#sign-the-request-jar)), and returns `{ requestUri, expiresIn }`;
`buildAuthorizationUrl({ requestUri })` gives the URL.

```ts
const { url, codeVerifier, state } = await lumo.auth.buildAuthorizationUrl({
  redirectUri: 'https://app.example.com/auth/callback',
  usePar: true,
});
// Keep codeVerifier and state in the session, then redirect to url.
```

### Sign the request (JAR)

`lumo.auth.createRequestObject(params, { key, kid })` signs authorization request parameters
into a request object (RFC 9101) with the application's private key. Register the public key on
the application (`jwks` or `jwks_uri`) first. A FAPI 2 application with message signing
(FAPI 2.0 Advanced) must send its request this way.

Pass it to `buildAuthorizationUrl()` as `requestObject`. With `usePar`, only the signed object
and the client authentication are pushed. Without `usePar`, the URL carries `client_id` and
`request`.

```ts
const { url, codeVerifier, state } = await lumo.auth.buildAuthorizationUrl({
  redirectUri: 'https://app.example.com/auth/callback',
  usePar: true,
  requestObject: (params) =>
    lumo.auth.createRequestObject(params, { key: process.env.LUMOAUTH_CLIENT_PRIVATE_KEY!, kid: 'app-2026-11' }),
});
```

The object has the header `typ: oauth-authz-req+jwt`, `alg` and `kid`. Its claims are the
parameters, plus `iss` and `client_id` (the client ID), `aud` (the organization's issuer),
`iat`, `nbf`, `exp` and a random `jti`.

| Option | Description |
|---|---|
| `key` | The private key: PEM, a Node `KeyObject`, a private JWK or a Web Crypto key |
| `alg` | RS256–RS512, PS256–PS512 or ES256–ES512. Default: the key's `alg`, else ES256, ES384 or ES512 by curve, and PS256 for RSA |
| `kid` | The `kid` of the registered public key |
| `lifetime` | Seconds until `exp`, from 1 to 600. Default 300 |
| `clientId`, `audience` | Another client ID than the backend's, another `aud` than the issuer |

The parameters may not set `iss`, `aud`, `iat`, `nbf`, `exp`, `jti`, `request` or `request_uri`.
LumoAuth refuses a request object with a wrong signature or audience as `invalid_request_object`.

A FAPI 2.0 Advanced application also asks for a signed response: add
`extraParams: { response_mode: 'jwt' }`. The callback then carries one `response` parameter.
`lumo.auth.verifyAuthorizationResponse(response, { expectedState })` checks it (signature against
the organization's keys, issuer, audience, expiry, `state`) and returns `code` and `state`, or
`error`.

### Ask for authorization details (RFC 9396)

A scope names a kind of access. Authorization details describe one action
exactly, for example the payment of one order. Pass them as
`authorizationDetails`, a list of objects with a `type` that the application
may request:

```ts
const { url, codeVerifier, state } = await lumo.auth.buildAuthorizationUrl({
  redirectUri: 'https://app.example.com/auth/callback',
  authorizationDetails: [
    { type: 'payment_initiation', actions: ['initiate'], locations: ['https://payments.example.com'], identifier: 'order-4711' },
  ],
});
```

`buildAuthorizationUrl()`, `pushAuthorizationRequest()` and
`deviceAuthorization()` take the option. The SDK sends the list as the JSON
string `authorization_details`. In a request object
(`createRequestObject()`, or `requestObject` of `buildAuthorizationUrl()`) it
is a JSON array claim. The SDK checks only that each object has a non-empty
`type`. LumoAuth checks the rest: it reads the common members of RFC 9396
(`actions`, `locations`, `datatypes`, `identifier`, `privileges`), and it
answers `invalid_authorization_details` (`LumoAuthApiError` with that `code`)
for a type that the application may not use.

The granted details come back as `authorization_details` in the token
response, in the access token's claims, and in the answer of `introspect()`.
Unknown members are kept as LumoAuth sent them. A refresh keeps the whole
grant. `refreshToken(token, { authorizationDetails })` (and the same option of
`exchangeCodeForTokens()`) asks for a subset for the new access token; an
empty list asks for none.

### Ask a person to approve a sign-in (CIBA)

With OpenID CIBA, your server asks LumoAuth to sign a person in while the person is not in front
of your application, for example a caller on the phone with your support desk. LumoAuth sends
the person a push prompt, or an email with a link to the organization's sign-in requests page.
The person sees your `bindingMessage` there and approves or declines. Your server polls for the
tokens. The application must be confidential and have CIBA switched on.

```ts
const request = await lumo.auth.backchannelAuthorize({
  loginHint: 'ada@example.com',        // or idTokenHint, or loginHintToken: exactly one
  scope: 'openid profile',
  bindingMessage: 'Call 4711',         // say it on the phone, so the person can match it
});

try {
  const tokens = await lumo.auth.pollBackchannelToken(request.authReqId, request);
} catch (err) {
  if (err instanceof LumoAuthApprovalDeniedError) {
    // The person declined.
  } else if (err instanceof LumoAuthApprovalTimeoutError) {
    // Nobody answered in time.
  } else {
    throw err;
  }
}
```

| Option | Description |
|---|---|
| `loginHint`, `idTokenHint`, `loginHintToken` | Who must approve: an email address or username, an ID token that LumoAuth issued to this application, or a signed hint. Exactly one |
| `scope` | Required. A space-separated string or a list |
| `bindingMessage` | A short text that the person sees on the prompt |
| `requestedExpiry` | Seconds the request may wait, a positive whole number. LumoAuth may give less: `expiresIn` of the answer is what counts |
| `acrValues` | A requested authentication level, for example `urn:lumoauth:acr:mfa` |

`backchannelAuthorize()` returns `{ authReqId, expiresIn, interval, raw }`. The poll follows the
same rules as the device flow: it waits `interval` seconds before each request, adds 5 seconds
when the server answers `slow_down`, and stops at `expiresIn`. LumoAuth never says whether the
hint names an account, so an unknown person gets the same answer shape. A request for an
application without CIBA is `LumoAuthPermissionDeniedError` (`unauthorized_client`).

### Pass a transaction token to internal services

The entry service of a call chain exchanges the token of an incoming request for a transaction
token. The token lasts 300 seconds and carries the user, the scope and the purpose to the
services behind it. It is not an access token: send it in the `Txn-Token` header.

```ts
const { token } = await lumo.auth.requestTransactionToken(incomingAccessToken, {
  purpose: 'schedule-meeting',
  scopes: ['calendar:read'],
});
await fetch('https://calendar.internal/slots', { headers: { 'Txn-Token': token } });
```

`scopes` narrows the scope of the incoming token. `purpose` is 1 to 64 printable ASCII
characters without a space. `subjectTokenType` names an ID token or another JWT as the subject;
a refresh token is refused. The call authenticates with the client ID and the client secret of
the configuration, or with `clientAuth`. An internal service verifies the token with
`verifyTransactionToken()` of [`@lumoauth/agent`](../agent/README.md#pass-a-transaction-token-to-internal-services).
`TRANSACTION_TOKEN.TOKEN_TYPE` and `TRANSACTION_TOKEN.TYP` hold the two type names.

### Get access to another application without a second consent (ID-JAG)

With Cross App Access, your application exchanges the ID token of the signed-in user for an
identity assertion that names the authorization server of another application. That server
gives an access token for the assertion, and the user sees no second consent screen.

```ts
// At your identity provider (LumoAuth): the ID token of the user for an assertion.
const { assertion } = await lumo.auth.requestIdentityAssertion(
  tokens.id_token!,
  'https://auth.wiki-app.example.com',          // the issuer of the other authorization server
  { scopes: ['mcp:read'], resource: 'https://mcp.wiki-app.example.com' },
);

// At the other authorization server, when that server is a LumoAuth organization:
const access = await wikiLumo.auth.redeemIdentityAssertion(assertion, { scopes: ['mcp:read'] });
```

Pass the audience exactly as the discovery document of the other server publishes it; the SDK
does not change it. An assertion is single-use and lasts five minutes, and the answer of
`redeemIdentityAssertion()` has no refresh token: request a new assertion when the access
token expires. Both calls need a client credential and throw `LumoAuthConfigError` without one.
With `dpop`, the access token is bound to the key. `IDENTITY_ASSERTION` holds the type names.

### Register a client (dynamic registration)

`lumo.auth.registerClient(metadata, { initialAccessToken })` registers an OAuth client with
LumoAuth (RFC 7591), for example an MCP client or an agent that registers itself. The metadata
uses the protocol's names (`redirect_uris`, `client_name`, `grant_types`,
`token_endpoint_auth_method`, `jwks_uri`, …). The organization decides whether registration is
open, needs an initial access token, or is off. The call sends only `initialAccessToken`, never
`secretKey`.

```ts
const client = await lumo.auth.registerClient(
  {
    client_name: 'Inventory agent',
    application_type: 'native',               // for a loopback or custom-scheme redirect URI
    redirect_uris: ['http://127.0.0.1:8765/callback'],
    token_endpoint_auth_method: 'client_secret_basic',
  },
  { initialAccessToken: process.env.LUMOAUTH_INITIAL_ACCESS_TOKEN },
);
// Store client.client_secret and client.registration_access_token as secrets:
// LumoAuth shows them once.

const stored = await lumo.auth.getClientConfiguration(client.client_id, client.registration_access_token!);
```

| Answer | Error |
|---|---|
| Registration is off for the organization | `LumoAuthPermissionDeniedError`, status 403, `body.error` `access_denied` |
| The initial access token is missing or wrong | `LumoAuthPermissionDeniedError`, status 401, `body.error` `access_denied` |
| The metadata is refused | `LumoAuthApiError`, `code` `invalid_client_metadata` or `invalid_redirect_uri`, the reason in the message |
| A wrong registration access token (`getClientConfiguration()`) | `LumoAuthAuthenticationError`, `body.error` `invalid_token` |

### Sign in on a device

The device flow (RFC 8628) works on a server too, for a confidential
application that has the device code grant. It is the same call as in
[`@lumoauth/client`](../client/README.md#sign-in-on-a-device-without-a-browser),
with the client secret sent on the start and on every poll:

```ts
const start = await lumo.auth.deviceAuthorization({ scope: 'openid profile' });
console.log(`Open ${start.verificationUri} and enter ${start.userCode}`);
const tokens = await lumo.auth.pollDeviceToken(start.deviceCode, start);
```

## Verify requests from personal agents

A personal agent that follows the
[Personal Agent Protocol](https://personalagentprotocol.org) sends the
`Poppy-Session` header to your own API. `lumo.poppy` asks LumoAuth who such a
request is from, and looks up or ends Sessions.

The three calls authenticate with `clientId` and `clientSecret`, never with
`secretKey`. They belong to a confidential application whose allowed scopes
include **`poppy:verify`**. Add the scope under **Applications** in the
portal.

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
  return Response.json({ account: result.account!.sub, session: result.session.id });
}
```

Three rules apply:

- **Build the URL from configuration.** A Session JWT names the address that
  the personal agent called. Take the origin from your configuration, never
  from the `Host` header. `buildPoppyVerifyBody()` builds the same body from a
  public origin and a raw request path, without I/O.
- **Relay a refusal unchanged.** A result with `active: false` carries the
  status, the headers and the body for the personal agent.
  `buildPoppyRelay()` turns it into a response.
- **Never relay an SDK error.** `verifyRequest()` throws when LumoAuth could
  not be reached or rejected your own application (401, 403, 404 or 429).
  Answer the personal agent with a `5xx` status and fix your configuration.

`getSessionStatus()` and `endSession()` take the personal agent's `clientId`
and the `session.sid` of a verified result:

```ts
// `verified` is the result of a verified request.
const status = await lumo.poppy.getSessionStatus(verified.clientId, verified.session.sid);
// { status: 'active' | 'ended' | 'unknown', userId, agentId, account, signedIn, lastSeenAt }

const { ended } = await lumo.poppy.endSession(verified.clientId, verified.session.sid);
// false when the Session had ended before
```

A service that makes no other LumoAuth call needs no `secretKey`. Construct
`new PoppyModule({ baseUrl, orgId, clientId, clientSecret })` and call the
same three methods on it. Express and Next.js have helpers that do all of
this: see [`@lumoauth/express`](../express/README.md#verify-requests-from-personal-agents)
and [`@lumoauth/nextjs`](../nextjs/README.md#verify-requests-from-personal-agents).
The [workspace guide](../../README.md#verify-requests-from-personal-agents)
and the guide to
[Session verification](https://docs.lumoauth.dev/agents/personal-agent-protocol-verify)
have the details.

## The `api` escape hatch

The namespaces cover the high-level calls. For the other REST operations
(admin users and roles, webhooks, SCIM, audit logs, …), `lumo.api` loads the
generated OpenAPI client `@lumoauth/api-client` when you first use it. The
client comes configured with this backend's base URL and credential:

```ts
const lumo = new LumoAuthBackend({
  baseUrl: process.env.LUMOAUTH_URL!,
  secretKey: process.env.LUMOAUTH_API_KEY!,   // an lmk_… organization API key
  orgId: 'acme-corp',
});

const { AdminUsersApi, AdminWebhooksApi } = lumo.api.module;
const users = lumo.api.create(AdminUsersApi);
const hooks = lumo.api.create(AdminWebhooksApi);
```

The escape hatch sends an `lmk_…` key as `X-API-Key` and any other credential
as `Authorization: Bearer`. The key's scopes (for example `admin:users:read`)
determine which admin calls succeed.

The generated classes follow no redirect, so the credential goes to LumoAuth only. A redirect
answer rejects as an `AxiosError` with its status. Set `baseUrl` to the address that answers. A
request ends after `timeout` (default 30 seconds), and an answer may have at most 32 MiB.

`@lumoauth/api-client` is an **optional peer dependency**, because it is not
published to npm yet. Until it is, install it from the `typescript/`
directory of the [`LumoAuth/api-clients`](https://github.com/LumoAuth/api-clients)
repo. Using `lumo.api` without it throws a `LumoAuthConfigError` that says
how to install it.

## Security model

- **Server only, checked in code.** The constructor calls `assertServerOnly()`
  and throws when it finds a browser. A server credential therefore cannot
  reach a browser bundle by accident. `@lumoauth/client` applies the opposite
  rule and rejects `lmk_…` keys.
- **The secret can be a function.** `secretKey` may be an async function. Use
  that to read the secret from a secrets manager, or to rotate it without
  creating a new client.
- **No permission answer is kept by default.** Every check is a request to
  LumoAuth, so a revoked permission stops working at the next check. With the
  `cache` option, a revoked permission can keep passing for up to the lifetime
  that you state, at most 60 seconds, in each process. Call
  `lumo.permissions.clearCache()` after you change a subject's roles.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| 401 on an ABAC, agent or JIT call with an `lmk_` key | Organization API keys only work on the admin API, client registration and the authorization checks | Use a user access token for ABAC, and `@lumoauth/agent` for agent calls |
| 403 `INSUFFICIENT_PERMISSIONS` from a check with `userId` | The key lacks the `authz:check` scope | Add the scope to the key |
| 404 `SUBJECT_NOT_FOUND` from a check with `userId` | The id is not a LumoAuth user id in this organization | Pass the user's `sub` claim, not your app's own id |
| 403 `agent_token_required` from `approvals` | Approvals accept agent credentials only | Use [`@lumoauth/agent`](../agent/README.md) |
| 403 with `requiredScopes` on the error | The user token lacks a scope | Request the scope at sign-in |
| `LumoAuthConfigError` that mentions a browser | The backend was constructed in browser code | Keep it in a route handler, a server component or an API route |
| `LumoAuthConfigError` that names `poppy:verify` | `lumo.poppy` was called without `clientId` or `clientSecret` | Pass the credentials of a confidential application whose allowed scopes include `poppy:verify` |
| `LumoAuthPermissionDeniedError` from `lumo.poppy` | The application lacks the `poppy:verify` scope | Add the scope to the application's allowed scopes |
| `LumoAuthConfigError` that mentions `@lumoauth/api-client` | `lumo.api` was used without the generated client installed | Install it as described above |

The [workspace README](../../README.md#troubleshooting) has the full list.

## Related packages

| Package | How it relates |
|---|---|
| [`@lumoauth/express`](../express/README.md) | Express middleware built on this package. It re-exports `LumoAuthBackend` |
| [`@lumoauth/nextjs`](../nextjs/README.md) | Server-side auth for Next.js. Use it instead of this package in a Next.js app |
| [`@lumoauth/agent`](../agent/README.md) | For code that acts **as an agent** |
| [`@lumoauth/client`](../client/README.md) | The browser counterpart |
| [`@lumoauth/shared`](../shared/README.md) | The core that this package re-exports |
| [Workspace README](../../README.md) | How all of the packages fit together |

## Learn more

- The [Node.js and Express quickstart](https://docs.lumoauth.dev/quickstarts/node/)
- The [SDK overview](https://docs.lumoauth.dev/developer/sdks/)
- The [generated API clients](https://github.com/LumoAuth/api-clients), with notes on when to use them

## License

[MIT](./LICENSE)
