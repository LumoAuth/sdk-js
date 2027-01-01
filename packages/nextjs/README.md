# @lumoauth/nextjs

[![npm](https://img.shields.io/npm/v/@lumoauth/nextjs.svg)](https://www.npmjs.com/package/@lumoauth/nextjs)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

`@lumoauth/nextjs` adds LumoAuth sign-in to a Next.js App Router app. Your server runs the OAuth
flow and keeps the session in an encrypted httpOnly cookie. Because the server can read that
cookie, a server component can read who the user is before it renders. Signed-in pages arrive
correct on the first paint, with no flash of signed-out content.

The package has two entry points:

- `@lumoauth/nextjs/server` is for server code: `auth()`, `currentUser()`, `protectPage()`, the
  route handler and the middleware. It also has `withPoppySession()` for route handlers that
  personal agents call.
- `@lumoauth/nextjs` is for client components. It re-exports every component and hook from
  [`@lumoauth/react`](../react/README.md) and adds `<LumoAuthNextProvider>`.

It is part of the [LumoAuth JavaScript SDK](../../README.md).

## Contents

- [Is this the right package?](#is-this-the-right-package)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Core concepts](#core-concepts)
- [Configuration](#configuration)
- [Guides](#guides)
  - [Read the session in server code](#read-the-session-in-server-code)
  - [Show why a sign-in failed](#show-why-a-sign-in-failed)
  - [Set sign-in parameters](#set-sign-in-parameters)
  - [Protect pages](#protect-pages)
  - [Call LumoAuth or your API with the user's token](#call-lumoauth-or-your-api-with-the-users-token)
  - [Use components and hooks in client components](#use-components-and-hooks-in-client-components)
  - [Request more scopes](#request-more-scopes)
  - [Ask for authorization details](#ask-for-authorization-details)
  - [How sign-out is protected](#how-sign-out-is-protected)
  - [The callback URL](#the-callback-url)
  - [Keep your own sign-in](#keep-your-own-sign-in)
  - [Use a custom domain](#use-a-custom-domain)
  - [Verify requests from personal agents](#verify-requests-from-personal-agents)
  - [Protect an API route with a bearer token](#protect-an-api-route-with-a-bearer-token)
  - [Run a FAPI 2 sign-in](#run-a-fapi-2-sign-in)
- [How the session is protected](#how-the-session-is-protected)
- [Sessions and access tokens](#sessions-and-access-tokens)
- [API reference](#api-reference)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Versioning and compatibility](#versioning-and-compatibility)
- [Related packages](#related-packages)
- [Licence](#licence)

## Is this the right package?

| You are building… | Use |
|---|---|
| A Next.js 14+ App Router app | **This package** |
| A Next.js app with the Pages Router | Not supported yet. Use [`@lumoauth/react`](../react/README.md). |
| A React app without Next.js | [`@lumoauth/react`](../react/README.md) |
| An Express server | [`@lumoauth/express`](../express/README.md) |

## Requirements

- Next.js 14 or newer, with the App Router
- React 18 or newer
- Node 20 or newer. The cookie code uses Web Crypto, so it also runs in the edge runtime.
- A LumoAuth organization and an OAuth client. Register the callback URL
  (`<your origin>/api/auth/callback`) as a redirect URI. Register your sign-out landing page
  (by default `<your origin>/`) as a post-logout redirect URI. See
  [The callback URL](#the-callback-url).

## Install

```bash
npm install @lumoauth/nextjs
```

`next` and `react` are peer dependencies. `@lumoauth/react` and `@lumoauth/client` are installed
with this package.

## Quick start

**1. Set the environment variables.**

```bash
# .env.local
NEXT_PUBLIC_LUMOAUTH_ORG_ID=acme-corp
NEXT_PUBLIC_LUMOAUTH_CLIENT_ID=your-client-id
# Only for an organization in the EU region. The default is https://app.lumoauth.dev (US).
# NEXT_PUBLIC_LUMOAUTH_URL=https://eu.app.lumoauth.dev

# Encrypts the session cookie. Server only. At least 32 characters: openssl rand -hex 32
LUMOAUTH_SECRET=replace-with-64-hex-characters
# Only for a confidential OAuth client. A public client with PKCE leaves it out.
# LUMOAUTH_CLIENT_SECRET=
```

**2. Mount the route handler.** This one file adds the sign-in, callback, session and sign-out
routes.

```ts
// app/api/auth/[...lumoauth]/route.ts
import { createRouteHandler } from '@lumoauth/nextjs/server';

export const { GET, POST } = createRouteHandler();
```

**3. Add the middleware.** It refreshes the access token before each page renders, and it can
send signed-out visitors to sign-in. Next.js 16 calls this file `proxy.ts`. In Next.js 14 and 15,
name it `middleware.ts`; the content is the same.

```ts
// proxy.ts
import { lumoAuthMiddleware } from '@lumoauth/nextjs/server';

export default lumoAuthMiddleware({ protect: ['/dashboard/:path*'] });
export const config = { matcher: ['/((?!_next/static|_next/image).*)'] };
```

The `matcher` decides which requests reach the middleware. Do not leave out every path that holds
a dot: a page such as `/dashboard/john.doe` would then open without a session. Earlier versions of
this README showed such a `matcher`, so check the one in your app.

**4. Read the session in a server component.**

```tsx
// app/page.tsx
import { Suspense } from 'react';
import { auth, currentUser } from '@lumoauth/nextjs/server';

export default function Page() {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <Account />
    </Suspense>
  );
}

async function Account() {
  const { isSignedIn } = await auth();
  if (!isSignedIn) return <a href="/api/auth/login">Sign in</a>;

  const user = await currentUser();
  return (
    <>
      <p>Hello {user?.email}</p>
      <a href="/api/auth/logout">Sign out</a>
    </>
  );
}
```

The session is in a cookie, so this part of the page is different for each request. A new Next.js
16 project has `cacheComponents` on, and `next build` then fails for a page that reads a cookie or
the query outside `<Suspense>`. Put each component that calls `auth()`, `currentUser()` or
`protectPage()` inside one. This also works without `cacheComponents`, and in Next.js 14 and 15.

Sign-in and sign-out are plain links to `/api/auth/login` and `/api/auth/logout`. To send the user
to a page after sign-in, add `?return_to=/path`.

## Core concepts

**The server owns the session.** The route handler runs the OAuth 2.0 authorization-code flow
with PKCE. It stores the tokens in a cookie named `__Host-lumo_session` on `https://`, and
`lumo_session` on `http://` (local development). The cookie is encrypted, so the browser cannot
read or change it. The refresh token never leaves your server.

**The callback path is fixed, the address is not.** The sign-in response always comes back to
`/api/auth/callback` on the address that the browser used. No environment variable names that
URL. See [The callback URL](#the-callback-url).

**The session outlives the access token.** A session lasts 30 days by default. An access token
lasts about an hour. The middleware replaces the access token when it is about to expire. See
[Sessions and access tokens](#sessions-and-access-tokens).

**Client components share the same session.** `<LumoAuthNextProvider>` reads the access token
from `/api/auth/session`. Hooks such as `useUser()` and `usePermission()` then return the same user
that `auth()` returned on the server.

**Credentials and scopes** are explained in the
[client README](../client/README.md#core-concepts). The token from this package is a user access
token, with the scopes that you set in `scope`.

## Configuration

Each server function takes an optional config object. Values in that object override the
environment.

| Option | Environment variable | Required | Default | Description |
|---|---|---|---|---|
| `domain` | `NEXT_PUBLIC_LUMOAUTH_URL` | no | `https://app.lumoauth.dev` | Root URL of the region. EU: `https://eu.app.lumoauth.dev` |
| `customDomain` | `NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN` | no | none | The organization's own domain, for example `auth.acme.com`. It wins over `domain`. See [Use a custom domain](#use-a-custom-domain). |
| `orgId` | `NEXT_PUBLIC_LUMOAUTH_ORG_ID` | yes, unless `customDomain` is set | none | Organization slug |
| `clientId` | `NEXT_PUBLIC_LUMOAUTH_CLIENT_ID` | yes | none | OAuth client ID |
| `redirectUri` | `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI` | no | `<origin>/api/auth/callback` of each request | Pins the callback URL, and the origin of every redirect back to the app. See [The callback URL](#the-callback-url). |
| `secret` | `LUMOAUTH_SECRET` | yes | none | Encrypts the session cookie. At least 32 characters. |
| `clientSecret` | `LUMOAUTH_CLIENT_SECRET` | confidential clients only | none | Never give it a `NEXT_PUBLIC_` prefix. |
| `afterSignInUrl` | none | no | `'/'` | Where a user goes after sign-in when there is no `return_to` |
| `afterSignOutUrl` | none | no | `'/'` | Where a user goes after sign-out |
| `signInErrorUrl` | none | no | `afterSignOutUrl` | Where a user goes when sign-in fails or is declined, with `?sign_in_error=<code>`. See [Show why a sign-in failed](#show-why-a-sign-in-failed). |
| `authorizationParams` | none | no | none | `organization`, `login_hint`, `acr_values`, `prompt`, `max_age` and `ui_locales` for each sign-in: an object, or a function of the login request. See [Set sign-in parameters](#set-sign-in-parameters). |
| `allowedLoginParams` | none | no | none | The parameters that a link to `/api/auth/login` may carry, such as `['login_hint']` |
| `signOutAllowedOrigins` | none | no | none | Other origins whose pages may sign people out with a POST, for example `['https://portal.example.com']`. See [How sign-out is protected](#how-sign-out-is-protected). |
| `scope` | none | no | `'openid profile email'` | OAuth scopes to request. See [Request more scopes](#request-more-scopes). |
| `authorizationDetails` | none | no | none | RFC 9396 authorization details for each sign-in: a list, or a function of the login request. See [Ask for authorization details](#ask-for-authorization-details). |
| `sessionMaxAge` | none | no | 30 days | Session lifetime, in seconds |
| `sessionRoute` | none | no | `true` (`false` with DPoP) | `false` turns `/api/auth/session` off (404), so that no token reaches page scripts. Only for apps whose browser code does not call LumoAuth. `true` with DPoP is refused |
| `clientAuth` | none | no | from the key | How the application authenticates instead of `clientSecret`. Set by `LUMOAUTH_CLIENT_PRIVATE_KEY`; or pass one, for example an attestation with a function for the headers. See [Run a FAPI 2 sign-in](#run-a-fapi-2-sign-in) |
| `clientPrivateKey` | `LUMOAUTH_CLIENT_PRIVATE_KEY` | no | none | The application's private key (PKCS#8 PEM or a JWK as JSON): `private_key_jwt` with a new assertion per request, and the request-object key. Not with a client secret |
| `clientKeyId` | `LUMOAUTH_CLIENT_KEY_ID` | no | none | `kid` of the registered public key |
| `requestObject` | none | no | `false` | Sign each sign-in into a request object with the private key |
| `dpopPrivateKey` | `LUMOAUTH_DPOP_PRIVATE_KEY` | no | none | The DPoP key: the session's tokens are DPoP-bound. Or pass `dpop`, a signer |
| `responseMode` | none | no | `'query'` | `'jwt'` or `'query.jwt'` asks for a signed authorization response (JARM). The callback then accepts only a `response` parameter that verifies against the organization's keys (signature, issuer, audience, expiry); anything else ends the sign-in with the error code `invalid_response`. Needed for a FAPI 2.0 Advanced application, with `usePar`. `form_post.jwt` and `fragment.jwt` are refused |
| `usePar` | none | no | `false` | Push the authorization request to LumoAuth first (RFC 9126 pushed authorization requests), with `clientSecret` when one is set. The browser then goes to a URL with only `client_id` and `request_uri`. Needed for an application with "Require PAR" or a FAPI profile. A refused push throws, so Next.js answers `500` and logs the error |

The public values use the `NEXT_PUBLIC_` prefix, so the client provider and the server read the
same names. The two secrets do not, because Next.js puts every `NEXT_PUBLIC_` value into the
browser bundle. A missing required value throws an error that names it. An empty variable counts
as unset.

Pass the same overrides everywhere when you do not use environment variables:

```ts
const config = { scope: 'openid profile email authz:read', afterSignInUrl: '/dashboard' };
export const { GET, POST } = createRouteHandler(config);
// …and in proxy.ts (middleware.ts before Next.js 16): lumoAuthMiddleware({ ...config, protect: ['/dashboard/:path*'] })
```

## Guides

### Read the session in server code

`auth()` works in server components, route handlers and server actions. It reads and decrypts
the cookie, with no network call.

```tsx
import { auth } from '@lumoauth/nextjs/server';

const { isSignedIn, userId, getToken, expiresAt, isStale } = await auth();
```

| Field | Meaning |
|---|---|
| `isSignedIn` | The user has a live **session**. This stays `true` when only the access token has expired. |
| `userId` | The user's OIDC subject (`sub`), or `null` |
| `getToken()` | The access token, or `null` when it has expired and nothing refreshed it |
| `tokenType` | `DPoP` for a DPoP-bound token, `Bearer` otherwise, `null` when signed out |
| `fetch(url, init?)` | `fetch` with the session's token: `Authorization: Bearer`, or with DPoP `Authorization: DPoP` and a new proof for every request. The token goes to LumoAuth and to the origins in `init.allowedOrigins`. Rejects with `LumoAuthAuthenticationError` when there is no fresh token |
| `expiresAt` | When the access token expires, in epoch milliseconds |
| `isStale` | `true` when the session is live but the access token has expired. This happens only on routes without the middleware. |
| `authorizationDetails` | The RFC 9396 authorization details that LumoAuth granted at sign-in, or `null`. See [Ask for authorization details](#ask-for-authorization-details). |

`currentUser()` returns the user's profile from the OIDC UserInfo endpoint, or `null`. It makes a
network call each time, so use `auth()` when the subject is enough. A failed UserInfo call
returns `null` and leaves the session alone.

### Show why a sign-in failed

When a person declines, or a sign-in fails, the callback route sends them to `signInErrorUrl` with
a code. Without the option they go to `afterSignOutUrl` with the same code. A session that the
person already had stays.

```ts
export const { GET, POST } = createRouteHandler({ signInErrorUrl: '/sign-in-error' });
```

```tsx
// app/sign-in-error/page.tsx
import { Suspense } from 'react';
import type { SignInErrorCode } from '@lumoauth/nextjs/server';

type Props = { searchParams: Promise<{ sign_in_error?: SignInErrorCode }> };

export default function Page({ searchParams }: Props) {
  return (
    <main>
      <Suspense>
        <Reason searchParams={searchParams} />
      </Suspense>
      <a href="/api/auth/login">Try again</a>
    </main>
  );
}

async function Reason({ searchParams }: Props) {
  const { sign_in_error } = await searchParams;
  return <p>{sign_in_error === 'access_denied' ? 'You did not finish the sign-in.' : 'The sign-in did not work.'}</p>;
}
```

| Code | Meaning |
|---|---|
| `access_denied` | The person declined, or may not use the application |
| `login_required`, `consent_required`, `interaction_required`, `account_selection_required` | `prompt=none` was asked, and a page is needed |
| `unmet_authentication_requirements` | The level in `acr_values` was not reached |
| `temporarily_unavailable` | LumoAuth could not answer. Try again later |
| `sign_in_expired` | No sign-in was started in this browser in the last 10 minutes |
| `invalid_state` | The callback belongs to another sign-in |
| `invalid_response` | The signed response did not verify |
| `exchange_failed` | LumoAuth refused the code or your client credential, or its answer could not be read |
| `sign_in_failed` | Any other reason |

The codes are fixed, and text from the URL is never passed on. Anyone can write an address with
one of them, so show your own sentence for each code and base no decision on it. The page must not
need a sign-in; otherwise a person who declines is sent to the sign-in again.

### Set sign-in parameters

`authorizationParams` sets parameters for every sign-in, or for one request:

```ts
export const { GET, POST } = createRouteHandler({
  authorizationParams: (request) => ({
    organization: request.headers.get('host')?.startsWith('globex.') ? 'globex' : undefined,
  }),
});
```

To let a link carry a parameter, such as `/api/auth/login?login_hint=ada@example.com`, name it in
`allowedLoginParams`. The names are `organization`, `login_hint`, `acr_values` and `prompt`:

```ts
export const { GET, POST } = createRouteHandler({ allowedLoginParams: ['login_hint', 'acr_values'] });
```

- A parameter that `authorizationParams` sets wins over the link.
- `acr_values` in a link counts only when the link is on a page of your app. A link on another
  site, in an email or in the address bar cannot ask for a weaker sign-in.
- An action that needs a second factor must check the `acr` claim of the session's token. A link
  without the parameter also starts a sign-in.

### Protect pages

Choose one of two ways, or use both.

**In the middleware.** Matching paths redirect signed-out visitors to
`/api/auth/login?return_to=<path>`.

```ts
export default lumoAuthMiddleware({
  protect: ['/dashboard/:path*', /^\/settings/],   // patterns, regular expressions, or a function
});
```

| In a pattern | Matches | Example |
|---|---|---|
| `:name` | one path segment | `/projects/:id/settings` |
| `:name?` | no segment or one | `/docs/:page?` |
| `:name+` | one segment or more | `/files/:path+` |
| `:name*` | any number of segments | `/dashboard/:path*` includes `/dashboard` |
| `*` | any text | `/admin/*` |

A pattern that can match no path throws `LumoAuthConfigError` when the app starts. Examples are a
pattern without `/` at the start, or with `(`, `{` or `[`. Use a regular expression for such a rule.

A page that needs a session also calls `protectPage()`, above all a page on a dynamic route. That
check runs in the page itself and does not depend on a pattern or on the `matcher`.

**In the page.** `protectPage()` redirects a signed-out visitor to sign-in. Otherwise it returns
the same object as `auth()`.

```tsx
// app/dashboard/page.tsx
import { Suspense } from 'react';
import { protectPage } from '@lumoauth/nextjs/server';

export default function Page() {
  return (
    <Suspense>
      <Dashboard />
    </Suspense>
  );
}

async function Dashboard() {
  const { userId } = await protectPage({ returnTo: '/dashboard' });
  return <p>Signed in as {userId}</p>;
}
```

These checks only confirm that a valid session cookie exists. They do not protect your data on
their own. Your API must still check the token and the user's permissions.

### Call LumoAuth or your API with the user's token

`getToken()` returns the user's access token in server code. Use it with
[`@lumoauth/client`](../client/README.md) to run checks as that user:

```ts
// app/api/documents/[id]/route.ts
import { auth, resolveConfig } from '@lumoauth/nextjs/server';
import { LumoAuth } from '@lumoauth/client';

export async function DELETE(req: Request) {
  const token = (await auth()).getToken();
  if (!token) return new Response('Unauthorized', { status: 401 });

  const { domain, orgId } = resolveConfig();
  const lumo = new LumoAuth({ baseUrl: domain, orgId, token });
  if (!(await lumo.permissions.check('document.delete'))) {
    return new Response('Forbidden', { status: 403 });
  }
  // …delete the document
  return new Response(null, { status: 204 });
}
```

Middleware does not run on API routes unless your `matcher` includes them. If it does not,
`getToken()` can return `null` on an API route after the token expires. The example `matcher`
above covers API routes.

To call your own API, `auth().fetch()` adds the token for you, and a DPoP proof when the session
is DPoP-bound. List the origin of the API in `allowedOrigins`:

```ts
const answer = await (await auth()).fetch('https://api.example.com/ledger', {
  allowedOrigins: ['https://api.example.com'],
});
```

Without the list, the token goes to LumoAuth only. A URL with another origin rejects with
`LumoAuthValidationError`, and nothing is sent. An entry is an exact origin without a path, with
`https`, or `http` for a loopback host.

### Use components and hooks in client components

Wrap the app in `<LumoAuthNextProvider>`. It takes the same props as `<LumoAuthProvider>` from
`@lumoauth/react`, except `storage`, plus `basePath`. `domain` is optional and defaults to
`https://app.lumoauth.dev`.

```tsx
// app/providers.tsx
'use client';
import { LumoAuthNextProvider } from '@lumoauth/nextjs';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <LumoAuthNextProvider
      domain={process.env.NEXT_PUBLIC_LUMOAUTH_URL}
      orgId={process.env.NEXT_PUBLIC_LUMOAUTH_ORG_ID!}
      clientId={process.env.NEXT_PUBLIC_LUMOAUTH_CLIENT_ID!}
    >
      {children}
    </LumoAuthNextProvider>
  );
}
```

```tsx
// app/layout.tsx
import { Providers } from './providers';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body><Providers>{children}</Providers></body>
    </html>
  );
}
```

```tsx
// any client component
'use client';
import { useUser, UserAvatar, Protect } from '@lumoauth/nextjs';

export function Header() {
  const user = useUser();
  if (!user) return <a href="/api/auth/login">Sign in</a>;
  return (
    <>
      <UserAvatar /> {user.displayName}
      <Protect permission="admin.dashboard"><a href="/admin">Admin</a></Protect>
      <a href="/api/auth/logout">Sign out</a>
    </>
  );
}
```

| Prop | Default | Description |
|---|---|---|
| `basePath` | `'/api/auth'` | Where you mounted the route handler. The provider reads `<basePath>/session` and calls `<basePath>/logout`. |
| `domain`, `orgId`, `clientId`, … | | As for `<LumoAuthProvider>`; see the [React README](../react/README.md#configuration) |

Start sign-in and sign-out with links to `/api/auth/login` and `/api/auth/logout`. Do not use
`signIn()`, `<SignIn>`, `<SignInButton>` or `<RedirectToSignIn>` with this provider. Those start
a sign-in in the browser, and the cookie storage cannot save tokens that the browser receives.

### Request more scopes

Some LumoAuth calls need a scope on the user's token. For example, listing the user's
permissions needs `authz:read`, and ABAC checks need `abac:read`. Add the scopes to `scope`, and
allow them on the OAuth client:

```ts
export const { GET, POST } = createRouteHandler({
  scope: 'openid profile email authz:read abac:read',
});
```

The new scopes apply after the user signs in again. The full table is in the
[client README](../client/README.md#scopes).

### Ask for authorization details

A scope names a kind of access. Authorization details (RFC 9396) describe one action exactly,
for example the payment of one order. Give them as `authorizationDetails`: a list of
objects, each with a `type` that the application may request. A function of the login request
picks them for each sign-in; `undefined` asks for none.

```ts
export const { GET, POST } = createRouteHandler({
  authorizationDetails: async () => {
    const order = await currentOrder();          // your own server code
    return order ? [{ type: 'payment_initiation', actions: ['initiate'], identifier: order.id }] : undefined;
  },
});

// Later, in server code:
const { authorizationDetails } = await auth();   // what the person approved, or null
```

The route handler sends the list as the `authorization_details` parameter, in the pushed request
with `usePar`, or as an array claim of the request object with `requestObject`. It checks only
that each object has a non-empty `type`. LumoAuth checks the rest: it reads the common members of
RFC 9396 (`actions`, `locations`, `datatypes`, `identifier`, `privileges`). A list is checked with the
config, the result of a function on each sign-in (a wrong one throws, so Next.js answers `500`).
The granted details are sealed into the session cookie, and a refresh that returns none keeps
them. They count toward the cookie's size of about 4 KB, together with the tokens. Build the
details on your server, not from the query string of `/api/auth/login`, which any site can link to.

### How sign-out is protected

The route handler holds the ID token, so `/api/auth/logout` ends the LumoAuth session without
asking. To keep another site from signing people out with a link or a hidden form, the route
looks at what the browser reports:

| Request | Answer |
|---|---|
| GET with `Sec-Fetch-Site: same-origin` (a link on your own pages) or `none` (an address typed in, a bookmark) | Signs out at once |
| Any other GET: `cross-site`, `same-site`, or no `Sec-Fetch-Site` header | A small page, "Do you want to sign out?", with a button that POSTs to the same address (`return_to` included). Nothing changes until the person clicks |
| POST whose `Origin` is your app's origin, or with no `Origin` (or `Origin: null`) and `Sec-Fetch-Site: same-origin` | Signs out |
| Any other POST | `403` `forbidden` |

The page is never cached and cannot be framed. A sign-out link on your own pages, and the
provider's `signOut()`, work as before. Your app's origin is the origin of a pinned `redirectUri`
when one is set. Otherwise it is the public address of the request, from `Host`,
`X-Forwarded-Host` and `X-Forwarded-Proto` (see [The callback URL](#the-callback-url)), not the
address that Next.js listens on. A page of another site cannot set these headers. If pages
on another origin of yours must sign people out, list it in `signOutAllowedOrigins`: a POST from
there signs out. A link from there still shows the page, because a browser sends no `Origin`
with a link.

### The callback URL

The route handler sends `<origin>/api/auth/callback` as the redirect URI. `<origin>` is the
address in the browser. The handler reads it from the `X-Forwarded-Host` and
`X-Forwarded-Proto` headers, which Next.js sets on every request, or from the `Host` header.
`request.url` is not used, because a Next.js server behind a proxy sees its own address there,
such as `http://localhost:3000`. Auth.js and nextjs-auth0 read the same headers.

So one build signs in on `http://localhost:3000`, on a preview deployment and in production.
For each address, register two URLs on the OAuth client:

| Portal field | Value |
|---|---|
| **Configuration → Redirect URIs** | `<origin>/api/auth/callback` |
| **Configuration → Logout → Post-logout redirect URIs** | `<origin>/` (`<origin><afterSignOutUrl>`) |

LumoAuth compares redirect URIs exactly: scheme, host, port and path. When an address is not
registered, LumoAuth shows an **Invalid Redirect URL** page that names the URL to add.

To pin the app to one address, set `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI` to the full callback URL, for
example `https://app.example.com/api/auth/callback`. Its origin then also becomes the origin of
the redirects after sign-in and sign-out. Pin it when a proxy in front of the app sends neither
`X-Forwarded-Host` nor the public `Host` header.

A pinned callback can be on another path. The Starter App of an organization allows
`http://localhost:3000/auth/callback`, so an application that signs in with it sets
`NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI=http://localhost:3000/auth/callback` and mounts the callback there:

```ts
// app/auth/callback/route.ts
import { createRouteHandler } from '@lumoauth/nextjs/server';

export const GET = createRouteHandler().callback;
```

The login, session and logout routes stay at `/api/auth/…`.

### Keep your own sign-in

An application that signs people in with its own identity provider, for example Clerk, Auth0
or Auth.js, does not need the provider and the route handler of this package. Its agent still
acts for the signed-in user. `agentTokenForUser()` takes a function that returns the user's JWT
from your sign-in library, and returns the agent's token for that user:

```ts
// app/api/chat/route.ts
import { agentTokenForUser } from '@lumoauth/nextjs/server';

export async function POST(request: Request) {
    const token = await agentTokenForUser(() => userJwtOfYourSignInLibrary(request), { scope: 'invoices:read' });
    if (!token) return new Response('Sign in first', { status: 401 });
    // The agent calls your API or your MCP server with this token.
}
```

`userJwtOfYourSignInLibrary` stands for the call of your own library that returns the session
token or the ID token of the user as a JWT, or `null` when nobody is signed in. This package
imports no package of an identity provider.

The organization registers the identity provider first, in the portal under **Users from your
identity provider**. LumoAuth refuses the token of an identity provider that is not
registered there, with a `LumoAuthApiError` whose `body.error_description` and `body.error_uri`
say why.

The agent is `new LumoAgent()` of `@lumoauth/agent`: it reads `LUMOAUTH_URL`, `LUMOAUTH_ORG_ID`
and the enrollment that `npx lumoauth init` stored. Pass `agent` in the options to use
another one. In the token, `sub` is LumoAuth's id of the user, `act` is the agent, and
`subject_origin` holds the issuer and the subject of your identity provider.

The answer is kept in the memory of the process for the same user token, scope and resource.
It is kept until 30 seconds before the token expires, or before the user's token expires
when that is earlier. `cache: false` asks LumoAuth on every call. The helper runs in the
Node.js runtime, not in the edge runtime.

### Use a custom domain

An organization can serve LumoAuth on its own domain, for example `https://auth.acme.com`. Set
one variable. This package names its variables `NEXT_PUBLIC_LUMOAUTH_…`, so the variable is
`NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN`:

```bash
# .env.local
NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN=auth.acme.com
NEXT_PUBLIC_LUMOAUTH_CLIENT_ID=your-client-id
LUMOAUTH_SECRET=replace-with-64-hex-characters
```

The server functions read it: `createRouteHandler()`, `lumoAuthMiddleware()`, `auth()`,
`currentUser()`, `withPoppySession()` and `verifyPoppyRequest()`. Each one also takes
`customDomain` in its config. The client provider `<LumoAuthNextProvider>` reads the same
variable (and `NEXT_PUBLIC_LUMOAUTH_URL` for `domain`), so the browser and the route handler
use the same address. A `customDomain` prop wins over the variable:

```tsx
// app/providers.tsx
'use client';
import { LumoAuthNextProvider } from '@lumoauth/nextjs';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <LumoAuthNextProvider clientId={process.env.NEXT_PUBLIC_LUMOAUTH_CLIENT_ID!}>
      {children}
    </LumoAuthNextProvider>
  );
}
```

- `/api/auth/login` redirects to `https://auth.acme.com/api/v1/oauth/authorize`. The token
  exchange, the token refresh and sign-out use the domain too.
- No address has the `/orgs/{orgId}` segment, so `NEXT_PUBLIC_LUMOAUTH_ORG_ID` is not needed.
  When it is set too, the package never puts it in an address.
- The custom domain wins over `NEXT_PUBLIC_LUMOAUTH_URL`. No request goes to that address,
  and `resolveConfig().domain` holds the custom domain.
- The issuer is the bare domain, `https://auth.acme.com`.
- The value is a host name or an `https://` origin. `http://` is accepted only for `localhost`,
  `127.0.0.1` and `[::1]`. A value with a path, a query, a fragment or credentials throws
  `LumoAuthConfigError`. An empty variable counts as unset.

The callback URL does not change: it is an address of your app. See
[The callback URL](#the-callback-url).

### Verify requests from personal agents

A personal agent that follows the [Personal Agent Protocol](https://personalagentprotocol.org)
sends the `Poppy-Session` header to your API. `withPoppySession()` wraps a route handler. It asks
LumoAuth who the request is from, and it runs your handler only for a verified request.

LumoAuth is asked with the client ID and the client secret of a confidential application. That
application's allowed scopes must include **`poppy:verify`**. Add the scope under
**Applications** in the portal. The values come from `NEXT_PUBLIC_LUMOAUTH_ORG_ID`,
`NEXT_PUBLIC_LUMOAUTH_CLIENT_ID` and `LUMOAUTH_CLIENT_SECRET`, and from
`NEXT_PUBLIC_LUMOAUTH_URL` for the EU region. `LUMOAUTH_SECRET` is not needed here.

```ts
// app/api/orders/route.ts
import { withPoppySession } from '@lumoauth/nextjs/server';

export const GET = withPoppySession(
  { publicOrigin: process.env.PUBLIC_ORIGIN!, requiredScope: 'orders:read' },
  async (request, { poppy }) => {
    // poppy.clientId, poppy.userId, poppy.session.id, poppy.account
    return Response.json({ account: poppy.account!.sub, orders: [] });
  },
);
```

The handler gets the verification as `context.poppy`, next to `context.params`. To type the
route parameters, pass the context type as the second type argument:
`withPoppySession<Request, { params: Promise<{ id: string }> }>(options, handler)`.

| Option | Default | Description |
|---|---|---|
| `publicOrigin` | required | The address that personal agents call, for example `https://shop.example.com`. It may carry a base path. |
| `requiredScope` | none | The scopes that the route needs: a string or a list |
| `resource` | none | The resource identifier of your service, when it takes only tokens issued for it |
| `allowReplay` | `false` | `true` accepts a Session JWT that was verified before |
| `onError` | one `console.error` line | `(error, request) => void`, called with the SDK error when a request could not be verified, before the personal agent gets `503` |
| `domain`, `orgId`, `clientId`, `clientSecret` | the environment | Use them when the application with `poppy:verify` is not the OAuth client of your sign-in |
| `customDomain` | `NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN` | The organization's own domain. It replaces `domain` and `orgId`. |
| `lumo` | none | A `LumoAuthBackend` that is configured with `clientId` and `clientSecret`. It replaces the four options above. |

`withPoppySession()` throws `LumoAuthConfigError` when `publicOrigin` is missing. It throws
when the route module is loaded. The credentials are read at the first request.

**`publicOrigin` comes from configuration.** A Session JWT names the address that the personal
agent called, and a `Host` header is whatever the caller sent. The helpers never read the `Host`
header or the `X-Forwarded-*` headers. They build the URL from `publicOrigin` and the path of
`request.url`, without the query. Next.js removes a `basePath` of `next.config` from
`request.url`. With `basePath: '/shop'`, set `publicOrigin` to `https://shop.example.com/shop`.

**The three outcomes.**

- **Verified.** Your handler runs with `context.poppy`. `poppy.account` is `null` for a
  signed-out request. Find account data with `poppy.account.sub`, never with `poppy.userId`.
- **Refused.** LumoAuth returns the exact response for the personal agent. The wrapper returns
  that response unchanged: its status, its headers and its body. Your handler does not run.
- **Not verified.** LumoAuth could not be reached, or it rejected your own application (401,
  403, 404 or 429; a 404 while the Personal Agent Protocol is switched off for the
  organization). Such an answer is about your service, so nothing of it is relayed. The wrapper
  returns `503` with `{"error":"temporarily_unavailable"}`, and your handler does not run. The
  `onError(error, request)` option gets the SDK error; without it, one `console.error` line names
  the cause. A missing credential (`LumoAuthConfigError`) and any other error are thrown.

`verifyPoppyRequest()` is the same check as a function, for a handler that needs more control.
It returns the verification, or the `Response` to return:

```ts
// app/api/cart/route.ts
import { verifyPoppyRequest } from '@lumoauth/nextjs/server';

export async function GET(request: Request) {
  const poppy = await verifyPoppyRequest(request, { publicOrigin: process.env.PUBLIC_ORIGIN! });
  if (poppy instanceof Response) return poppy;
  return Response.json({ session: poppy.session.id, signedIn: poppy.signedIn });
}
```

To look up or end a Session, use the `poppy` namespace itself. It needs no `secretKey`:

```ts
import { PoppyModule } from '@lumoauth/nextjs/server';

const poppy = new PoppyModule({
  baseUrl: 'https://app.lumoauth.dev',
  orgId: process.env.NEXT_PUBLIC_LUMOAUTH_ORG_ID!,
  clientId: process.env.NEXT_PUBLIC_LUMOAUTH_CLIENT_ID,
  clientSecret: process.env.LUMOAUTH_CLIENT_SECRET,
});

export async function sessionState(personalAgent: string, sid: string) {
  return poppy.getSessionStatus(personalAgent, sid);
  // { status: 'active' | 'ended' | 'unknown', userId, agentId, account, signedIn, lastSeenAt }
}

export async function endSession(personalAgent: string, sid: string) {
  const { ended } = await poppy.endSession(personalAgent, sid);
  return ended; // false when the Session had ended before
}
```

A handler that calls `poppy.verifyRequest()` itself relays a refusal with
`poppyRefusalResponse(result)`. The
[workspace guide](../../README.md#verify-requests-from-personal-agents) describes the namespace,
and the guide to
[Session verification](https://docs.lumoauth.dev/agents/personal-agent-protocol-verify)
lists every check and every refusal.

### Protect an API route with a bearer token

An API route that other applications or agents call with an access token
(`Authorization: Bearer …`, or `DPoP …`) uses `withAccessToken()`. The token is verified in your
process, against the organization's keys.

```ts
// app/api/documents/route.ts
import { withAccessToken } from '@lumoauth/nextjs/server';

export const GET = withAccessToken(
  { audience: 'https://api.example.com', requiredScopes: ['documents:read'] },
  async (request, { principal }) => Response.json({ user: principal.sub, client: principal.clientId }),
);
```

`audience` is the Resource URI of your API: the value that a client sends as `resource` when it
asks for a token, and that the token carries in `aud`. You can set it with `LUMOAUTH_AUDIENCE`
in place of the option. The audience is required: without it, the route module throws
`LumoAuthConfigError` when it loads. A token that LumoAuth issued for another API is refused.

For each request the handler runs only when the token is a signed JWT of the type `at+jwt`,
the signature verifies, `iss` is the organization's issuer, `aud` contains your audience, the
token is not expired and is not a portal test token, and a DPoP-bound token comes with a valid
proof. UserInfo is not called: it says nothing about the audience of your API.

| Option | Default | Description |
|---|---|---|
| `audience` | `LUMOAUTH_AUDIENCE` | Required. The Resource URI of this API |
| `requiredScopes` | none | Scopes that every request must carry, all of them: a list or one space-separated string |
| `orgId` | `LUMOAUTH_ORG_ID`, then `NEXT_PUBLIC_LUMOAUTH_ORG_ID` | The organization slug |
| `baseUrl` | `LUMOAUTH_URL`, then `NEXT_PUBLIC_LUMOAUTH_URL`, then `https://app.lumoauth.dev` | The LumoAuth address |
| `customDomain` | `LUMOAUTH_CUSTOM_DOMAIN`, then `NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN` | On a custom domain the issuer is the bare domain |
| `requireDpop` | `false` | Refuse every token that is not DPoP-bound |
| `publicOrigin` | the origin of `request.url` | The address that clients use, for an API behind a proxy |
| `resourceMetadata` | none | The URL of your protected resource metadata, added to `WWW-Authenticate` |
| `replayCache` | in memory | A store for used DPoP proofs, for an API that runs in several processes |
| `dpopMaxAgeSeconds` | `60` | The oldest DPoP proof that is accepted, in seconds. At most 300; a higher value throws `LumoAuthConfigError` |

`principal` holds the verified claims: `sub`, `scopes`, `clientId`, `isAgent`, `agentId`, `act`,
`roles`, `capabilities`, `authorizationDetails`, `claims`, and `token` (the raw token, which
`JSON.stringify` and `console.log` leave out).

A refused request gets `401` with `WWW-Authenticate` and the error `invalid_token`, `403`
`insufficient_scope` (the header names the scopes), or `503` when the organization's keys cannot
be read. The answer does not say which check failed. The check uses `node:crypto`, so the route
runs on the Node.js runtime (the default), not on the Edge runtime.

`withBearerToken()` and `verifyBearerRequest()` are the earlier form of this check and still
work. They take the audience as `resource`, do not read `LUMOAUTH_AUDIENCE`, and hand the handler
the claims as `token`.

The error classes of the SDK are exported from both entry points: from `@lumoauth/nextjs` for
client components and from `@lumoauth/nextjs/server` for route handlers and server components.
Import them from `/server` in server code; there, a class from the client entry is a client
reference, and `instanceof` does not match.

### Run a FAPI 2 sign-in

An application with the FAPI 2.0 Advanced profile signs its requests and receives signed
answers. The route handler then needs four things:

- the application's private key, for `private_key_jwt`: the handler signs a new client assertion
  for every request (the push, the code exchange, the refresh, the revocation);
- `requestObject: true`: each sign-in is a request object signed with the same key, sent with
  `usePar`;
- `responseMode: 'jwt'`: the callback verifies the signed response;
- a DPoP key: the push, the code exchange and the refresh carry a proof, so the tokens are
  DPoP-bound, and `auth().fetch()` and `currentUser()` send a proof with every request.

```bash
# .env.local (server only, never NEXT_PUBLIC_)
LUMOAUTH_CLIENT_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----"
LUMOAUTH_CLIENT_KEY_ID=ledger-web-2026-11
LUMOAUTH_DPOP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----"
```

```ts
// app/api/auth/[...lumoauth]/route.ts
export const { GET, POST } = createRouteHandler({ usePar: true, requestObject: true, responseMode: 'jwt' });
```

Register the public half of the client key on the application (its key set), and pass the
same options to `lumoAuthMiddleware()`. The keys are PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----`)
or a private JWK as JSON. Signing uses Web Crypto, so the middleware refreshes on the edge
runtime too. Use the same DPoP key on every instance and for as long as the sessions: a token is
bound to it.

With DPoP, the session route is off (`404`): a DPoP-bound token is of no use to page scripts,
which do not hold the key. Setting `sessionRoute: true` with DPoP is refused.

These combinations throw when the config is read: a client secret next to a private key (or
another `clientAuth`), a fixed assertion string or attestation pair in `clientAuth` (each works for
one request), and `requestObject: true` without a private key.

## How the session is protected

The cookie is encrypted and authenticated with AES-256-GCM, using a key derived from
`LUMOAUTH_SECRET`. The browser can neither read nor change it. A changed cookie fails the check
and counts as no session.

The cookie is encrypted, not only signed, because it holds the refresh token. The
`/api/auth/session` route returns the access token and its expiry time to the client provider,
so that the browser hooks can call LumoAuth: page scripts can read that access token. The route
never returns the refresh token or the ID token. The sign-out of `<LumoAuthNextProvider>` goes to
`/api/auth/logout`, which sends the ID token to LumoAuth from the server. When your browser code
does not call LumoAuth (you use only `auth()`, `currentUser()`, `protectPage()` and the
middleware), set `sessionRoute: false`: the route then answers `404`, and no token reaches page
scripts.

`auth()` does not check the access token's signature against LumoAuth's keys. The token can only
be in the cookie because this package stored it there after a successful code exchange.

The sign-in step stores the PKCE verifier, the `state` and the `return_to` path in a second
encrypted cookie, `__Host-lumo_pkce` (`lumo_pkce` on `http://`), for 10 minutes. `return_to` accepts only paths on your own site.

## Sessions and access tokens

| | Lifetime | Meaning |
|---|---|---|
| Session | `sessionMaxAge`, 30 days by default | The user is signed in. |
| Access token | about an hour, set by LumoAuth | A credential for calling APIs |

`auth().isSignedIn` describes the session. A user whose access token expired a minute ago is
still signed in, and the token only needs replacing.

The middleware replaces it. When the access token expires within 60 seconds, the middleware
uses the refresh token to get a new one. It stores the result in the cookie before the page
renders. A response that sets or deletes the cookie has `Cache-Control: private, no-store` and
`CDN-Cache-Control: no-store`, so no cache keeps it. Install it even when you protect no paths:

```ts
export default lumoAuthMiddleware();   // refresh only
```

When LumoAuth refuses the refresh token, the session ends, and a protected page goes to the sign-in.
Any other failure leaves the session cookie as it is. A protected page and `/api/auth/session` then
answer `503` `temporarily_unavailable` when LumoAuth could not answer. They answer `502`
`server_error` when LumoAuth refused your client credential or sent an answer that could not be
read. The reason is in your server's log. An unprotected page renders, and `isStale` is `true`.

The refresh must happen in middleware for two reasons:

- In Next.js, only middleware, route handlers and server actions can write cookies. A server
  component cannot store a new token.
- LumoAuth rotates refresh tokens. Each refresh returns a new refresh token, and the old one stops
  working. A refresh whose result is not saved would break the session on the next request.

So `auth()` never refreshes. It returns `getToken() === null` and `isStale === true` instead.

The middleware writes the new cookie on the response, but the page reads the request. So the
middleware also forwards the new session in a request header (`x-lumo-session`), which `auth()`
reads first. The new token is therefore available on the same request.

## API reference

**`@lumoauth/nextjs/server`** (marked `server-only`; importing it from a client component fails
the build)

| Export | Description |
|---|---|
| `auth(config?)` | Returns `{ userId, isSignedIn, getToken, tokenType, fetch, expiresAt, isStale }` from the cookie |
| `currentUser(config?)` | Returns the UserInfo profile, or `null` |
| `protectPage({ returnTo? })` | Redirects to sign-in without a session; otherwise returns `auth()` |
| `createRouteHandler(config?)` | Returns `{ GET, POST }` for `app/api/auth/[...lumoauth]/route.ts`, and `callback` for a pinned callback on another path (see [The callback URL](#the-callback-url)) |
| `agentTokenForUser(getUserToken, { agent?, scope?, resource?, cache? })` | The agent's token for the user of your own sign-in library, or `null` when the function returns no token. See [Keep your own sign-in](#keep-your-own-sign-in) |
| `forgetAgentTokens(agent?)` | Forgets the tokens that `agentTokenForUser()` keeps for an agent. Without an agent: those of the default agent, and the default agent itself |
| `lumoAuthMiddleware(options?)` | Refresh and route protection. Options: `protect` (patterns such as `/dashboard/:path*`, regular expressions, or a function of the request) and `refresh` (default `true`), plus any config value. |
| `resolveConfig(overrides?)` | Merges overrides with the environment and checks the required values |
| `SESSION_COOKIE` | `'lumo_session'`, the session cookie on `http://` |
| `SECURE_SESSION_COOKIE` | `'__Host-lumo_session'`, the session cookie on `https://` |
| `SIGN_IN_ERROR_PARAM` | `'sign_in_error'`, the query parameter with the reason of a failed sign-in |
| `REFRESHED_SESSION_HEADER` | `'x-lumo-session'` |
| `isSessionLive(session)`, `isTokenStale(session)` | Helpers for custom integrations |
| `withPoppySession(options, handler)` | Wraps a route handler that personal agents call. The handler gets `context.poppy`; a refusal is returned unchanged |
| `verifyPoppyRequest(request, options)` | Returns the verification of a verified request, or the `Response` to return for a refused one |
| `poppyRefusalResponse(refusal)` | Builds the `Response` for a refusal from `poppy.verifyRequest()` |
| `PoppyModule` | The `poppy` namespace: `verifyRequest`, `getSessionStatus`, `endSession` |
| `withAccessToken(options, handler)` | Bearer tokens in API route handlers, verified locally with the audience. See [Protect an API route with a bearer token](#protect-an-api-route-with-a-bearer-token) |
| `withBearerToken(options, handler)`, `verifyBearerRequest(request, options)` | The earlier form of the same check, with the audience as `resource` |
| Error classes | `LumoAuthError`, `LumoAuthApiError`, `LumoAuthAuthenticationError`, `LumoAuthPermissionDeniedError`, `LumoAuthNotFoundError`, `LumoAuthRateLimitError`, `LumoAuthBudgetExceededError`, `LumoAuthValidationError`, `LumoAuthConfigError`, `LumoAuthNetworkError`, the approval errors, and `AccessTokenError` (also on the client entry, except `AccessTokenError`) |
| Types | `AgentTokenForUserOptions`, `UserTokenAgent`, `SubjectOrigin`, `AuthObject`, `MiddlewareOptions`, `LumoAuthNextConfig`, `SignInParams`, `LoginLinkParam`, `SignInErrorCode`, `ServerSession`, `PoppyRequestOptions`, `PoppyVerifier`, `PoppyVerification`, `PoppyVerified`, `PoppyRefused`, `PoppySession`, `PoppyAccount`, `PoppySessionStatus`, `PoppyEndSessionResult`, `PoppyModuleConfig` |

**Routes from `createRouteHandler()`** (shown with the default mount point)

| Route | Method | What it does |
|---|---|---|
| `/api/auth/login` | GET | Starts sign-in and redirects to LumoAuth. Accepts `?return_to=/path`, and the parameters that `allowedLoginParams` names. With `usePar`, it pushes the request first and redirects with `client_id` and `request_uri` only. |
| `/api/auth/callback` | GET | Checks `state` (with `responseMode: 'jwt'`, after it verified the signed `response`), exchanges the code, stores the session, and redirects to `return_to`. A failed sign-in goes to `signInErrorUrl` with a fixed code. |
| `/api/auth/session` | GET | Returns `{ accessToken, expiresAt }` for the client provider (`Cache-Control: no-store`). A token that is about to expire is refreshed first, and the new session cookie is set. Returns `null` values without a session or when the refresh is refused (the cookie is then cleared), and `404` with `sessionRoute: false`. |
| `/api/auth/logout` | GET, POST | Revokes the refresh token (or, without one, the access token), clears the cookie, and ends the LumoAuth session through its logout endpoint, with the ID token as `id_token_hint`. LumoAuth then redirects to `?return_to=/path` (same-origin paths only) or to `afterSignOutUrl`. Register each address as a post-logout redirect URI. A request from another site gets a confirmation page or `403` instead (see [How sign-out is protected](#how-sign-out-is-protected)). |

**`@lumoauth/nextjs`** (client)

| Export | Description |
|---|---|
| `LumoAuthNextProvider` | `<LumoAuthProvider>` that reads the session from the route handler |
| Components and hooks | Everything from [`@lumoauth/react`](../react/README.md#api-reference) |
| `LumoAuth` | The browser client from `@lumoauth/client` |

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `@lumoauth/nextjs is missing required config: …` | A required environment variable is not set. | Set the variables named in the message, or pass them as config. |
| `LUMOAUTH_SECRET must be set to at least 32 characters` | The secret is missing or too short. | Generate one with `openssl rand -hex 32`. |
| `getToken()` returns `null` while `isSignedIn` is `true` | The access token expired and no middleware ran on this route. | Install `lumoAuthMiddleware()` and make sure its `matcher` covers the route. |
| `useUser()` stays `null` for a signed-in user, and the browser console shows a CORS error | Client components call LumoAuth from the browser, and your origin is not in the OAuth client's allowed origins. | Add your origin, for example `https://app.example.com`, to the allowed origins of the client. |
| After sign-in the user lands on a page with `?sign_in_error=…` | The sign-in failed. | Look up the code in [Show why a sign-in failed](#show-why-a-sign-in-failed). For `exchange_failed`, check the redirect URI and the client secret. |
| After sign-out the user is still signed in at LumoAuth | `<origin><afterSignOutUrl>` is not a registered post-logout redirect URI. | Register it on the OAuth client. |
| `/api/auth/logout` shows "Do you want to sign out?" | The request came from another site, or the browser sent no `Sec-Fetch-Site` header. | Link to `/api/auth/logout` from your own pages, or let the person click the button. |
| A sign-out POST answers `403 forbidden` | Its `Origin` is not the app's origin. | For another origin of yours, add it to `signOutAllowedOrigins`. |
| LumoAuth shows **Invalid Redirect URL** | The callback URL of this address is not registered. | Add the URL that the page names under **Configuration → Redirect URIs**. See [The callback URL](#the-callback-url). |
| After sign-in the browser goes to `http://localhost:3000` instead of the public address | A proxy in front of the app sends neither `X-Forwarded-Host` nor the public `Host`. | Set `NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI` to the public callback URL. |
| The login page does not load inside a preview frame | LumoAuth's login page cannot be shown in a frame, and the session cookie is not sent in a frame of another site. | Open the app in its own browser tab. |
| A `403` with `requiredScopes`, such as `['authz:read']` | The token lacks a scope. | Add the scope to `scope` and sign in again. |
| Hooks show the user as signed out after `<SignInButton>` | A browser sign-in cannot save tokens into the cookie session. | Link to `/api/auth/login` instead. |
| The cookie stops working after you change `LUMOAUTH_SECRET` | The old cookie cannot be decrypted. | This is expected. The middleware clears the cookie and the user signs in again. |
| A route behind `withPoppySession()` answers `500` with a `LumoAuthConfigError` in the log | The client ID or the client secret is not set. | Set the variables named in the message. The application needs the `poppy:verify` scope. |
| Every personal agent gets `invalid_session` with "signed for another URL (htu)" | `publicOrigin` is not the address that personal agents call, or the app has a `basePath`. | Set `publicOrigin` to the public address, and add the `basePath` to it. |

## Limitations

- Only the App Router is supported. The Pages Router is not supported yet.
- Without the middleware, `getToken()` returns `null` after the access token expires. The session
  stays valid, but you get no token until a refresh runs.
- `@lumoauth/nextjs/server` is marked `server-only`. A script or a test that imports it in plain
  Node.js runs Node with `--conditions=react-server`, as a React Server environment does; without
  that condition the import is refused on purpose. Functions that read the request (`auth()`,
  `currentUser()`) still need Next.js at run time.

## Versioning and compatibility

This package follows semantic versioning. Its [npm page](https://www.npmjs.com/package/@lumoauth/nextjs)
shows the latest version, and the [release notes](../../release-notes) describe each release.
It needs LumoAuth server API 1.0.0 or newer, Next.js 14 or newer, and React 18 or newer.

## Related packages

| Package | Relationship |
|---|---|
| [`@lumoauth/react`](../react/README.md) | The components and hooks that this package re-exports |
| [`@lumoauth/client`](../client/README.md) | The client underneath, including `cookieStorageAdapter` |
| [`@lumoauth/backend`](../backend/README.md) | For API routes that use your organization's credential instead of the user's token |
| [`@lumoauth/express`](../express/README.md) | Sign-in routes for Express |
| [Workspace README](../../README.md) | How the packages fit together |

More: [Next.js quickstart](https://docs.lumoauth.dev/quickstarts/nextjs/),
[SDK overview](https://docs.lumoauth.dev/developer/sdks/), and the
[example app](../../examples/nextjs/README.md), which has server-rendered `/ssr` pages.

## Licence

[MIT](./LICENSE)
