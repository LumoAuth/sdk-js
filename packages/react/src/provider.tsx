import { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { defaultMagicLinkReturnTo, takeMagicLinkContinue } from './utils/magicLink';
import { goAfterSignIn, sanitizeRedirectUrl } from './utils/url';
import { LumoAuthSession, type EmailCheckResult } from '@lumoauth/client';
import { AuthModule, LumoAuthAddress } from '@lumoauth/client';
import type {
    LumoAuthProviderProps,
    LumoAuthContextValue,
    AuthState,
    CallbackResult,
    LumoAuthUser,
    SignInWithRedirectOptions,
} from './types';
import { injectStyles } from './styles';

// ─── Context ──────────────────────────────────────────────────────────

const LumoAuthContext = createContext<LumoAuthContextValue | null>(null);
LumoAuthContext.displayName = 'LumoAuthContext';

export function useLumoAuthContext(): LumoAuthContextValue {
    const ctx = useContext(LumoAuthContext);
    if (!ctx) {
        throw new Error(
            'useLumoAuthContext must be used within <LumoAuthProvider>. ' +
            'Wrap your application with <LumoAuthProvider domain="..." orgId="..." clientId="...">.'
        );
    }
    return ctx;
}

// ─── State Reducer ────────────────────────────────────────────────────

type AuthAction =
    | { type: 'LOADING' }
    | { type: 'AUTHENTICATED'; user: LumoAuthUser; identity: number | undefined }
    | { type: 'UNAUTHENTICATED' }
    | { type: 'ERROR'; error: string };

// ─── Token Storage ────────────────────────────────────────────────────

const PKCE_VERIFIER_KEY = 'lumoauth_pkce_verifier';
const PKCE_STATE_KEY = 'lumoauth_pkce_state';
/** The page that one sign-in or sign-up asked to end on. */
const AFTER_SIGN_IN_KEY = 'lumoauth_after_sign_in';

function savePkceParams(codeVerifier: string, state: string, afterSignInUrl?: string): void {
    try {
        if (typeof window !== 'undefined') {
            sessionStorage.setItem(PKCE_VERIFIER_KEY, codeVerifier);
            sessionStorage.setItem(PKCE_STATE_KEY, state);
            // Only an address of this app is kept; another one counts as not set.
            const target = typeof afterSignInUrl === 'string' ? sanitizeRedirectUrl(afterSignInUrl, '') : '';
            if (target) sessionStorage.setItem(AFTER_SIGN_IN_KEY, target);
            else sessionStorage.removeItem(AFTER_SIGN_IN_KEY);
        }
    } catch {
        // Ignore
    }
}

function loadPkceParams(): { codeVerifier: string | null; state: string | null } {
    try {
        if (typeof window !== 'undefined') {
            return {
                codeVerifier: sessionStorage.getItem(PKCE_VERIFIER_KEY),
                state: sessionStorage.getItem(PKCE_STATE_KEY),
            };
        }
    } catch {
        // Ignore
    }
    return { codeVerifier: null, state: null };
}

function loadAfterSignInUrl(): string | undefined {
    try {
        // Checked again: any script of the page can write the storage.
        return sanitizeRedirectUrl(sessionStorage.getItem(AFTER_SIGN_IN_KEY), '') || undefined;
    } catch {
        return undefined;
    }
}

function clearPkceParams(): void {
    try {
        if (typeof window !== 'undefined') {
            sessionStorage.removeItem(PKCE_VERIFIER_KEY);
            sessionStorage.removeItem(PKCE_STATE_KEY);
            sessionStorage.removeItem(AFTER_SIGN_IN_KEY);
        }
    } catch {
        // Ignore
    }
}

// ─── Helpers ──────────────────────────────────────────────────────────

function parseUserFromUserInfo(data: Record<string, unknown>): LumoAuthUser {
    const firstName = (data.given_name as string) || (data.first_name as string) || '';
    const lastName = (data.family_name as string) || (data.last_name as string) || '';
    const email = (data.email as string) || '';
    const displayName = (data.name as string) || [firstName, lastName].filter(Boolean).join(' ') || email;

    return {
        id: (data.sub as string) || (data.id as string) || '',
        email,
        firstName: firstName || undefined,
        lastName: lastName || undefined,
        displayName,
        avatarUrl: (data.picture as string) || undefined,
        emailVerified: (data.email_verified as boolean) ?? false,
        mfaEnabled: (data.mfa_enabled as boolean) ?? false,
        roles: Array.isArray(data.roles) ? (data.roles as string[]) : [],
        groups: Array.isArray(data.groups) ? (data.groups as string[]) : [],
        sub: (data.sub as string) || undefined,
        claims: data,
    };
}

/** Scopes requested when the provider gets no `scope` prop. */
const DEFAULT_SCOPE = 'openid profile email';

let passwordStrategyWarned = false;

/**
 * `authStrategy="password"` signs in with the resource owner password grant,
 * which LumoAuth does not offer. The mode stays so that existing code still
 * compiles; the page gets one warning.
 */
function warnPasswordStrategyOnce(): void {
    if (passwordStrategyWarned) return;
    passwordStrategyWarned = true;
    if (typeof console === 'undefined') return;
    console.warn(
        '[LumoAuth] authStrategy="password" does not work with LumoAuth: LumoAuth does not offer ' +
        'the password grant, so signIn(email, password) fails with unsupported_grant_type, and ' +
        'signUp() throws in this mode. Use authStrategy="pkce" (the default) and the hosted ' +
        'sign-in page; signInWithRedirect({ loginHint }) fills in the address.',
    );
}

/** The authorization request parameters of `signInWithRedirect(options)`. */
function redirectParams(options: SignInWithRedirectOptions | undefined): Record<string, string> {
    const params: Record<string, string> = {};
    // Also called as a click handler (`onClick={signInWithRedirect}`): only
    // string values count, so an event object adds nothing.
    if (typeof options?.loginHint === 'string' && options.loginHint !== '') params.login_hint = options.loginHint;
    if (typeof options?.prompt === 'string' && options.prompt !== '') params.prompt = options.prompt;
    if (typeof options?.acrValues === 'string' && options.acrValues !== '') params.acr_values = options.acrValues;
    if (typeof options?.maxAge === 'number' && Number.isInteger(options.maxAge) && options.maxAge >= 0) {
        params.max_age = String(options.maxAge);
    }
    if (typeof options?.resource === 'string' && options.resource !== '') params.resource = options.resource;
    return params;
}

// ─── Provider Component ───────────────────────────────────────────────

export function LumoAuthProvider({
    domain,
    orgId,
    customDomain,
    clientId,
    authStrategy = 'pkce',
    redirectUri,
    scope = DEFAULT_SCOPE,
    afterSignInUrl,
    afterSignUpUrl,
    afterSignOutUrl,
    storage,
    crossTab = true,
    children,
}: LumoAuthProviderProps) {
    if (authStrategy === 'password') warnPasswordStrategyOnce();

    // The default store (sessionStorage) survives a reload; memory does not.
    const tokensSurviveReload = storage?.survivesReload !== false;

    // The profile, with the value of `SessionState.identity` that it was
    // loaded for. For another value it is somebody else's and does not count.
    const [profile, setProfile] = useState<{ user: LumoAuthUser; identity: number | undefined } | null>(null);
    const [userFailed, setUserFailed] = useState(false);
    const signingOutRef = useRef<ReturnType<LumoAuthSession['signOut']> | null>(null);
    const callbackHandledRef = useRef(false);
    const magicLinkContinueRef = useRef(false);
    const callbackInflightRef = useRef<{ code: string; promise: Promise<CallbackResult> } | null>(null);
    // A callback page (<AuthCallback> or the app's own) took over the callback
    // and goes to the next page itself.
    const callbackOwnedRef = useRef(false);

    // Inject styles once
    useEffect(() => { injectStyles(); }, []);

    // Where the organization is served: the LumoAuth host under
    // /orgs/{orgId}, or its custom domain. Every address below comes from it.
    const address = useMemo(
        () => new LumoAuthAddress({ baseUrl: domain, orgId, customDomain }).required(),
        [domain, orgId, customDomain]
    );

    // AuthModule instance (handles token exchange, refresh, etc.)
    const authModule = useMemo(
        () => new AuthModule({
            baseUrl: domain,
            orgId,
            customDomain,
            clientId,
        }),
        [domain, orgId, customDomain, clientId]
    );

    // Resolved redirect URI for PKCE callbacks
    const resolvedRedirectUri = useMemo(() => {
        if (redirectUri) return redirectUri;
        if (typeof window !== 'undefined') {
            return `${window.location.origin}/auth/callback`;
        }
        return '';
    }, [redirectUri]);

    // ── Session runtime ──────────────────────────────────────────────
    //
    // Owns tokens, refresh scheduling and cross-tab sync. Created once per
    // (authModule, redirectUri, storage) and disposed on unmount.
    const session = useMemo(
        () =>
            new LumoAuthSession({
                auth: authModule,
                redirectUri: resolvedRedirectUri,
                storage,
                crossTab,
                // A new session: its sign-out is a new one.
                onTokens: () => {
                    signingOutRef.current = null;
                },
            }),
        [authModule, resolvedRedirectUri, storage, crossTab],
    );

    useEffect(() => () => session.dispose(), [session]);

    // Bind the store to React. useSyncExternalStore is tear-free, so a token
    // refresh in another tab cannot render half-updated state.
    const sessionState = useSyncExternalStore(
        session.subscribe,
        session.getSnapshot,
        session.getServerSnapshot,
    );

    const user = profile !== null && profile.identity === sessionState.identity ? profile.user : null;

    const state: AuthState = useMemo(
        () => ({
            status: sessionState.status,
            user: sessionState.isSignedIn ? user : null,
            isLoaded: sessionState.isLoaded,
            isSignedIn: sessionState.isSignedIn,
        }),
        [sessionState, user],
    );

    // Shim so the flow code below keeps reading as it did. LOADING is a no-op
    // now: the store owns status, and it is already 'loading' initially.
    const dispatch = useCallback(
        (action: AuthAction) => {
            if (action.type === 'AUTHENTICATED') setProfile({ user: action.user, identity: action.identity });
            else if (action.type === 'UNAUTHENTICATED' || action.type === 'ERROR') setProfile(null);
        },
        [],
    );

    // ── Fetch user info ──────────────────────────────────────────────

    const fetchUser = useCallback(async (accessToken: string): Promise<LumoAuthUser> => {
        const data = await authModule.getUserInfo(accessToken);
        return parseUserFromUserInfo(data as Record<string, unknown>);
    }, [authModule]);

    // ── Token refresh ────────────────────────────────────────────────

    // Token lifetime — persistence, refresh scheduling, single-flight refresh,
    // and cross-tab coordination — is owned by LumoAuthSession in
    // @lumoauth/client. This provider only binds it to React.
    const getToken = useCallback(
        (): Promise<string | null> => session.getToken(),
        [session],
    );

    // ── Sign In with Redirect (PKCE) ─────────────────────────────────

    const signInWithRedirect = useCallback((options?: SignInWithRedirectOptions) => {
        const afterUrl = options?.afterSignInUrl;
        authModule.buildAuthorizationUrl({
            redirectUri: resolvedRedirectUri,
            scope,
            extraParams: redirectParams(options),
            // Only a list counts: as a click handler, options is an event.
            ...(Array.isArray(options?.authorizationDetails) ? { authorizationDetails: options.authorizationDetails } : {}),
        }).then(({ url, codeVerifier, state: stateParam }) => {
            savePkceParams(codeVerifier, stateParam, afterUrl);
            if (typeof window !== 'undefined') {
                window.location.href = url;
            }
        });
    }, [authModule, resolvedRedirectUri, scope]);

    // ── Sign In with Social (PKCE) ───────────────────────────────────

    const signInWithSocial = useCallback((provider: string, options?: { afterSignInUrl?: string }) => {
        const afterUrl = options?.afterSignInUrl;
        authModule.buildAuthorizationUrl({
            redirectUri: resolvedRedirectUri,
            scope,
            extraParams: { provider },
        }).then(({ url, codeVerifier, state: stateParam }) => {
            savePkceParams(codeVerifier, stateParam, afterUrl);
            if (typeof window !== 'undefined') {
                window.location.href = url;
            }
        });
    }, [authModule, resolvedRedirectUri, scope]);

    // ── Sign In (unified) ────────────────────────────────────────────

    const signIn = useCallback(async (email?: string, password?: string) => {
        if (authStrategy === 'pkce' || (!email && !password)) {
            // PKCE mode — redirect to authorization endpoint
            signInWithRedirect();
            return;
        }

        // Password mode — inline sign-in
        if (!email || !password) {
            throw new Error('Email and password are required for password-based sign-in');
        }

        dispatch({ type: 'LOADING' });

        try {
            const data = await authModule.passwordGrant(
                email,
                password,
                scope,
                redirectUri
            );

            // adopt() persists, schedules the refresh, and tells other tabs.
            await session.adopt(data);
            const { identity } = session.getSnapshot();

            const user = await fetchUser(data.access_token);
            dispatch({ type: 'AUTHENTICATED', user, identity });
        } catch (err) {
            dispatch({ type: 'ERROR', error: err instanceof Error ? err.message : 'Sign in failed' });
            throw err;
        }
    }, [authStrategy, authModule, redirectUri, scope, fetchUser, session, signInWithRedirect, dispatch]);

    // ── Handle OAuth Callback (PKCE) ─────────────────────────────────

    const runCallback = useCallback(async (): Promise<CallbackResult> => {
        if (typeof window === 'undefined') return {};

        const params = new URLSearchParams(window.location.search);
        const code = params.get('code');

        // Dedupe concurrent invocations for the same code (StrictMode double-mount,
        // AuthCallback effect + provider auto-init, etc.). OAuth codes are single-use,
        // so all callers must share one in-flight token exchange.
        if (code && callbackInflightRef.current?.code === code) {
            return callbackInflightRef.current.promise;
        }

        const promise = (async (): Promise<CallbackResult> => {
            const returnedState = params.get('state');
            const error = params.get('error');
            const errorDescription = params.get('error_description');

            if (error) {
                dispatch({ type: 'ERROR', error: errorDescription || error });
                throw new Error(errorDescription || error);
            }

            if (!code) {
                dispatch({ type: 'ERROR', error: 'No authorization code found in callback URL' });
                throw new Error('No authorization code found in callback URL');
            }

            const { codeVerifier, state: savedState } = loadPkceParams();

            // Validate state parameter (CSRF protection)
            if (!savedState || savedState !== returnedState) {
                clearPkceParams();
                dispatch({ type: 'ERROR', error: 'Invalid state parameter — possible CSRF attack' });
                throw new Error('Invalid state parameter — possible CSRF attack');
            }

            if (!codeVerifier) {
                clearPkceParams();
                dispatch({ type: 'ERROR', error: 'No PKCE code verifier found' });
                throw new Error('No PKCE code verifier found');
            }

            dispatch({ type: 'LOADING' });
            const afterUrl = loadAfterSignInUrl();

            try {
                const data = await authModule.exchangeCodeForTokens({
                    code,
                    codeVerifier,
                    redirectUri: resolvedRedirectUri,
                });

                clearPkceParams();

                await session.adopt(data);
                const { identity } = session.getSnapshot();

                const user = await fetchUser(data.access_token);
                dispatch({ type: 'AUTHENTICATED', user, identity });
                return afterUrl ? { afterSignInUrl: afterUrl } : {};
            } catch (err) {
                clearPkceParams();
                dispatch({ type: 'ERROR', error: err instanceof Error ? err.message : 'Token exchange failed' });
                throw err;
            }
        })();

        if (code) {
            callbackInflightRef.current = { code, promise };
            promise.catch(() => {
                if (callbackInflightRef.current?.promise === promise) {
                    callbackInflightRef.current = null;
                }
            });
        }

        return promise;
    }, [authModule, resolvedRedirectUri, fetchUser, session, dispatch]);

    const handleCallback = useCallback((): Promise<CallbackResult> => {
        callbackOwnedRef.current = true;
        return runCallback();
    }, [runCallback]);

    // ── Sign Up ──────────────────────────────────────────────────────

    // `params` is intentionally unused: PKCE mode opens the hosted
    // registration page, and password mode throws (no JSON registration
    // endpoint exists — see below). The signature is kept so the call site
    // does not change when Phase 4 adds inline registration.
    const signUp = useCallback(async (_params: {
        email: string;
        password: string;
        firstName?: string;
        lastName?: string;
    }, options?: { afterSignUpUrl?: string }) => {
        if (authStrategy === 'pkce') {
            // An authorization request that opens the hosted sign-up page
            // (`prompt=create`), so that the new account comes back to this
            // app signed in. A link to the page alone ended at LumoAuth.
            signInWithRedirect({
                prompt: 'create',
                afterSignInUrl: options?.afterSignUpUrl || afterSignUpUrl,
            });
            return;
        }

        // Password mode — inline registration is NOT supported by the server.
        //
        // This previously POSTed to /orgs/{orgId}/api/v1/auth/register, which
        // does not exist and always 404'd, surfacing as a generic
        // "Registration failed". Registration is currently a server-rendered
        // form at /orgs/{orgId}/register, so there is no JSON endpoint to
        // create an account and return tokens.
        //
        // Fail with an actionable message instead of a silent 404. A JSON
        // registration endpoint is Phase 4 of the frontend-SDK plan; until it
        // lands, send users to the hosted page via `redirectToSignUp()`.
        dispatch({
            type: 'ERROR',
            error: 'inline_registration_unsupported',
        });
        throw new Error(
            'Inline registration is not supported by this LumoAuth server: there is no JSON ' +
            'registration endpoint. Use redirectToSignUp() to send the user to the hosted ' +
            `registration page (${address.page('register')}), ` +
            'or set authStrategy: "pkce".',
        );
    }, [authStrategy, address, afterSignUpUrl, signInWithRedirect, dispatch]);

    // ── Magic Link ───────────────────────────────────────────────────

    // The link signs the person in on the LumoAuth origin and returns them
    // to `returnTo`. Without one they come back to this page, marked so that
    // the effect below can finish the sign-in here (see utils/magicLink).
    const sendMagicLink = useCallback(async (email: string, returnTo?: string, options?: { captchaToken?: string }) => {
        const target = returnTo
            ?? (typeof window !== 'undefined' ? defaultMagicLinkReturnTo(window.location.href) : undefined);
        const result = await authModule.requestMagicLink({ email, returnTo: target, captchaToken: options?.captchaToken });
        if (!result.sent) {
            throw new Error('The sign-in link request was not accepted.');
        }
    }, [authModule]);

    // ── Email-First: check email existence ───────────────────────────

    // Return the whole discovery payload. This used to collapse to
    // `result.exists`, which made the other nine fields — the ones that tell a
    // sign-in card which methods will actually work — unreachable from React.
    const checkEmail = useCallback(
        (email: string): Promise<EmailCheckResult> => authModule.checkEmailExists(email),
        [authModule],
    );

    // ── Sign Out ─────────────────────────────────────────────────────

    const signOut = useCallback(async (options?: { afterSignOutUrl?: string }) => {
        // SSR/non-browser: there's no IdP redirect to do, so just end the
        // session and exit. Everything below requires `window`.
        if (typeof window === 'undefined') {
            await session.signOut();
            dispatch({ type: 'UNAUTHENTICATED' });
            return;
        }

        const targetUrl = options?.afterSignOutUrl || afterSignOutUrl || '/';

        // A server-managed store (the cookie adapter): the app's own logout
        // route revokes the tokens, clears its cookie and sends the browser
        // through LumoAuth's end-session endpoint with the ID token that only
        // the server holds. Its cookie must still be there when the browser
        // arrives, so the store is not cleared from here.
        if (storage?.serverManaged && storage.signOutUrl) {
            const signOutUrl = new URL(storage.signOutUrl, window.location.origin);
            const target = new URL(targetUrl, window.location.origin);
            if (target.origin === window.location.origin) {
                signOutUrl.searchParams.set('return_to', `${target.pathname}${target.search}`);
            }
            await session.clearSession(null, { emit: false, keepStorage: true });
            window.location.replace(signOutUrl.toString());
            await new Promise<void>(() => { });
        }

        // End the session here and revoke it at LumoAuth (the refresh token,
        // which ends its access tokens too; see LumoAuthSession#signOut).
        // This happens *before* navigating, so that nothing survives in
        // sessionStorage if the navigation is somehow cancelled. It never
        // fails because of the revocation, and waits for it only briefly.
        //
        // emit:false is load-bearing. We do NOT report the sign-out to this
        // tree: doing so would re-render it, mount any
        // <SignedOut><RedirectToSignIn /></SignedOut> guard, and its effect
        // would race a second `window.location.href = authorizeUrl`
        // assignment that overwrites our pending logout navigation — sending
        // the user straight back to /authorize where the IdP session is still
        // alive and silently re-issues a code (defeating logout entirely).
        // Other tabs are still told to sign out.
        //
        // A second call while the first one still waits shares its result, so
        // that it has the ID token too.
        const ended = await (signingOutRef.current ??= session.signOut({ emit: false }).catch((err: unknown) => {
            signingOutRef.current = null; // The store could not be cleared: the next call tries again.
            throw err;
        }));

        const params = new URLSearchParams({
            post_logout_redirect_uri: new URL(targetUrl, window.location.origin).toString(),
        });
        if (ended.idToken) {
            params.set('id_token_hint', ended.idToken);
        }
        const logoutUrl = `${address.url('oauth.logout')}?${params.toString()}`;

        // Use replace() so the dashboard URL doesn't sit in browser history
        // as the back-target after logout.
        window.location.replace(logoutUrl);

        // Block forever — the page is unloading. This guarantees no caller
        // code runs after signOut() resolves and tries to navigate elsewhere.
        await new Promise<void>(() => { });
    }, [address, afterSignOutUrl, session, storage, dispatch]);

    // ── Initialize (check for existing session) ──────────────────────

    useEffect(() => {
        let cancelled = false;

        async function init() {
            if (typeof window === 'undefined') return;

            // Back from a mailed sign-in link (see utils/magicLink): take the
            // marker off the URL now; the sign-in itself starts below, once
            // the store has said that nobody is signed in here. The ref
            // survives React StrictMode running this effect twice.
            const back = takeMagicLinkContinue(window.location.href);
            if (back.found) {
                magicLinkContinueRef.current = true;
                window.history.replaceState(window.history.state, '', back.cleanUrl);
            }

            // ── Check for OAuth callback params (code + state in URL) ──
            const params = new URLSearchParams(window.location.search);
            const code = params.get('code');
            const returnedState = params.get('state');

            if (code && returnedState) {
                // Guard against React StrictMode double-invocation in dev mode.
                // The auth code is single-use — a second call would get a 401.
                if (callbackHandledRef.current) return;
                callbackHandledRef.current = true;

                try {
                    const { afterSignInUrl: target } = await runCallback();
                    if (cancelled) return;

                    // Clean the URL — remove OAuth params. Not when the
                    // callback page already went on (a memory store changes
                    // the address in place): that address is the app's.
                    const page = new URL(window.location.href);
                    if (page.searchParams.get('code') === code) {
                        for (const name of ['code', 'state', 'iss', 'session_state']) page.searchParams.delete(name);
                        window.history.replaceState(window.history.state, '', `${page.pathname}${page.search}${page.hash}`);
                    }

                    // No callback page in this app: the provider goes where
                    // the sign-in asked to end.
                    if (target && !callbackOwnedRef.current
                        && new URL(target, window.location.href).href !== window.location.href) {
                        goAfterSignIn(target, { tokensSurviveReload });
                    }
                    return;
                } catch {
                    callbackHandledRef.current = false;
                    if (!cancelled) dispatch({ type: 'UNAUTHENTICATED' });
                    return;
                }
            }

            // Restoring an existing session is the store's job — it knows which
            // storage adapter is in play. This used to read sessionStorage
            // directly, which silently ignored the `storage` prop: with
            // localStorage the provider found nothing, declared the user signed
            // out, and then the store hydrated and said signed-in — leaving a
            // session with no user attached.
        }

        init().then(async () => {
            // Settle status, tokens and the refresh timer from whichever
            // storage adapter is configured.
            if (cancelled) return;
            await session.hydrate();
            if (cancelled || !magicLinkContinueRef.current) return;
            magicLinkContinueRef.current = false;
            if (!session.getSnapshot().isSignedIn) {
                signInWithRedirect();
            }
        });
        return () => { cancelled = true; };
    }, [runCallback, session, signInWithRedirect, tokensSurviveReload, dispatch]);

    // Keep the user in sync with the session.
    //
    // The store can become authenticated without this provider having done the
    // sign-in: hydrate() restores from storage on load, and a BroadcastChannel
    // message adopts tokens from another tab. Both used to leave `user` null,
    // so <SignedIn> rendered with no identity — a signed-in shell showing a
    // blank email. Fetching here covers every path uniformly. When another
    // person signs in, `identity` changes: the old profile stops counting at
    // once, and an answer that is still on its way for it is dropped.
    useEffect(() => {
        let cancelled = false;
        if (!sessionState.isSignedIn) {
            setProfile(null);
            setUserFailed(false);
            return;
        }
        // Already have the profile of this person; nothing to do. Without
        // this guard the effect would refetch on every token refresh.
        if (user) return;
        const { identity } = sessionState;
        setUserFailed(false);

        void (async () => {
            const token = await session.getToken().catch(() => null);
            if (cancelled || !token) return;
            try {
                const fetched = await fetchUser(token);
                if (!cancelled) {
                    setProfile({ user: fetched, identity });
                    setUserFailed(false);
                }
            } catch {
                if (!cancelled) setUserFailed(true);
                // Leave the session alone: a failed /userinfo does not mean the
                // token is invalid, and signing the user out here would turn a
                // transient network error into a logout.
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [sessionState.isSignedIn, sessionState.identity, user, session, fetchUser]);

    // ── Context Value ────────────────────────────────────────────────

    const contextValue = useMemo<LumoAuthContextValue>(() => ({
        ...state,
        signIn,
        signInWithRedirect,
        signInWithSocial,
        signUp,
        signOut,
        getToken,
        handleCallback,
        sendMagicLink,
        checkEmail,
        authStrategy,
        userFailed: userFailed && !state.user,
        sessionIdentity: sessionState.identity,
        config: {
            // On a custom domain, the origin in use is that domain.
            domain: address.isCustomDomain ? address.baseUrl : (domain ?? ''),
            orgId: orgId ?? '',
            customDomain: address.customDomain,
            clientId,
            redirectUri: resolvedRedirectUri,
            afterSignInUrl,
            afterSignUpUrl,
            afterSignOutUrl,
            tokensSurviveReload,
        },
    }), [tokensSurviveReload, userFailed, sessionState.identity, state, signIn, signInWithRedirect, signInWithSocial, signUp, signOut, getToken, handleCallback, sendMagicLink, checkEmail, authStrategy, domain, orgId, address, clientId, resolvedRedirectUri, afterSignInUrl, afterSignUpUrl, afterSignOutUrl]);

    return (
        <LumoAuthContext.Provider value={contextValue}>
            {children}
        </LumoAuthContext.Provider>
    );
}
