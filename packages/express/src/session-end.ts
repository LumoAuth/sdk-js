/**
 * Which sign-ins ended in this process a short time ago.
 *
 * A session store has no lock: a request that started before the sign-out
 * holds a copy of the session and may write it back after the sign-out. The
 * copy has the ID of the ended session and the tokens of its sign-in, so
 * the middleware asks here before it uses them.
 */
export class EndedSignIns {
  private readonly until = new Map<string, number>();

  constructor(
    private readonly ttlMs = 60 * 60_000,
    private readonly maxEntries = 10_000,
  ) {}

  /** @param req the request, while it still has the session that ends. */
  add(req: unknown, tokens: SignInTokens | undefined): void {
    const now = Date.now();
    // Oldest first: a Map keeps the order of insertion.
    for (const [token, until] of this.until) {
      if (until > now && this.until.size < this.maxEntries) break;
      this.until.delete(token);
    }
    for (const key of keysOf(req, tokens)) this.until.set(key, now + this.ttlMs);
  }

  has(req: unknown, tokens: SignInTokens | undefined): boolean {
    const now = Date.now();
    return keysOf(req, tokens).some((key) => (this.until.get(key) ?? 0) > now);
  }
}

/** The session ID is empty for a session middleware that has none. */
function keysOf(req: unknown, tokens: SignInTokens | undefined): string[] {
  const id = (req as StoredSessionRequest).sessionID ?? '';
  return [tokens?.refresh_token, tokens?.access_token].filter((token) => !!token).map((token) => `${id} ${token}`);
}

interface SignInTokens {
  access_token: string;
  refresh_token?: string;
}

/** The parts of express-session's request that this file uses. Another session middleware may lack them. */
interface StoredSessionRequest {
  session?: unknown;
  sessionID?: string;
  sessionStore?: {
    get?: (id: string, callback: (error: unknown, session?: unknown) => void) => void;
    generate?: (req: unknown) => void;
  };
}

/**
 * Whether the store still has the session of this request, with a sign-in.
 * `true` when the middleware keeps no store that can be asked. `false` when
 * the store fails: then it is not known, and nothing is written to it.
 */
export function signInStillStored(req: unknown): Promise<boolean> {
  const { sessionStore, sessionID } = req as StoredSessionRequest;
  if (typeof sessionStore?.get !== 'function' || !sessionID) return Promise.resolve(true);
  return new Promise((resolve) => {
    try {
      sessionStore.get!(sessionID, (error, stored) => {
        const state = (stored as { __lumoAuth?: { tokens?: unknown } } | null | undefined)?.__lumoAuth;
        resolve(!error && state?.tokens !== undefined);
      });
    } catch {
      resolve(false);
    }
  });
}

/**
 * Give the request a new, empty session in place of one that ended, so that
 * nothing writes the ended one back. `false` when the session middleware has
 * no such function.
 */
export function replaceEndedSession(req: unknown): boolean {
  const { sessionStore } = req as StoredSessionRequest;
  if (typeof sessionStore?.generate !== 'function') return false;
  sessionStore.generate(req);
  return true;
}

/** Write the session to the store now, not at the end of the response. */
export function storeSession(req: unknown): Promise<void> {
  const session = (req as StoredSessionRequest).session as { save?: (callback: (error?: unknown) => void) => void } | undefined;
  if (typeof session?.save !== 'function') return Promise.resolve();
  return new Promise((resolve, reject) => {
    session.save!((error) => (error ? reject(error) : resolve()));
  });
}
