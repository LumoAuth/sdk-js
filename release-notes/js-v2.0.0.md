# LumoAuth JavaScript SDK v2.0.0 (`js-v2.0.0`)

**Release Date:** December 16, 2026  
**Tag:** `js-v2.0.0`

## Packages Updated

| Package | Version |
| :--- | :--- |
| `@lumoauth/agent` | `2.0.0` |
| `@lumoauth/backend` | `2.0.0` |
| `@lumoauth/client` | `2.0.0` |
| `@lumoauth/express` | `2.0.0` |
| `@lumoauth/nextjs` | `2.0.0` |
| `@lumoauth/react` | `2.0.0` |
| `@lumoauth/shared` | `2.0.0` |
| `create-lumo-agent` | `2.0.0` |

All eight packages have changes. These notes cover every change since `js-v1.8.1`.

This is a major version because sign-in, sign-up and sign-out behave differently in `@lumoauth/react`, `@lumoauth/express` and `@lumoauth/nextjs`, and because `handleCallback()` in `@lumoauth/react` now returns a value. Read [Upgrade Notes](#upgrade-notes) before you upgrade.

The Workload Authorization Grant calls need a LumoAuth server that issues these grants at `POST /orgs/{orgId}/api/v1/oauth/token`, with `requested_token_type=urn:ietf:params:oauth:token-type:wag`.

---

## Highlights & Fixes

### 1. Workload Authorization Grant (`@lumoauth/agent`, `@lumoauth/shared`, `@lumoauth/backend`, `@lumoauth/client`)

An agent can now get an access token from another authorization server, such as the server of a partner API or an MCP server. LumoAuth issues a grant that names the agent and the other server. The agent then presents the grant at that server.

- **On the agent:** `agent.requestWorkloadGrant(audience, { scopes? })` asks LumoAuth for a grant for the authorization server `audience`. `agent.redeemWorkloadGrant(grant, resource, { tokenEndpoint })` presents the grant at that server and returns its `TokenResponse`.
- **On `lumo.auth` (`AuthModule`):** `requestWorkloadGrant(subjectToken, audience, { scopes?, subjectTokenType?, dpop? })` takes the agent's access token. `redeemWorkloadGrant(grant, resource, { scopes?, dpop?, tokenEndpoint? })` sends the grant to the organization's own token endpoint, or to `tokenEndpoint`. Neither call uses client authentication.
- **New types and constants:** `WorkloadGrant` (`grant`, `expiresIn`, `scope`, `audience`), `RequestWorkloadGrantOptions`, `RedeemWorkloadGrantOptions`, and `WORKLOAD_GRANT` with `TOKEN_TYPE`, `ASSERTION_TYPE`, `GRANT_TYPE` and `GRANT_PROFILE`. `@lumoauth/agent`, `@lumoauth/backend` and `@lumoauth/client` export them too.
- **Checks before any request:** `tokenEndpoint` must be an absolute `https://` URL without a fragment. An answer without a grant of type `WORKLOAD_GRANT.TOKEN_TYPE` throws.

```ts
const grant = await agent.requestWorkloadGrant('https://auth.tickets.example');

const token = await agent.redeemWorkloadGrant(grant, 'https://tickets.example/mcp', {
  tokenEndpoint: 'https://auth.tickets.example/oauth/token',
});
```

See [Workload Authorization Grant](../README.md#workload-authorization-grant-tokens-at-another-authorization-server) in the README.

### 2. Verify an ID Token (`@lumoauth/backend`)

`lumo.auth.verifyIdToken(token, { clientId, nonce })` checks the signature against the organization's JWKS, and the `alg`, `typ`, `iss`, `aud`, `azp`, `exp`, `iat` and `nonce` claims. It returns the claims.

A token that fails a check throws `IdTokenError` with a `code` such as `ID_TOKEN_EXPIRED`. The codes are the same as in the Python SDK. New exports: `IdTokenError`, `IdTokenErrorCode`, `IdTokenClaims` and `VerifyIdTokenOptions`.

### 3. Sign-Out Revokes the Whole Sign-In (`@lumoauth/client`, `@lumoauth/react`, `@lumoauth/express`)

- **`LumoAuthSession.signOut()` (`@lumoauth/client`):** clears the tokens in every tab, then revokes the refresh token. Revoking the refresh token also ends the access tokens of the same sign-in. Without a refresh token, it revokes the access token. The revocation is best-effort: it waits at most 2 seconds, and a failure never keeps the person signed in. It also revokes the refresh tokens of sessions that a sign-in in another tab replaced. A token refresh that finishes after the sign-out no longer signs the person in again.
- **`signOut()` (`@lumoauth/react`):** now uses `LumoAuthSession.signOut()`. Before, it revoked only the access token, and the refresh token stayed valid.
- **`endSessionOnLogout: false` (`@lumoauth/express`):** sign-out now revokes the refresh token (or the access token) as well. Before, it only cleared the local session, and the tokens stayed valid until they expired. The LumoAuth session in the browser still stays, so the next sign-in needs no password.
- **`auth.revokeToken()` (`@lumoauth/client`, `@lumoauth/shared`):** accepts `timeoutMs` (default 5000) and `keepalive`, so that the browser can finish the request while the page unloads.

### 4. Sign-In and Sign-Up Destinations (`@lumoauth/react`)

- **One page per sign-in:** `signInWithRedirect({ afterSignInUrl })`, `signInWithSocial(provider, { afterSignInUrl })` and `signUp(params, { afterSignUpUrl })` name the page for one sign-in. `<SignIn afterSignInUrl>` and `<SignUp afterSignUpUrl>` now work in PKCE mode too. The address must be a path or an address on your app's origin; any other address is ignored. It stays in the tab's `sessionStorage` and is not sent to LumoAuth.
- **`handleCallback()` returns the page:** it resolves to `CallbackResult` (`{ afterSignInUrl? }`). `<AuthCallback>` goes to that page first, then to its own `afterSignInUrl`, then to the provider's. Without a callback page, the provider goes there itself.
- **Sign-up comes back signed in:** in PKCE mode, `signUp()` and `<SignUp>` now start an authorization request with `prompt=create`. The new user returns to your callback route signed in. Before, the sign-up ended on the LumoAuth page.
- **Labels for social buttons:** `socialProviders` accepts `{ provider, label }` as well as a string. `<SignIn socialProviders={[{ provider: 'oidc', label: 'Acme' }]} />` shows "Continue with Acme". A plain `'oidc'` now shows "Continue with single sign-on".
- **New exported types:** `SocialProviderOption` and `CallbackResult`.

### 5. Sign-In Errors and Parameters (`@lumoauth/nextjs`)

- **`signInErrorUrl`:** the page for a declined or failed sign-in. It must be a path of your app. The callback route adds `?sign_in_error=<code>` with a fixed code, never text from the URL. Without `signInErrorUrl`, the route uses `afterSignOutUrl` with the same parameter. A session that the person already had stays.
- **Error codes (`SignInErrorCode`):** `access_denied`, `login_required`, `consent_required`, `interaction_required`, `account_selection_required`, `unmet_authentication_requirements`, `temporarily_unavailable`, `sign_in_expired`, `invalid_state`, `invalid_response`, `exchange_failed` and `sign_in_failed`.
- **A reloaded callback is no error:** when the callback page loads again after a sign-in that worked (Back button or reload), the route goes to `afterSignInUrl`.
- **`authorizationParams`:** sets `organization`, `login_hint`, `acr_values`, `prompt`, `max_age` and `ui_locales` for each sign-in. Pass an object, or a function of the login request. An object with any other name throws when the config is read.
- **`allowedLoginParams`:** the parameters that a link to `/api/auth/login` may carry, from `organization`, `login_hint`, `acr_values` and `prompt`. The default is none. A link never replaces a value from `authorizationParams`, and `acr_values` counts only from a page of your app (`Sec-Fetch-Site: same-origin`).
- **New exports:** `SignInWithRedirectOptions`, `SocialProviderOption` and `CallbackResult` from `@lumoauth/nextjs`, and `SignInParams`, `LoginLinkParam`, `SignInErrorCode` and `SIGN_IN_ERROR_PARAM` from `@lumoauth/nextjs/server`.

```ts
// app/api/auth/[...lumoauth]/route.ts
export const { GET, POST } = createRouteHandler({
  signInErrorUrl: '/sign-in-error',
  authorizationParams: { organization: 'acme', ui_locales: 'de en' },
  allowedLoginParams: ['login_hint'],
});
```

### 6. A Server-Side Agent Project (`create-lumo-agent`)

The `nextjs-agent` template now keeps the session on the server with `@lumoauth/nextjs`. The browser never sees a token.

- **Server sessions:** the template replaces `app/providers.tsx` and `app/callback/page.tsx` with `app/api/auth/[...lumoauth]/route.ts`, `app/auth/callback/route.ts`, `lib/auth.ts`, `lib/session.ts` and `proxy.ts`.
- **Checked API routes:** every route that changes something first checks that the request comes from a page of the app (`403 forbidden_origin`) and that a person is signed in (`401 sign_in_required`).
- **The approver:** only a person with the permission `wires.approve` may approve the demo wire (`403 not_an_approver`). The administrators of an organization have it. Add it to a role to let other people approve.
- **The agent token:** the server calls LumoAuth as the agent with `LUMOAUTH_AGENT_TOKEN`. Failed calls to LumoAuth answer `502` with `lumoauth_call_refused` or `lumoauth_call_failed`.
- **`.env.local` is written for you:** the CLI copies `.env.example` to `.env.local` (mode `0600`) with a new random `LUMOAUTH_SECRET`. The secret is never in `.env.example`. The prompts now name the EU region (`https://eu.app.lumoauth.dev`) and the Starter App's client ID.

### 7. Security Fixes (`@lumoauth/react`, `@lumoauth/express`)

- **Redirect addresses as the browser reads them:** the `return_to` of the Express login route refuses a path with a backslash, a tab or a line break, because browsers read `/\host` as `//host`. `@lumoauth/react` compares the origin of each redirect address in the same way.
- **Sign-out:** see section 3. Tokens no longer stay valid after a sign-out in `@lumoauth/react`, or in `@lumoauth/express` with `endSessionOnLogout: false`.

### 8. Other Fixes (`@lumoauth/agent`, `@lumoauth/react`)

- **JWKS refetches (`@lumoauth/agent`):** token checks that meet an unknown signing key at the same time share one request for the organization's keys. When the keys cannot be read, the cached keys stay in use, and `verifyAccessToken()` fails with `jwks_fetch_failed`, also on a network error.
- **Unstyled buttons (`@lumoauth/react`):** a button or link inside `<SignInButton>`, `<SignUpButton>` or `<SignOutButton>` acts once per click or key press, and stays the only control for the keyboard and screen readers. A disabled one does nothing.
- **`useZanzibar()` without `subject` (`@lumoauth/react`):** asks about the signed-in person (`user:<sub>`), as `<Protect zanzibar>` does. The hook waits for the profile, and counts a profile that could not load as denied. The context has a new `userFailed` flag for that case.
- **Accessibility (`@lumoauth/react`):** the default text colours meet WCAG AA in the light and dark themes, focus is visible on every button, and long role names stay inside `<UserProfile>`.
- **Memory store (`@lumoauth/react`):** with `memoryStorageAdapter()`, the address after a sign-in keeps its own query, and the provider removes only the OAuth parameters (`code`, `state`, `iss`, `session_state`) from the callback URL.

### 9. Internal Ranges (all `@lumoauth/*` packages)

Internal dependency ranges move to `^2.0.0`:

| Package | Requires |
| :--- | :--- |
| `@lumoauth/agent` | `@lumoauth/shared@^2.0.0` |
| `@lumoauth/backend` | `@lumoauth/shared@^2.0.0` |
| `@lumoauth/client` | `@lumoauth/shared@^2.0.0` |
| `@lumoauth/express` | `@lumoauth/backend@^2.0.0`, `@lumoauth/shared@^2.0.0` |
| `@lumoauth/nextjs` | `@lumoauth/agent@^2.0.0`, `@lumoauth/client@^2.0.0`, `@lumoauth/react@^2.0.0`, `@lumoauth/shared@^2.0.0` |
| `@lumoauth/react` | `@lumoauth/client@^2.0.0` |

---

## Upgrade Notes

- **Upgrade all `@lumoauth/*` packages together.** Each package requires `^2.0.0` of the others, so an install of one updates the rest. If you pin one of them with `overrides`, remove the pin.
- **Expect tokens to stop working after a sign-out.** `signOut()` in `@lumoauth/react`, and Express sign-out with `endSessionOnLogout: false`, now revoke the refresh token and with it every access token of the sign-in. If you copied one of these tokens to another service, that copy stops working too.
- **Update code that types `handleCallback()` as `Promise<void>`.** It now resolves to `CallbackResult`. If your own callback page calls `handleCallback()`, go to `result.afterSignInUrl` when it is set, as `<AuthCallback>` does.
- **Check the PKCE sign-up flow.** `signUp()` and `<SignUp>` now send the new user through an authorization request with `prompt=create` to your `redirectUri`. The user ends on `afterSignUpUrl`, or on the page after a sign-in, signed in.
- **Set `signUpUrl` if your sign-up page is not `/sign-up`.** The "Sign up" link of `<SignIn>` and `<SignUpButton>` without `signUpUrl` now go to `/sign-up`. Before, they used the provider's `afterSignUpUrl`, and `<SignInButton>` in password mode used `afterSignInUrl`.
- **Update code that reads `socialProviders` as `string[]`.** The type is now `SocialProviderOption[]`, where an item is a string or `{ provider, label? }`. Passing strings works as before.
- **Handle `?sign_in_error=` in Next.js.** A declined or failed sign-in now ends on `signInErrorUrl`, or on `afterSignOutUrl`, with `?sign_in_error=<code>`. Before, it went to `afterSignOutUrl` without a reason. Show a message for the code, or set `signInErrorUrl` to a page that does.
- **Check redirect paths with a backslash or a control character.** Express `return_to` and the `@lumoauth/react` redirect addresses now refuse them and use the default page.
- **`useZanzibar()` can omit `subject`.** Code that passed `user:<sub>` of the signed-in person can drop it. A check about another subject still needs the `authz:check` scope or permission.
- **Existing `create-lumo-agent` projects do not change.** Only new projects use the server-side template. New projects install `@lumoauth/client@^1.8.1` and `@lumoauth/nextjs@^1.8.1`, as `templates/nextjs-agent/package.json` sets; change the ranges to `^2.0.0` for the fixes in this release.
- The only third-party change is the new `esbuild` dev dependency of `create-lumo-agent`, for its tests. `package-lock.json` otherwise changes only the workspace versions and internal ranges.

---

## Documentation & Tests

- Updated the workspace `README.md` and the READMEs of `agent`, `backend`, `client`, `create-lumo-agent` (and its `nextjs-agent` template), `express`, `nextjs` and `react` for the changes in this release.
- `create-lumo-agent` has a `test` script for the first time.
- Added 11 new test files:
  - `@lumoauth/shared`: `workload-grant`.
  - `@lumoauth/agent`: `workload-grant`.
  - `@lumoauth/backend`: `id-token`, `workload-grant`.
  - `@lumoauth/express`: `return-to`.
  - `@lumoauth/nextjs`: `sign-in-params`.
  - `@lumoauth/react`: `after-sign-in`, `sign-out`, `unstyled-buttons`.
  - `create-lumo-agent`: `cli`, `nextjs-agent`.
- Expanded the existing tests for access tokens, cross-tab sync, the browser session, Express sessions, JARM in Next.js, custom domains, the React theme, and approvals over MCP.
- The eight suites run 997 tests. All of them pass.

---

## Commit Log (`js-v1.8.1..js-v2.0.0`)

- `a91d723` — `release: @lumoauth/*@2.0.0 + create-lumo-agent@2.0.0`
- `e7f7b89` — `feat: add activation utilities for unstyled buttons and controls`
- `e7000b9` — `feat: add Workload Authorization Grant support to LumoAuth SDK`
- `6cb1f88` — `Merge branch 'main' of github-lumo:LumoAuth/sdk-js`
- `34291ca` — `release: add release notes for v1.8.1 with package updates, highlights, and upgrade notes`
- `6d7a9d4` — `Merge pull request #10 from LumoAuth/release/js-1.8.1`
