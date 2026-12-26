import { useState, useEffect, useCallback, useMemo } from 'react';
import { LumoAuth } from '@lumoauth/client';
import type { ZanzibarCheckRequest, AbacCheckRequest, EmailCheckResult } from '@lumoauth/client';
import { resolveZanzibarSubject } from './utils/zanzibar';
import { currentDecision, decisionAnswer, type DecisionAnswer } from './utils/decision';
import { useLumoAuthContext } from './provider';
import type { LumoAuthContextValue, LumoAuthUser, UseMagicLinkReturn, UseEmailFirstReturn } from './types';

// ─── useAuth ──────────────────────────────────────────────────────────

/**
 * Primary hook for accessing auth state and actions.
 *
 * @example
 * ```tsx
 * const { user, isSignedIn, signIn, signOut } = useAuth();
 * ```
 */
export function useAuth(): LumoAuthContextValue {
    return useLumoAuthContext();
}

// ─── useUser ──────────────────────────────────────────────────────────

/**
 * Returns the current user object, or null if not signed in.
 *
 * @example
 * ```tsx
 * const user = useUser();
 * if (user) console.log(user.email);
 * ```
 */
export function useUser(): LumoAuthUser | null {
    const { user } = useLumoAuthContext();
    return user;
}

// ─── useSignIn ────────────────────────────────────────────────────────

/**
 * Returns sign-in utilities.
 *
 * @example
 * ```tsx
 * const { signIn, signInWithRedirect, isLoading } = useSignIn();
 * ```
 */
export function useSignIn() {
    const { signIn, signInWithRedirect, status } = useLumoAuthContext();
    return {
        signIn,
        signInWithRedirect,
        isLoading: status === 'loading',
    };
}

// ─── useSession ───────────────────────────────────────────────────────

/**
 * Returns session-related state.
 *
 * @example
 * ```tsx
 * const { isActive, isLoaded, getToken } = useSession();
 * ```
 */
export function useSession() {
    const { isSignedIn, isLoaded, getToken, status } = useLumoAuthContext();
    return {
        isActive: isSignedIn,
        isLoaded,
        getToken,
        status,
    };
}

// ─── useLumoAuth ──────────────────────────────────────────────────────

/**
 * Returns a configured `LumoAuth` SDK client for making authorization
 * checks (RBAC, ReBAC, ABAC). The client's token is automatically
 * wired to the current session.
 *
 * @example
 * ```tsx
 * const client = useLumoAuth();
 * const canEdit = await client.permissions.check('documents.edit');
 * ```
 */
export function useLumoAuth(): LumoAuth {
    const { getToken, config } = useLumoAuthContext();

    const client = useMemo(
        () =>
            new LumoAuth({
                baseUrl: config.domain,
                customDomain: config.customDomain,
                orgId: config.orgId,
                clientId: config.clientId,
                token: () => getToken().then((t) => t || ''),
            }),
        [config.domain, config.customDomain, config.orgId, config.clientId, getToken]
    );

    return client;
}

// ─── Authorization checks ─────────────────────────────────────────────

/**
 * Run one check and keep its answer with the question that it belongs to.
 * `question` names it; `null` means that there is nothing to ask. While
 * the answer for the current question is missing, nothing is allowed. A
 * failed check counts as a denial.
 */
function useDecision(
    question: string | null,
    client: LumoAuth,
    check: () => Promise<unknown>,
): { allowed: boolean; pending: boolean } {
    const [answer, setAnswer] = useState<DecisionAnswer | null>(null);
    // An answer is about one person: after a sign-in as someone else, also in
    // another tab, the question is a new one.
    const { sessionIdentity } = useLumoAuthContext();
    const key = question === null ? null : `${sessionIdentity ?? 0}:${question}`;

    useEffect(() => {
        if (key === null) {
            // Signed out: an earlier answer must not count for the next person.
            setAnswer(null);
            return;
        }
        let cancelled = false;
        Promise.resolve()
            .then(check)
            .then(
                (result) => {
                    if (!cancelled) setAnswer(decisionAnswer(key, client, result));
                },
                () => {
                    if (!cancelled) setAnswer(decisionAnswer(key, client, false));
                },
            );
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [client, key]);

    return currentDecision(answer, key, client);
}

// ─── usePermission ────────────────────────────────────────────────────

/**
 * Check an RBAC permission. Returns loading and allowed states. `allowed`
 * is `true` only after LumoAuth answered yes for this permission: while the
 * check runs, after a failed check and right after `slug` changed it is
 * `false`.
 *
 * @example
 * ```tsx
 * const { allowed, isLoading } = usePermission('documents.edit');
 * if (isLoading) return <Spinner />;
 * if (!allowed) return <NoAccess />;
 * ```
 */
export function usePermission(slug: string): { allowed: boolean; isLoading: boolean } {
    const client = useLumoAuth();
    const { isSignedIn, isLoaded } = useLumoAuthContext();
    const key = isLoaded && isSignedIn ? `permission:${slug}` : null;
    const { allowed, pending } = useDecision(key, client, () => client.permissions.check(slug));
    return { allowed, isLoading: !isLoaded || pending };
}

// ─── useZanzibar ──────────────────────────────────────────────────────

/**
 * Check a Zanzibar ReBAC relationship. Returns loading and allowed states.
 *
 * Without a `subject` the check is about the signed-in person
 * (`user:<sub>`), as in `<Protect zanzibar>`. A check about someone else
 * needs the `authz:check` scope or permission.
 *
 * @example
 * ```tsx
 * const { allowed, isLoading } = useZanzibar({
 *   object: 'document:readme',
 *   relation: 'editor',
 * });
 * ```
 */
export function useZanzibar(
    request: Omit<ZanzibarCheckRequest, 'subject'> & { subject?: string },
): { allowed: boolean; isLoading: boolean } {
    const client = useLumoAuth();
    const { isSignedIn, isLoaded, user, userFailed } = useLumoAuthContext();

    const { object, relation } = request;
    // An empty string is a mistake of the caller, not "the signed-in person".
    const subject = request.subject === undefined ? resolveZanzibarSubject(undefined, user) : request.subject;
    // Without the profile there is nobody to ask about: wait for it, and
    // count a profile that could not be loaded as denied.
    const waiting = subject === null && !userFailed;

    const key = isLoaded && isSignedIn && subject !== null ? `zanzibar:${JSON.stringify([object, relation, subject])}` : null;
    const { allowed, pending } = useDecision(key, client, () =>
        client.zanzibar.check({ object, relation, subject: subject as string }),
    );
    return { allowed, isLoading: !isLoaded || (isSignedIn && waiting) || pending };
}

// ─── useAbac ──────────────────────────────────────────────────────────

/**
 * Check an ABAC policy. Returns loading and allowed states.
 *
 * @example
 * ```tsx
 * const { allowed, isLoading } = useAbac({
 *   resourceType: 'document',
 *   action: 'read',
 *   resourceId: 'doc-123',
 * });
 * ```
 */
export function useAbac(request: AbacCheckRequest): { allowed: boolean; isLoading: boolean } {
    const client = useLumoAuth();
    const { isSignedIn, isLoaded } = useLumoAuthContext();

    const requestKey = `${request.resourceType}:${request.action}:${request.resourceId || ''}`;
    const key = isLoaded && isSignedIn ? `abac:${requestKey}` : null;
    const { allowed, pending } = useDecision(key, client, () => client.abac.check(request).then((res) => res?.allowed));
    return { allowed, isLoading: !isLoaded || pending };
}

// ─── useMagicLink ─────────────────────────────────────────────────────

/**
 * Hook for requesting a sign-in link by email from your own form.
 *
 * It keeps the loading, sent and error state. `isSent` means that the server
 * accepted the request; the link is mailed only when the address belongs to
 * an account. The person opens the link, confirms on the LumoAuth page and
 * comes back to the page the request was made from, where the provider signs
 * them in. Pass a second argument to `sendMagicLink` to return them elsewhere.
 *
 * The request must come from one of the application's allowed origins, and
 * the organization must have sign-in links switched on.
 *
 * @example
 * ```tsx
 * const { sendMagicLink, isLoading, isSent, error, reset } = useMagicLink();
 *
 * if (isSent) return <p>Check your inbox!</p>;
 *
 * return (
 *   <form onSubmit={e => { e.preventDefault(); sendMagicLink(email); }}>
 *     <input value={email} onChange={e => setEmail(e.target.value)} type="email" />
 *     <button type="submit" disabled={isLoading}>
 *       {isLoading ? 'Sending…' : 'Send sign-in link'}
 *     </button>
 *     {error && <p>{error}</p>}
 *   </form>
 * );
 * ```
 */
export function useMagicLink(): UseMagicLinkReturn {
    const { sendMagicLink: sendMagicLinkCtx } = useLumoAuthContext();
    const [isLoading, setIsLoading] = useState(false);
    const [isSent, setIsSent] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [errorCode, setErrorCode] = useState<string | null>(null);

    const sendMagicLink = useCallback(async (email: string, returnTo?: string, options?: { captchaToken?: string }) => {
        setIsLoading(true);
        setIsSent(false);
        setError(null);
        setErrorCode(null);
        try {
            await sendMagicLinkCtx(email, returnTo, options);
            setIsSent(true);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to send magic link');
            const code = (err as { code?: unknown } | null)?.code;
            setErrorCode(typeof code === 'string' ? code : null);
        } finally {
            setIsLoading(false);
        }
    }, [sendMagicLinkCtx]);

    const reset = useCallback(() => {
        setIsSent(false);
        setError(null);
        setErrorCode(null);
        setIsLoading(false);
    }, []);

    return { sendMagicLink, isLoading, isSent, error, errorCode, reset };
}

// ─── useEmailFirst ────────────────────────────────────────────────────

/**
 * Hook for email-first login flows.
 *
 * Asks which sign-in methods the organization offers, so that your form can
 * show the next step after an address was typed. The answer is the same for
 * every address: it does not say whether the address has an account, so do
 * not branch on "known user" versus "new user". `exists` is `true` whenever
 * the server answered, and `false` only when the check was not available.
 *
 * @example
 * ```tsx
 * const { checkEmail, isLoading, reset } = useEmailFirst();
 * const { signIn } = useAuth();
 *
 * async function handleEmailSubmit(email: string) {
 *   const methods = await checkEmail(email);
 *   if (!methods.exists) return signIn();            // check not available: hosted login page
 *   if (methods.magicLinkEnabled) return showMagicLinkOption();
 *   if (methods.passwordEnabled) return showPasswordStep();
 *   signIn();
 * }
 * ```
 */
export function useEmailFirst(): UseEmailFirstReturn {
    const { checkEmail: checkEmailCtx } = useLumoAuthContext();
    const [isLoading, setIsLoading] = useState(false);
    const [result, setResult] = useState<EmailCheckResult | null>(null);

    const checkEmail = useCallback(async (email: string): Promise<EmailCheckResult> => {
        setIsLoading(true);
        try {
            const res = await checkEmailCtx(email);
            setResult(res);
            return res;
        } finally {
            setIsLoading(false);
        }
    }, [checkEmailCtx]);

    const reset = useCallback(() => {
        setResult(null);
        setIsLoading(false);
    }, []);

    return { checkEmail, isLoading, result, exists: result?.exists ?? null, reset };
}
