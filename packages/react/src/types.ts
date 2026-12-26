import type { TokenStorage, EmailCheckResult, AuthorizationDetail } from '@lumoauth/client';
// ─── User Types ───────────────────────────────────────────────────────

export interface LumoAuthUser {
    /** Unique user ID */
    id: string | number;
    /** Primary email */
    email: string;
    /** First name */
    firstName?: string;
    /** Last name */
    lastName?: string;
    /** Display name (computed: firstName + lastName or email) */
    displayName: string;
    /** URL to user's avatar/profile image */
    avatarUrl?: string;
    /** Whether email has been verified */
    emailVerified: boolean;
    /**
     * Whether MFA is enabled. Also `false` when the UserInfo response has no
     * `mfa_enabled` claim; check `claims.mfa_enabled` to tell the two apart.
     */
    mfaEnabled: boolean;
    /** List of role slugs */
    roles: string[];
    /** List of group names */
    groups: string[];
    /** OIDC subject identifier */
    sub?: string;
    /** Any additional custom claims from the ID token or UserInfo */
    claims: Record<string, unknown>;
}

// ─── Auth State ───────────────────────────────────────────────────────

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface AuthState {
    /** Current auth status */
    status: AuthStatus;
    /** Authenticated user, or null */
    user: LumoAuthUser | null;
    /** Whether the initial auth check has completed */
    isLoaded: boolean;
    /** Shorthand: status === 'authenticated' */
    isSignedIn: boolean;
}

// ─── Provider Config ──────────────────────────────────────────────────

export interface LumoAuthProviderProps {
    /**
     * The LumoAuth host (e.g. "https://app.lumoauth.dev"). Required unless
     * `customDomain` is set.
     */
    domain?: string;
    /**
     * Your organization ID (e.g. "acme-corp"). Required on the LumoAuth
     * host. Not needed with `customDomain`.
     */
    orgId?: string;
    /**
     * Your organization's custom domain: a host name or an `https://` origin
     * (e.g. "auth.acme.com"). When set, sign-in, sign-out, the hosted pages
     * and every API call use it, and `domain` is not used. No address
     * carries the `/orgs/{orgId}` segment.
     */
    customDomain?: string;
    /** OAuth client ID */
    clientId: string;
    /**
     * Authentication strategy.
     * - `'pkce'` — OAuth 2.0 Authorization Code + PKCE (default). The only
     *   mode that signs anyone in.
     * - `'password'` — deprecated. It uses the resource owner password grant,
     *   which LumoAuth does not offer: `signIn(email, password)` fails with
     *   `unsupported_grant_type`, and `signUp()` throws. The provider logs a
     *   warning once. Kept only so that existing code still compiles.
     *
     * @default 'pkce'
     */
    authStrategy?: 'pkce' | 'password';
    /** OAuth redirect URI for the callback page (required for PKCE mode) */
    redirectUri?: string;
    /**
     * Space-separated OAuth scopes to request at sign-in and sign-up.
     * Default: `"openid profile email"`. Add `abac:read` for `useAbac` and
     * `<Protect abac>`, and `authz:read` for `listSlugs()` / `permissions.list()`.
     * The application must also be allowed to request each scope.
     */
    scope?: string;
    /**
     * Where `<AuthCallback>` goes after a sign-in that did not name a page
     * itself (`<SignIn afterSignInUrl>`, `signInWithRedirect({ afterSignInUrl })`).
     * A path or an address of your app's origin; another origin is not used.
     * @default '/'
     */
    afterSignInUrl?: string;
    /**
     * Where a person goes after `<SignUp>` or `signUp()`, unless those name a
     * page. Without it, the same as after a sign-in.
     */
    afterSignUpUrl?: string;
    /** URL to redirect after sign-out (defaults to "/") */
    afterSignOutUrl?: string;
    /**
     * Where to keep tokens. Defaults to `sessionStorage` in the browser and
     * memory on the server.
     *
     * Import an adapter from `@lumoauth/client`:
     * `sessionStorageAdapter` (default, per-tab), `localStorageAdapter`
     * (shared across tabs, survives restart), `memoryStorageAdapter`, or
     * `cookieStorageAdapter` — the last keeps tokens in an httpOnly cookie so
     * they are never readable by JavaScript, which is the only option that
     * survives XSS. It requires a same-origin backend to own the exchange and
     * refresh (see `@lumoauth/express`).
     */
    storage?: TokenStorage;
    /**
     * Share the session across browser tabs: a refresh in one tab is broadcast
     * to the others, and a Web Lock elects a single refresher so tabs do not
     * race on a rotated refresh token.
     * @default true
     */
    crossTab?: boolean;

    /** React children */
    children: React.ReactNode;
}

// ─── Appearance ───────────────────────────────────────────────────────

export interface AppearanceProps {
    /**
     * Force the light or the dark theme for this component. Without it the
     * component follows the nearest ancestor that has the class `la-light` /
     * `la-dark` or the attribute `data-lumoauth-theme="light" | "dark"`, and
     * otherwise the colour scheme of the operating system.
     */
    theme?: 'light' | 'dark';
    /** Override CSS custom properties */
    variables?: Record<string, string>;
    /** Additional className applied to the component root */
    className?: string;
}

// ─── Component Props ──────────────────────────────────────────────────

export interface SignInProps {
    /**
     * Where to go after this sign-in: a path or an address of your app's
     * origin (another origin is not used). It wins over the `afterSignInUrl`
     * of `<AuthCallback>` and of the provider, which are the defaults.
     */
    afterSignInUrl?: string;
    /** URL for the sign-up link */
    signUpUrl?: string;
    /** Appearance overrides */
    appearance?: AppearanceProps;
    /**
     * Social providers to offer, e.g. `['google', 'apple']`.
     *
     * Defaults to `[]` (no buttons). There is deliberately no default list:
     * which providers an organization has enabled is only readable through
     * `/orgs/{orgId}/api/v1/admin/social-providers`, which requires admin
     * credentials and so is unreachable from an unauthenticated sign-in card.
     * A hardcoded default would advertise providers the organization may not
     * have configured.
     *
     * Each button deep-links straight to that provider: the SDK passes
     * `?provider=` to `/oauth/authorize`, which redirects to the provider's
     * flow with the PKCE challenge preserved. A provider the organization has
     * not configured falls back to the hosted login page rather than erroring,
     * so a wrong value degrades instead of breaking.
     *
     * Recognised icons: `google`, `github`, `microsoft`, `apple`. Any other
     * value renders with a label and no icon.
     *
     * The button says "Continue with" and the provider's name. Give a
     * `label` for a connection of your own, for example
     * `{ provider: 'oidc', label: 'Acme' }`: the page cannot read the name
     * that the connection has in the portal.
     */
    socialProviders?: SocialProviderOption[];
}

/** One button of `<SignIn socialProviders>`: the provider's key, or the key with the name to show. */
export type SocialProviderOption = string | { provider: string; label?: string };

export interface SignUpProps {
    /**
     * Where to go after this sign-up: a path or an address of your app's
     * origin (another origin is not used). Defaults to the provider's
     * `afterSignUpUrl`, then to the page after a sign-in.
     */
    afterSignUpUrl?: string;
    /** URL for the sign-in link */
    signInUrl?: string;
    /** Appearance overrides */
    appearance?: AppearanceProps;
}

export interface UserButtonProps {
    /** URL to redirect after sign-out */
    afterSignOutUrl?: string;
    /** Show the user's name next to the avatar */
    showName?: boolean;
    /** Appearance overrides */
    appearance?: AppearanceProps;
}

/**
 * Pass one of `permission`, `zanzibar` and `abac`. With more than one, every
 * check must pass. Without any, the children need a signed-in user only. A
 * check that is given and empty (`permission=""`) denies.
 */
export interface ProtectProps {
    /** RBAC permission slug to check */
    permission?: string;
    /** Zanzibar ReBAC check */
    zanzibar?: {
        object: string;
        relation: string;
        subject?: string;
    };
    /** ABAC policy check */
    abac?: {
        resourceType: string;
        action: string;
        resourceId?: string;
    };
    /** Component to show when access is denied */
    fallback?: React.ReactNode;
    /** React children (shown when access is granted) */
    children: React.ReactNode;
}

export interface AuthCallbackProps {
    /**
     * Where to go after a sign-in that did not name a page itself. Defaults
     * to the provider's `afterSignInUrl`, then `/`.
     */
    afterSignInUrl?: string;
    /**
     * Go to the page after sign-in with your router, for example
     * `navigate={(to) => router.replace(to)}`, instead of a full page load.
     * Without it, a store that survives a reload (the default) gets a full
     * page load; the memory store gets `history.replaceState` plus a
     * `popstate` event, so that its tokens are not lost.
     */
    navigate?: (url: string) => void;
    /** Custom loading component */
    loading?: React.ReactNode;
    /** Custom error component */
    error?: React.ReactNode | ((error: string) => React.ReactNode);
}

export interface SignedInProps {
    /** React children (shown only when user is authenticated) */
    children: React.ReactNode;
}

export interface SignedOutProps {
    /** React children (shown only when user is NOT authenticated) */
    children: React.ReactNode;
}

export interface SignInButtonProps {
    /** Custom children to render inside the button */
    children?: React.ReactNode;
    /** Force redirect to a specific sign-in URL */
    signInUrl?: string;
    /** Additional class name */
    className?: string;
}

export interface SignUpButtonProps {
    /** Custom children to render inside the button */
    children?: React.ReactNode;
    /** Force redirect to a specific sign-up URL */
    signUpUrl?: string;
    /** Additional class name */
    className?: string;
}

export interface SignOutButtonProps {
    /** Custom children to render inside the button */
    children?: React.ReactNode;
    /** URL to redirect after sign-out */
    afterSignOutUrl?: string;
    /** Additional class name */
    className?: string;
}

export interface UserAvatarProps {
    /** Avatar size in pixels */
    size?: number;
    /** Avatar shape */
    shape?: 'circle' | 'square';
    /** Appearance overrides */
    appearance?: AppearanceProps;
}

export interface UserProfileProps {
    /** URL to redirect after sign-out */
    afterSignOutUrl?: string;
    /**
     * Display mode:
     * - `'full'` — shows all sections (account, security, roles). The MFA
     *   row and the roles and groups appear only when the UserInfo response
     *   holds those claims.
     * - `'compact'` — shows only account details
     * @default 'full'
     */
    mode?: 'full' | 'compact';
    /** Appearance overrides */
    appearance?: AppearanceProps;
}

export interface RedirectToSignInProps {
    /** Override sign-in URL */
    signInUrl?: string;
}

// ─── Magic Link & Email-First ──────────────────────────────────────────

/**
 * Return type of the {@link useMagicLink} hook.
 * Provides the `sendMagicLink` action plus loading/sent/error state.
 */
export interface UseMagicLinkReturn {
    /**
     * Ask for a sign-in link to be mailed to the address. See
     * {@link LumoAuthContextValue.sendMagicLink}. A refusal does not throw
     * here: it sets `error` and `errorCode`.
     */
    sendMagicLink: (email: string, returnTo?: string, options?: { captchaToken?: string }) => Promise<void>;
    /** True while the request is in-flight */
    isLoading: boolean;
    /**
     * True after the server accepted the request. It does not mean that the
     * address belongs to an account: the server answers the same either way.
     */
    isSent: boolean;
    /** Error message if the request failed */
    error: string | null;
    /**
     * The server's reason when it refused the request, for example
     * `captcha_required`, `origin_not_allowed` or `rate_limited`; null otherwise.
     */
    errorCode: string | null;
    /** Reset sent/error state back to idle */
    reset: () => void;
}

/**
 * Return type of the {@link useEmailFirst} hook.
 * Provides the `checkEmail` action plus loading/result state.
 */
export interface UseEmailFirstReturn {
    /**
     * Ask which sign-in methods the organization offers (password, passkey,
     * magic link), so that a sign-in card can show the next step.
     *
     * The answer is the same for every address and says nothing about the
     * account behind it.
     */
    checkEmail: (email: string) => Promise<EmailCheckResult>;
    /** True while the check is in-flight */
    isLoading: boolean;
    /** Full result of the last check, or null if not yet checked */
    result: EmailCheckResult | null;
    /**
     * Shorthand for `result?.exists`, or null if not yet checked. `true`
     * means that the server answered, not that the address has an account;
     * `false` means that the check was not available.
     */
    exists: boolean | null;
    /** Reset state back to idle */
    reset: () => void;
}

// ─── Internal Token State ─────────────────────────────────────────────

export interface TokenState {
    accessToken: string | null;
    refreshToken: string | null;
    expiresAt: number | null;
    idToken: string | null;
}

// ─── Context Value ────────────────────────────────────────────────────

/** Options of `signInWithRedirect()`, sent as authorization request parameters. */
export interface SignInWithRedirectOptions {
    /**
     * Where to go after this sign-in: a path or an address of your app's
     * origin (another origin is not used). It stays in this tab and is not
     * sent to LumoAuth. Defaults to the `afterSignInUrl` of `<AuthCallback>`,
     * then of the provider.
     */
    afterSignInUrl?: string;
    /**
     * `login_hint`: the address (or username) to fill in on the sign-in page,
     * for example the one that your own form collected.
     */
    loginHint?: string;
    /**
     * `prompt`, sent as it is: `'login'` (ask for the credentials again),
     * `'consent'`, `'select_account'`, `'create'` (the sign-up page) or
     * `'none'` (no page: the callback gets `login_required` when nobody is
     * signed in). Several values are separated by spaces; `'none'` stands
     * alone.
     */
    prompt?: string;
    /**
     * `acr_values`: the authentication level to ask for, for example
     * `'urn:lumoauth:acr:mfa'` for a second factor. Use it for one sign-in,
     * the step-up that an API asked for in its `WWW-Authenticate` challenge.
     */
    acrValues?: string;
    /**
     * `max_age`: the most seconds since the user last signed in. `0` asks for
     * the credentials again now.
     */
    maxAge?: number;
    /**
     * `resource` (RFC 8707): the absolute URL of the API that the access
     * token is for. It becomes the token's `aud`.
     */
    resource?: string;
    /**
     * RFC 9396 authorization details for this sign-in: what the person
     * authorizes beyond the scope, for example `[{ type: 'payment_initiation',
     * actions: ['initiate'], identifier: 'order-4711' }]`. Each
     * object needs a `type` that the application may request; LumoAuth checks
     * the rest. The granted details come back in the token response.
     */
    authorizationDetails?: AuthorizationDetail[];
}

/** What `handleCallback()` resolves to. */
export interface CallbackResult {
    /** The page that this sign-in or sign-up asked to end on, when it named one. */
    afterSignInUrl?: string;
}

export interface LumoAuthContextValue extends AuthState {
    /**
     * Sign in.
     * - **PKCE mode:** Call with no args to initiate redirect-based sign-in.
     * - **Password mode:** Call with `(email, password)` for inline sign-in.
     */
    signIn: (email?: string, password?: string) => Promise<void> | void;
    /**
     * Sign in by redirecting to the LumoAuth authorization endpoint (PKCE).
     * `loginHint` fills in the address on the sign-in page (`login_hint`);
     * `prompt` is sent as it is, for example `'login'` to ask for the
     * credentials again although a session exists.
     */
    signInWithRedirect: (options?: SignInWithRedirectOptions) => void;
    /** Sign in with a social provider using PKCE. */
    signInWithSocial: (provider: string, options?: { afterSignInUrl?: string }) => void;
    /**
     * Sign up. In PKCE mode this opens the hosted sign-up page, and the new
     * account comes back to the app signed in, on `afterSignUpUrl`; the first
     * argument is not used. Password mode has no sign-up and throws.
     */
    signUp: (params: {
        email: string;
        password: string;
        firstName?: string;
        lastName?: string;
    }, options?: { afterSignUpUrl?: string }) => Promise<void>;
    /**
     * Sign out the current user, in every tab. Clears the local tokens,
     * revokes the refresh token (which also ends the access tokens of the
     * sign-in), and redirects the browser through the OIDC RP-initiated
     * logout endpoint so the IdP session cookie is also invalidated. A
     * revocation that fails does not stop the sign-out.
     */
    signOut: (options?: { afterSignOutUrl?: string }) => Promise<void>;
    /** Get the current access token (refreshes if expired) */
    getToken: () => Promise<string | null>;
    /**
     * Handle the OAuth callback — exchange code for tokens. The result names
     * the page that the sign-in asked to end on; your callback page goes there.
     */
    handleCallback: () => Promise<CallbackResult>;
    /**
     * Ask for a sign-in link to be mailed to the address. Resolves when the
     * server accepted the request (it answers the same whether or not the
     * address belongs to an account) and rejects with a `LumoAuthApiError`
     * when it refused: `code` is the server's reason, for example
     * `magic_link_disabled`, `origin_not_allowed` or `captcha_required`.
     *
     * The link signs the person in on the LumoAuth origin and returns them to
     * `returnTo`: a page of your app on one of the application's allowed
     * origins or redirect URI origins. Without it they return to the page
     * they are on, and the provider finishes the sign-in there by itself.
     * With your own `returnTo`, call `signIn()` on that page.
     */
    sendMagicLink: (email: string, returnTo?: string, options?: { captchaToken?: string }) => Promise<void>;
    /**
     * Check whether an account with the given email exists in the organization.
     * Used to implement email-first login flows.
     */
    checkEmail: (email: string) => Promise<EmailCheckResult>;
    /** `true` when someone is signed in but the profile (`user`) could not be loaded. */
    userFailed?: boolean;
    /** Goes up when another person may have signed in (see `SessionState.identity` of `@lumoauth/client`). */
    sessionIdentity?: number;
    /** The authentication strategy in use */
    authStrategy: 'pkce' | 'password';
    /** Provider configuration */
    config: {
        /** The origin in use: the custom domain when one is set, otherwise the LumoAuth host. */
        domain: string;
        /** The organization ID, or `''` when a custom domain is used without one. */
        orgId: string;
        /** The custom domain as an origin, when one is set. */
        customDomain?: string;
        clientId: string;
        redirectUri?: string;
        afterSignInUrl?: string;
        afterSignUpUrl?: string;
        afterSignOutUrl?: string;
        /**
         * `false` for a store that a page load empties (the memory store):
         * `<AuthCallback>` then finishes without a reload.
         */
        tokensSurviveReload: boolean;
    };
}
