# LumoAuth JavaScript SDK: unreleased changes

These changes are in the repository and not yet in a published version. They move
into the notes of the next release.

## Added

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

### Other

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
