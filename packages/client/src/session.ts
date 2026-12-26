import { AuthModule, type TokenResponse } from '@lumoauth/shared';
import {
    defaultStorage,
    EMPTY_TOKENS,
    type StoredTokens,
    type TokenStorage,
} from './storage';

/**
 * Framework-agnostic session runtime.
 *
 * This owns everything that is not React: token persistence, the refresh
 * schedule, the PKCE handshake, and cross-tab coordination. `@lumoauth/react`
 * is a thin binding over it, and a Vue or Svelte binding would be the same
 * shape — which is the reason this exists as a standalone class rather than
 * living inside a provider component.
 *
 * Subscribe/getSnapshot are deliberately shaped for React's
 * `useSyncExternalStore`, but they are plain functions with no React
 * dependency.
 */

export type SessionStatus = 'loading' | 'authenticated' | 'unauthenticated';

export interface SessionState {
    status: SessionStatus;
    isLoaded: boolean;
    isSignedIn: boolean;
    /**
     * Why the last operation failed, if it did. The previous implementation
     * discarded this — an ERROR action collapsed to `unauthenticated` and the
     * message was dropped, so callers could not tell "signed out" from
     * "refresh failed".
     */
    error: string | null;
    /**
     * Goes up when the session may belong to another person: after a new
     * sign-in in this tab or in another one, and not after a renewal of the
     * same tokens. Whatever a page keeps about the signed-in person (the
     * profile, an answer to a check) is valid for one value only. Absent
     * before the first change of the state.
     */
    identity?: number;
}

const INITIAL: SessionState = {
    status: 'loading',
    isLoaded: false,
    isSignedIn: false,
    error: null,
};

/** The `sub` of a JWT, read without verification and only to compare it; `undefined` for another token. */
function subjectOf(token: string | null): string | undefined {
    try {
        const part = token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const bytes = Uint8Array.from(atob(part), (c) => c.charCodeAt(0));
        const claims = JSON.parse(new TextDecoder().decode(bytes)) as { sub?: unknown } | null;
        return typeof claims?.sub === 'string' && claims.sub !== '' ? claims.sub : undefined;
    } catch {
        return undefined;
    }
}

/** Whether two sets of tokens are of the same person. `false` when the tokens do not say it. */
function samePerson(a: StoredTokens, b: StoredTokens): boolean {
    if (a.accessToken && a.accessToken === b.accessToken) return true;
    for (const name of ['accessToken', 'idToken'] as const) {
        const [x, y] = [subjectOf(a[name]), subjectOf(b[name])];
        if (x !== undefined && y !== undefined) return x === y;
    }
    return false;
}

/** Refresh this long before expiry rather than at it. */
const REFRESH_MARGIN_MS = 60_000;
/** `getToken()` refreshes proactively inside this window. */
const PROACTIVE_WINDOW_MS = 30_000;
/** Never schedule a timer shorter than this, to avoid a refresh storm. */
const MIN_TIMER_MS = 5_000;

/**
 * How long a sign-out waits for the revocation. The request itself goes on
 * after that, also when the page goes away (`keepalive`).
 */
const REVOKE_WAIT_MS = 2_000;
/** Refresh tokens of replaced sessions that are kept for the sign-out. */
const MAX_REPLACED = 10;

/** Cross-tab channel name. Also used as the leader-election lock name. */
const CHANNEL = 'lumoauth.session';

export interface SessionOptions {
    auth: AuthModule;
    redirectUri: string;
    scope?: string;
    storage?: TokenStorage;
    /**
     * Share the session across tabs. When enabled, a sign-out in one tab signs
     * the others out, only one tab performs a refresh, and a change of the
     * tokens is announced. The channel is a BroadcastChannel, which any
     * script of the origin can listen to, so it carries the tokens only for a
     * store whose tokens such a script can read anyway (`broadcastTokens`:
     * `sessionStorage`, `localStorage`). For the memory and cookie stores it
     * carries only signals: a cookie tab re-reads the session route, a memory
     * tab keeps its own session.
     * @default true
     */
    crossTab?: boolean;
    /** Called after tokens change, so the host can refetch the user. */
    onTokens?: (tokens: StoredTokens) => void;
}

interface Broadcast {
    type: 'tokens' | 'changed' | 'signout';
    tokens?: StoredTokens;
    /** The tokens come from a new sign-in, not from a refresh of the same one. */
    signIn?: boolean;
}

export class LumoAuthSession {
    private state: SessionState = INITIAL;
    private tokens: StoredTokens = EMPTY_TOKENS;
    private listeners = new Set<() => void>();
    private timer: ReturnType<typeof setTimeout> | null = null;
    private channel: BroadcastChannel | null = null;
    private unsubscribeStorage: (() => void) | null = null;
    private inflightRefresh: Promise<string | null> | null = null;
    /** Goes up when the session ends, so that a refresh still under way cannot bring it back. */
    private ended = 0;
    /** See {@link SessionState.identity}. */
    private identity = 0;
    /**
     * Refresh tokens that another sign-in replaced while this tab was open
     * (a sign-in in a second tab reaches this one over the channel). Each can
     * belong to a grant of its own, so the sign-out revokes them too.
     */
    private replaced = new Set<string>();

    private readonly auth: AuthModule;
    private readonly storage: TokenStorage;
    private readonly redirectUri: string;
    private readonly scope: string;
    private readonly onTokens?: (t: StoredTokens) => void;

    constructor(opts: SessionOptions) {
        this.auth = opts.auth;
        this.storage = opts.storage ?? defaultStorage();
        this.redirectUri = opts.redirectUri;
        this.scope = opts.scope ?? 'openid profile email';
        this.onTokens = opts.onTokens;

        if (opts.crossTab !== false && typeof BroadcastChannel !== 'undefined') {
            this.channel = new BroadcastChannel(CHANNEL);
            this.channel.onmessage = (e: MessageEvent<Broadcast>) => this.onBroadcast(e.data);
        }
        this.unsubscribeStorage =
            this.storage.subscribe?.(() => {
                void this.hydrate();
            }) ?? null;
    }

    // ── Store interface ──────────────────────────────────────────────

    subscribe = (fn: () => void): (() => void) => {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    };

    getSnapshot = (): SessionState => this.state;

    /** Server snapshot for `useSyncExternalStore` — always the loading state. */
    getServerSnapshot = (): SessionState => INITIAL;

    /** Take tokens that this tab did not get by renewing its own: they can be of another person. */
    private take(tokens: StoredTokens, signIn = false): void {
        if (signIn || !samePerson(this.tokens, tokens)) this.identity++;
        this.tokens = tokens;
    }

    private emit(next: Partial<SessionState>): void {
        this.state = { ...this.state, ...next, identity: this.identity };
        this.listeners.forEach((l) => l());
    }

    // ── Lifecycle ────────────────────────────────────────────────────

    /** Load persisted tokens and settle into signed-in or signed-out. */
    async hydrate(): Promise<void> {
        const ended = this.ended;
        const tokens = await this.storage.get();
        if (this.ended !== ended) return; // Signed out meanwhile: these tokens are from before.
        this.take(tokens);

        if (!tokens.accessToken) {
            this.emit({ status: 'unauthenticated', isLoaded: true, isSignedIn: false });
            return;
        }
        if (tokens.expiresAt && tokens.expiresAt <= Date.now()) {
            const refreshed = await this.refresh();
            if (!refreshed) return; // refresh() already emitted signed-out
        }
        this.scheduleRefresh();
        this.emit({ status: 'authenticated', isLoaded: true, isSignedIn: true, error: null });
        this.onTokens?.(this.tokens);
    }

    dispose(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.channel?.close();
        this.channel = null;
        this.unsubscribeStorage?.();
        this.unsubscribeStorage = null;
        this.listeners.clear();
    }

    // ── Tokens ───────────────────────────────────────────────────────

    getTokens(): Readonly<StoredTokens> {
        return this.tokens;
    }

    private async persist(tokens: StoredTokens, signIn = false): Promise<void> {
        if (signIn) this.take(tokens, true);
        else this.tokens = tokens;
        await this.storage.set(tokens);
        this.channel?.postMessage(
            (this.storage.broadcastTokens === true
                ? { type: 'tokens', tokens, ...(signIn ? { signIn } : {}) }
                : { type: 'changed' }) satisfies Broadcast,
        );
        this.onTokens?.(tokens);
    }

    static tokensFrom(res: TokenResponse, previous?: StoredTokens): StoredTokens {
        return {
            accessToken: res.access_token,
            // A refresh response may omit the refresh token when it is not
            // rotated; keep the existing one rather than losing the session.
            refreshToken: res.refresh_token ?? previous?.refreshToken ?? null,
            idToken: res.id_token ?? previous?.idToken ?? null,
            expiresAt: Date.now() + res.expires_in * 1000,
        };
    }

    /**
     * A valid access token, refreshing first if it is about to expire.
     * Returns null when there is no session.
     */
    async getToken(): Promise<string | null> {
        const { accessToken, expiresAt } = this.tokens;
        if (!accessToken) return null;
        if (expiresAt && expiresAt - Date.now() < PROACTIVE_WINDOW_MS) {
            return this.refresh();
        }
        return accessToken;
    }

    /**
     * Refresh the access token.
     *
     * Concurrent callers share one in-flight request. Across tabs, a Web Lock
     * elects a single refresher — without it, every tab refreshes on its own
     * timer and they race on a rotated refresh token, so all but the winner
     * are signed out.
     */
    async refresh(): Promise<string | null> {
        if (this.inflightRefresh) return this.inflightRefresh;
        this.inflightRefresh = this.doRefresh().finally(() => {
            this.inflightRefresh = null;
        });
        return this.inflightRefresh;
    }

    private async doRefresh(): Promise<string | null> {
        // A server-managed store (the cookie adapter) has no refresh token in
        // the browser: the server refreshes. Read the store again; never
        // sign out, and never call storage.clear(), which ends the server
        // session, because of a stale token.
        if (this.storage.serverManaged) return this.rereadServer();

        if (!this.tokens.refreshToken) {
            await this.clearSession('no_refresh_token');
            return null;
        }

        const ended = this.ended;
        const run = async (): Promise<string | null> => {
            // Another tab may have refreshed while we waited for the lock.
            //
            // Check BOTH the shared store and our own in-memory tokens. Storage
            // alone is not enough: with a per-tab adapter (the default,
            // sessionStorage) `storage.get()` returns this tab's private copy
            // and never sees the winner's rotated token — but the winner also
            // broadcasts, and onBroadcast() updates `this.tokens`. Consulting
            // both makes the check work for shared and per-tab adapters alike.
            const stored = await this.storage.get();
            // Signed out while this call waited: what it read is from before.
            if (this.ended !== ended) return null;
            const fresher = [stored, this.tokens]
                .filter((t) => t.accessToken && t.expiresAt)
                .sort((a, b) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0))[0];

            if (fresher && (fresher.expiresAt ?? 0) - Date.now() > PROACTIVE_WINDOW_MS) {
                this.take(fresher);
                this.scheduleRefresh();
                if (this.identity !== (this.state.identity ?? 0)) this.emit({});
                return fresher.accessToken;
            }

            // Read the refresh token HERE, inside the lock, not before waiting
            // for it. The server rotates and revokes on use, so a value
            // captured before the lock is already spent by the time the loser
            // acquires it — the request 400s and the tab is signed out.
            const refreshToken = this.tokens.refreshToken;
            if (!refreshToken) {
                await this.clearSession('no_refresh_token');
                return null;
            }

            try {
                const res = await this.auth.refreshToken(refreshToken);
                if (this.ended !== ended) {
                    // Signed out while the request was under way: the new
                    // tokens are not kept here, and they end at LumoAuth too.
                    await this.revoke([res.refresh_token ?? refreshToken]);
                    return null;
                }
                await this.persist(LumoAuthSession.tokensFrom(res, this.tokens));
                this.scheduleRefresh();
                this.emit({ status: 'authenticated', isLoaded: true, isSignedIn: true, error: null });
                return this.tokens.accessToken;
            } catch {
                if (this.ended === ended) await this.clearSession('refresh_failed');
                return null;
            }
        };

        const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
        if (locks?.request) {
            return locks.request(CHANNEL + '.refresh', run) as Promise<string | null>;
        }
        return run();
    }

    /**
     * Read a server-managed store again. No session there: this tab signs
     * out (the server has already ended it). A session with a token that is
     * still stale (the server could not refresh yet): the tab stays signed in
     * and `getToken()` gives no token.
     */
    private async rereadServer(): Promise<string | null> {
        const fresh = await this.storage.get();
        if (!fresh.accessToken) {
            await this.clearSession('session_ended', { keepStorage: true });
            return null;
        }
        this.take(fresh);
        this.scheduleRefresh();
        this.emit({ status: 'authenticated', isLoaded: true, isSignedIn: true, error: null });
        this.onTokens?.(fresh);
        const live = !fresh.expiresAt || fresh.expiresAt - Date.now() > 0;
        return live ? fresh.accessToken : null;
    }

    private scheduleRefresh(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        const { expiresAt, refreshToken } = this.tokens;
        if (!expiresAt) return;
        // A server-managed store is read again shortly before expiry, but
        // not in a loop while the server reports a stale token.
        const reread = this.storage.serverManaged === true && expiresAt > Date.now();
        if (!refreshToken && !reread) return;
        const delay = Math.max(expiresAt - Date.now() - REFRESH_MARGIN_MS, MIN_TIMER_MS);
        this.timer = setTimeout(() => void this.refresh(), delay);
    }

    // ── Flows ────────────────────────────────────────────────────────

    /** Adopt tokens obtained elsewhere (e.g. a completed code exchange). */
    async adopt(res: TokenResponse): Promise<void> {
        this.rememberReplaced(res.refresh_token ?? null);
        // Nothing of the session before it: that one may be another person's.
        await this.persist(LumoAuthSession.tokensFrom(res), true);
        this.scheduleRefresh();
        this.emit({ status: 'authenticated', isLoaded: true, isSignedIn: true, error: null });
    }

    /** Build the PKCE authorization URL; the caller persists verifier + state. */
    buildAuthorizationUrl(extraParams?: Record<string, string>) {
        return this.auth.buildAuthorizationUrl({
            redirectUri: this.redirectUri,
            scope: this.scope,
            ...(extraParams ? { extraParams } : {}),
        });
    }

    /**
     * Sign out: drop the session in this tab and tell the other tabs, then
     * revoke it at LumoAuth (RFC 7009). The refresh token is revoked, which
     * also ends the access tokens of the same sign-in, whether or not the
     * access token has run out. Without a refresh token the access token is
     * revoked. A tab that gets the signal does the same with its own tokens.
     *
     * The local session goes first, and the revocation is best-effort: no
     * answer, an error or no network never keeps the person signed in here.
     * With a server-managed store (the cookie adapter) the server revokes.
     *
     * This does not end the LumoAuth session of the browser: send the browser
     * to `auth.buildEndSessionUrl()` with the returned `idToken` for that, as
     * `@lumoauth/react` does. `emit` is explained at {@link clearSession}.
     *
     * @returns the tokens that were dropped.
     */
    async signOut(opts: { emit?: boolean } = {}): Promise<StoredTokens> {
        const held = this.tokens;
        // Not read yet (a sign-out right after the page load), or changed by
        // another tab. A server-managed store has no refresh token to give.
        const stored = this.storage.serverManaged ? EMPTY_TOKENS : await (async () => this.storage.get())().catch(() => EMPTY_TOKENS);
        const revoked = this.revokeSession([held, stored]);
        await this.clearSession(null, opts);
        await revoked;
        return held.accessToken ? held : stored;
    }

    /** Revoke what `sessions` and the replaced sessions still hold. Never throws; waits a short time at most. */
    private revokeSession(sessions: StoredTokens[]): Promise<void> {
        const refreshTokens = new Set(this.replaced);
        this.replaced.clear();
        for (const s of sessions) if (s.refreshToken) refreshTokens.add(s.refreshToken);
        const live = sessions.find((s) => s.accessToken && !(s.expiresAt && s.expiresAt <= Date.now()));
        return this.revoke([...refreshTokens], refreshTokens.size === 0 ? live?.accessToken : null);
    }

    private async revoke(refreshTokens: string[], accessToken?: string | null): Promise<void> {
        if (this.storage.serverManaged) return;
        const one = async (token: string, tokenTypeHint: 'access_token' | 'refresh_token') =>
            // No Authorization header: the access token may have run out, and
            // the endpoint wants the client ID only (a public client).
            this.auth.revokeToken(token, undefined, { tokenTypeHint, keepalive: true });
        const requests = refreshTokens.map((t) => one(t, 'refresh_token'));
        if (accessToken) requests.push(one(accessToken, 'access_token'));
        if (requests.length === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, REVOKE_WAIT_MS);
        });
        await Promise.race([Promise.allSettled(requests), limit]);
        clearTimeout(timer);
    }

    /** Keep the current refresh token for the sign-out when a session with another one takes its place. */
    private rememberReplaced(next: string | null): void {
        const current = this.tokens.refreshToken;
        if (!current || current === next || this.storage.serverManaged) return;
        this.replaced.add(current);
        if (this.replaced.size > MAX_REPLACED) this.replaced.delete(this.replaced.values().next().value as string);
    }

    /**
     * Drop the session in this browser only. The tokens stay valid at
     * LumoAuth; {@link signOut} revokes them too.
     *
     * `emit: false` clears tokens and storage without notifying subscribers.
     * That is required during sign-out: emitting re-renders the tree, which
     * mounts any `<SignedOut><RedirectToSignIn/></SignedOut>` guard, whose
     * effect then races the pending logout navigation and sends the user back
     * to /authorize — where the IdP session is still alive and silently
     * re-issues a code, defeating logout entirely.
     */
    async clearSession(
        error: string | null = null,
        opts: { broadcast?: boolean; emit?: boolean; keepStorage?: boolean } = {},
    ): Promise<void> {
        const { broadcast = true, emit = true, keepStorage = false } = opts;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.ended++;
        this.tokens = EMPTY_TOKENS;
        // `keepStorage`: a server-managed store whose sign-out the browser
        // navigates to; the server clears its own session there.
        if (!keepStorage) await this.storage.clear();
        if (broadcast) this.channel?.postMessage({ type: 'signout' } satisfies Broadcast);
        if (emit) {
            this.emit({ status: 'unauthenticated', isLoaded: true, isSignedIn: false, error });
        }
    }

    // ── Cross-tab ────────────────────────────────────────────────────

    private onBroadcast(msg: Broadcast): void {
        if (!msg) return;
        if (msg.type === 'signout') {
            // This tab can hold a sign-in of its own, which the other tab
            // does not know: revoke it as well. Twice the same token is fine.
            void this.revokeSession([this.tokens]);
            // Do not re-broadcast: that would ping-pong between tabs.
            void this.clearSession(null, { broadcast: false });
            return;
        }
        if (msg.type === 'changed') {
            // Re-read the store: the session route for the cookie store. A
            // memory store re-reads its own tokens, so nothing changes.
            void this.hydrate();
            return;
        }
        // Tokens from the channel are adopted only for a store whose tokens
        // any script of the origin can read and write anyway: a tab with the
        // memory or cookie store never takes tokens that a script posted.
        if (msg.type === 'tokens' && msg.tokens && this.storage.broadcastTokens === true) {
            if (msg.signIn) this.rememberReplaced(msg.tokens.refreshToken);
            this.take(msg.tokens, msg.signIn);
            this.scheduleRefresh();
            this.emit({ status: 'authenticated', isLoaded: true, isSignedIn: true, error: null });
            this.onTokens?.(msg.tokens);
        }
    }
}

/** Minimal shape of the Web Locks API; not in every lib.dom version. */
interface LockManager {
    request<T>(name: string, cb: () => Promise<T>): Promise<T>;
}
