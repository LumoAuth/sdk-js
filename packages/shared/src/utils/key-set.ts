// ─── Signing keys of an issuer ────────────────────────────────────────

/** A cached key set is used without a request for this long. */
export const KEY_SET_MAX_AGE_MS = 10 * 60_000;
/** When a refresh fails, the old keys stay usable until this long after the last successful read. */
export const KEY_SET_MAX_STALE_MS = 60 * 60_000;
/** The shortest time between two requests after a failed read, and between two requests for an unknown `kid`. */
export const KEY_SET_RETRY_MS = 30_000;

interface Entry<K> {
    keys: K[] | undefined;
    /** When `keys` were read. */
    readAt: number;
    /** The last read when it failed. */
    failure: { at: number; error: unknown } | undefined;
    /** When a `kid` that `keys` do not hold last caused a request. */
    missAt: number;
    pending: Promise<void> | undefined;
}

/**
 * The key sets of one or more issuers, by name.
 *
 * - Keys are used for at most 10 minutes, then read again: a key that the
 *   issuer removed stops working.
 * - When that read fails, the old keys are used until 1 hour after the last
 *   successful read. Then `find()` throws the error of the read, so nothing
 *   is verified with them.
 * - A failed read is remembered for 30 seconds, concurrent callers share one
 *   read, and an unknown `kid` causes a read at most every 30 seconds.
 */
export class KeySetCache<K extends { kid?: unknown }> {
    private readonly entries = new Map<string, Entry<K>>();

    /**
     * The key with this `kid`, or `undefined` when the issuer has none.
     *
     * @param read Reads the key set. It is called for a refresh only.
     * @throws what `read` threw, when there are no keys that may still be used.
     */
    async find(name: string, kid: string, read: () => Promise<K[]>): Promise<K | undefined> {
        let entry = this.entries.get(name);
        if (!entry) {
            entry = { keys: undefined, readAt: 0, failure: undefined, missAt: 0, pending: undefined };
            this.entries.set(name, entry);
        }
        const current = entry;
        const hit = (): K | undefined => current.keys?.find((key) => key.kid === kid);

        let asked = false;
        if (!usable(current, KEY_SET_MAX_AGE_MS)) {
            asked = true;
            await this.refresh(current, read);
            // Without new keys, the old ones for a limited time.
            if (current.failure && !usable(current, KEY_SET_MAX_STALE_MS)) throw current.failure.error;
        }
        const known = hit();
        if (known) return known;

        // An unknown `kid`: the issuer may have a new key, unless the keys were read just now.
        if (asked && !current.failure) return undefined;
        if (since(current.missAt) >= KEY_SET_RETRY_MS) {
            current.missAt = Date.now();
            await this.refresh(current, read);
        } else if (current.pending) {
            await current.pending;
        }
        // The keys could not be read: whether the issuer has this key is not known.
        const found = hit();
        if (!found && current.failure) throw current.failure.error;
        return found;
    }

    /** Forget the keys of one issuer, or of all when omitted. */
    clear(name?: string): void {
        if (name !== undefined) this.entries.delete(name);
        else this.entries.clear();
    }

    /** Read the keys, unless a read is under way or the last one failed a moment ago. Never throws: see `failure`. */
    private refresh(entry: Entry<K>, read: () => Promise<K[]>): Promise<void> {
        if (entry.pending) return entry.pending;
        if (entry.failure && since(entry.failure.at) < KEY_SET_RETRY_MS) return Promise.resolve();
        const pending = (async () => {
            try {
                entry.keys = await read();
                entry.readAt = Date.now();
                entry.failure = undefined;
            } catch (error) {
                entry.failure = { at: Date.now(), error };
            } finally {
                entry.pending = undefined;
            }
        })();
        entry.pending = pending;
        return pending;
    }
}

/** Milliseconds since `time`. A clock that was set back counts as a long time. */
function since(time: number): number {
    const age = Date.now() - time;
    return age < 0 ? Number.POSITIVE_INFINITY : age;
}

function usable(entry: { keys: unknown; readAt: number }, limit: number): boolean {
    return entry.keys !== undefined && since(entry.readAt) < limit;
}

/** The smallest and the largest RSA key, in bits, that the SDK verifies a signature with. */
export const RSA_MIN_BITS = 2048;
export const RSA_MAX_BITS = 8192;

/**
 * Whether a public JWK may be used: every key that is not RSA, and an RSA key
 * of 2048 to 8192 bits. Asked before any signature is checked, because the
 * cost of an RSA check grows with the size of the key.
 */
export function keySizeAccepted(jwk: { kty?: unknown; n?: unknown }): boolean {
    if (jwk.kty !== 'RSA') return true;
    if (typeof jwk.n !== 'string') return false;
    // 8192 bits are 1366 base64url characters; a few leading zeros are allowed.
    const n = jwk.n.replace(/=+$/, '');
    if (n.length > 1400 || !/^[A-Za-z0-9_-]+$/.test(n)) return false;
    let bytes: string;
    try {
        bytes = atob(n.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (n.length % 4)) % 4));
    } catch {
        return false;
    }
    let first = 0;
    while (first < bytes.length && bytes.charCodeAt(first) === 0) first += 1;
    if (first === bytes.length) return false;
    const bits = (bytes.length - first - 1) * 8 + (32 - Math.clz32(bytes.charCodeAt(first)));
    return bits >= RSA_MIN_BITS && bits <= RSA_MAX_BITS;
}
