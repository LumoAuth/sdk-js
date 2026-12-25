// ─── Permission cache ─────────────────────────────────────────────────
//
// The rules are in sdk-contract/vectors/permission-cache.json. By default
// no answer is kept. A cache is an option that states its own lifetime, of
// at most 60 seconds, and it lives in the memory of one process.

import { LumoAuthConfigError } from '../errors';

/** The longest lifetime of a cached permission answer, in milliseconds. */
export const PERMISSION_CACHE_MAX_TTL_MS = 60_000;

/** The most entries that a permission cache holds. */
export const PERMISSION_CACHE_MAX_ENTRIES = 1000;

export interface CacheOptions {
    /**
     * How long an answer is kept, in milliseconds: more than 0 and at most
     * 60000. Required: there is no default lifetime. A permission that was
     * revoked can keep passing for this long in each process.
     */
    ttl: number;
    /** The most entries that are kept: 1 to 1000. Default: 1000. The oldest entry is dropped first. */
    maxSize?: number;
}

const HOW_TO_WRITE_IT =
    'Write `cache: { ttl: 30_000 }` with the lifetime in milliseconds, at most 60000 (60 seconds), ' +
    'or leave the option out to ask LumoAuth on every check.';

/**
 * Check the `cache` option of a client.
 *
 * @returns the options of the cache, or `null` when no answer is kept
 *   (`undefined`, `null` and `false`).
 * @throws LumoAuthConfigError for every other value without a lifetime of
 *   more than 0 and at most 60000 milliseconds. A value is never cut to
 *   the maximum.
 */
export function permissionCacheOptions(option: unknown): Required<CacheOptions> | null {
    if (option === undefined || option === null || option === false) return null;
    if (option === true) {
        throw new LumoAuthConfigError(`\`cache: true\` states no lifetime, so no cache is created. ${HOW_TO_WRITE_IT}`);
    }
    if (typeof option !== 'object' || Array.isArray(option)) {
        throw new LumoAuthConfigError(`The \`cache\` option must be an object with a lifetime. ${HOW_TO_WRITE_IT}`);
    }
    const { ttl, maxSize } = option as { ttl?: unknown; maxSize?: unknown };
    if (ttl === undefined || ttl === null) {
        throw new LumoAuthConfigError(`The \`cache\` option states no lifetime. ${HOW_TO_WRITE_IT}`);
    }
    if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0 || ttl > PERMISSION_CACHE_MAX_TTL_MS) {
        throw new LumoAuthConfigError(
            `The lifetime of the permission cache (\`cache.ttl\`) must be more than 0 and at most ${PERMISSION_CACHE_MAX_TTL_MS} milliseconds. ${HOW_TO_WRITE_IT}`,
        );
    }
    if (maxSize !== undefined && maxSize !== null) {
        if (typeof maxSize !== 'number' || !Number.isInteger(maxSize) || maxSize < 1 || maxSize > PERMISSION_CACHE_MAX_ENTRIES) {
            throw new LumoAuthConfigError(
                `\`cache.maxSize\` must be a whole number from 1 to ${PERMISSION_CACHE_MAX_ENTRIES}. Leave it out for ${PERMISSION_CACHE_MAX_ENTRIES} entries.`,
            );
        }
    }
    return { ttl, maxSize: typeof maxSize === 'number' ? maxSize : PERMISSION_CACHE_MAX_ENTRIES };
}

interface CacheEntry<T> {
    value: T;
    expiresAt: number;
}

/**
 * An in-memory cache with a lifetime for each entry, counted from the time
 * that the entry was written. A read does not extend an entry. The cache
 * holds a bounded number of entries and drops the oldest first.
 *
 * `PermissionsModule` uses it for the boolean answers of
 * `permissions.check` when the client was created with a `cache` option.
 * It works in Node.js, browsers and edge runtimes.
 *
 * @example
 * ```ts
 * const cache = new PermissionCache({ ttl: 30_000 }); // 30 seconds
 * cache.set('key', true);
 * cache.get('key'); // true
 * ```
 *
 * @throws LumoAuthConfigError without a lifetime, and for a lifetime above
 *   60000 milliseconds.
 */
export class PermissionCache<T = boolean> {
    private store = new Map<string, CacheEntry<T>>();
    private ttl: number;
    private maxSize: number;

    constructor(options: CacheOptions) {
        const checked = permissionCacheOptions(options);
        if (checked === null) {
            throw new LumoAuthConfigError(`A permission cache needs a lifetime. ${HOW_TO_WRITE_IT}`);
        }
        this.ttl = checked.ttl;
        this.maxSize = checked.maxSize;
    }

    /** Get a cached value, or `undefined` if missing / expired. */
    get(key: string): T | undefined {
        const entry = this.store.get(key);
        if (!entry) return undefined;

        if (Date.now() >= entry.expiresAt) {
            this.store.delete(key);
            return undefined;
        }

        return entry.value;
    }

    /** Store a value. Its lifetime starts now. */
    set(key: string, value: T): void {
        // A key that is written again moves to the end: the order of the
        // map is the order of the writes, so the first key is the oldest.
        this.store.delete(key);
        while (this.store.size >= this.maxSize) {
            const oldestKey = this.store.keys().next().value;
            if (oldestKey === undefined) break;
            this.store.delete(oldestKey);
        }

        this.store.set(key, {
            value,
            expiresAt: Date.now() + this.ttl,
        });
    }

    /** Check whether a non-expired entry exists. */
    has(key: string): boolean {
        return this.get(key) !== undefined;
    }

    /** Remove a single entry. */
    delete(key: string): void {
        this.store.delete(key);
    }

    /** Remove every entry at once. Call it when roles or grants change. */
    clear(): void {
        this.store.clear();
    }

    /** Number of entries currently stored (including expired). */
    get size(): number {
        return this.store.size;
    }
}
