// agentTokenForUser(): the agent's token for the user who is signed in with
// the application's own sign-in library.
//
// The application keeps its identity provider (Clerk, Auth0, Auth.js,
// Supabase, Firebase or another one). This helper takes a function that
// returns the user's JWT from that library, and asks LumoAuth for a token
// with which the agent acts for that user (`LumoAgent#tokenForUser`, an
// RFC 8693 token exchange). It imports no package of any identity provider.
import { createHash } from 'node:crypto';
import { LumoAgent, type TokenForUserOptions } from '@lumoauth/agent';
import { LumoAuthValidationError } from '@lumoauth/shared';

/** The part of `LumoAgent` that the helper uses. */
export interface UserTokenAgent {
    tokenForUser(options: TokenForUserOptions): Promise<string>;
}

/** The options of {@link agentTokenForUser}. */
export interface AgentTokenForUserOptions {
    /**
     * The agent. Default: `new LumoAgent()`, made once for the process. It
     * reads `LUMOAUTH_URL` and `LUMOAUTH_ORG_ID` and the enrollment that
     * `npx lumoauth init` stored, or the agent's credential from the
     * environment.
     */
    agent?: UserTokenAgent;
    /** The scopes for the token: one space-separated string, or a list. */
    scope?: string | readonly string[];
    /** The one API that the token is for (RFC 8707). */
    resource?: string;
    /**
     * `false`: ask LumoAuth on every call. By default the answer is kept in
     * the memory of this process for the same user token, scope and
     * resource, until 30 seconds before the earlier of its own expiry and
     * the expiry of the user's token.
     */
    cache?: boolean;
}

interface Kept {
    token: string;
    /** Seconds since 1970. */
    until: number;
}

const MAX_KEPT = 1000;
const EARLY_SECONDS = 30;
/** One store for each agent: a token that one agent got is never given out for another. */
const stores = new WeakMap<object, { kept: Map<string, Kept>; running: Map<string, Promise<string>> }>();
let defaultAgent: LumoAgent | undefined;

/** The `exp` of a JWT, read without a check of the signature, or null. Used only to decide when to ask again. */
function expiryOf(jwt: string): number | null {
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    try {
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
        return typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp : null;
    } catch {
        return null;
    }
}

function scopeText(scope: AgentTokenForUserOptions['scope']): string {
    if (scope === undefined) return '';
    const values = typeof scope === 'string' ? scope.split(' ') : [...scope];
    return values
        .filter((value) => typeof value === 'string' && value !== '')
        .sort()
        .join(' ');
}

/**
 * The agent's token for the user who is signed in with your own sign-in
 * library.
 *
 * ```ts
 * import { auth } from '@clerk/nextjs/server';
 * import { agentTokenForUser } from '@lumoauth/nextjs/server';
 *
 * const token = await agentTokenForUser(async () => (await auth()).getToken(), { scope: 'invoices:read' });
 * if (!token) return new Response('Sign in first', { status: 401 });
 * ```
 *
 * `getUserToken` returns the JWT that your identity provider issued for the
 * user of this request, or `null` when nobody is signed in. The answer is an
 * access token of LumoAuth: its `sub` is the user, its `act` is the agent,
 * and its `subject_origin` names your identity provider and the user's
 * subject there.
 *
 * The organization registers the identity provider first, in the portal
 * under "Users from your identity provider". LumoAuth refuses the token of
 * an identity provider that is not registered.
 *
 * Runs in the Node.js runtime, not in the edge runtime.
 *
 * @returns The token, or `null` when `getUserToken` returned no token.
 * @throws LumoAuthValidationError when `getUserToken` is no function, or when it returned a value that is not a JWT.
 * @throws LumoAuthApiError when LumoAuth refuses; `body.error_description` and `body.error_uri` say why.
 */
export async function agentTokenForUser(
    getUserToken: () => string | null | undefined | Promise<string | null | undefined>,
    options: AgentTokenForUserOptions = {},
): Promise<string | null> {
    if (typeof getUserToken !== 'function') {
        throw new LumoAuthValidationError('agentTokenForUser() needs a function that returns the token of the signed-in user.', [
            { field: 'getUserToken' },
        ]);
    }
    const subjectToken = await getUserToken();
    if (subjectToken === null || subjectToken === undefined || subjectToken === '') return null;

    const agent = options.agent ?? (defaultAgent ??= new LumoAgent());
    const request: TokenForUserOptions = {
        subjectToken,
        ...(options.scope !== undefined ? { scope: options.scope } : {}),
        ...(options.resource !== undefined ? { resource: options.resource } : {}),
    };
    // A value that is not text goes to the agent, which refuses it before any request.
    if (options.cache === false || typeof subjectToken !== 'string') {
        return agent.tokenForUser(request);
    }
    let store = stores.get(agent);
    if (!store) {
        store = { kept: new Map(), running: new Map() };
        stores.set(agent, store);
    }
    const { kept, running } = store;

    const now = Date.now() / 1000;
    // The key holds a digest of the user's token, never the token.
    const key = createHash('sha256')
        .update(`${subjectToken}\n${scopeText(options.scope)}\n${options.resource ?? ''}`)
        .digest('base64url');
    const have = kept.get(key);
    if (have && have.until > now) return have.token;
    if (have) kept.delete(key);

    let pending = running.get(key);
    if (!pending) {
        pending = agent
            .tokenForUser(request)
            .then((token) => {
                const own = expiryOf(token);
                const users = expiryOf(subjectToken);
                // A token without a readable expiry is not kept.
                if (own !== null) {
                    const until = Math.min(own, users ?? own) - EARLY_SECONDS;
                    if (until > Date.now() / 1000) {
                        if (kept.size >= MAX_KEPT) {
                            const oldest = kept.keys().next().value;
                            if (oldest !== undefined) kept.delete(oldest);
                        }
                        kept.set(key, { token, until });
                    }
                }
                return token;
            })
            .finally(() => {
                running.delete(key);
            });
        running.set(key, pending);
    }
    return pending;
}

/**
 * Forget the kept tokens of `agent`, or of the default agent together with
 * the default agent itself. Call it after the agent's enrollment changed.
 */
export function forgetAgentTokens(agent?: UserTokenAgent): void {
    if (agent !== undefined) {
        stores.delete(agent);
        return;
    }
    if (defaultAgent) stores.delete(defaultAgent);
    defaultAgent = undefined;
}
