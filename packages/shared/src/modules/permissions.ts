import { HttpClient, type ResolvedCredential } from '../utils/http';
import { PermissionCache, permissionCacheOptions, type CacheOptions } from '../utils/cache';
import { sha256HexOfText } from '../utils/tool-calls';
import { LumoAuthValidationError } from '../errors';
import type { CheckSubject } from '../schemas';
import { ROUTES } from '../routes';
import {
    CheckPermissionRequestSchema,
    CheckPermissionResponseSchema,
    CheckBulkRequestSchema,
    CheckBulkResponseSchema,
    CheckMultipleRequestSchema,
    CheckMultipleResponseSchema,
    ListPermissionsResponseSchema,
    type CheckPermissionResponse,
    type CheckBulkResponse,
    type CheckMultipleResponse,
    type ListPermissionsResponse,
    type PermissionObject,
} from '../schemas';

// ─── Options ──────────────────────────────────────────────────────────

export interface PermissionsModuleOptions {
    /**
     * Keep the boolean answers of `check()` in the memory of this process
     * for a stated lifetime: `{ ttl: 30_000 }`, in milliseconds, at most
     * 60000. Default: no cache, and every check is a request to LumoAuth.
     *
     * With a cache, a permission that was revoked can keep passing for up
     * to the lifetime, in each process. `true`, an object without `ttl` and
     * a lifetime above 60000 throw `LumoAuthConfigError`.
     */
    cache?: false | CacheOptions;
}

/**
 * Who a permission check is about. Leave it out to check the caller (the
 * signed-in user for a user token, the key's owner for an API key, the agent
 * for an agent credential).
 *
 * Checking someone else needs the `authz:check` scope (organization API keys
 * can hold it); otherwise LumoAuth answers
 * 403 with code `INSUFFICIENT_PERMISSIONS`. An id that is not in the
 * organization gets 404 `SUBJECT_NOT_FOUND`.
 */
export interface CheckSubjectOptions {
    /** LumoAuth user id (a UUID), for example the `sub` claim of the user's token. */
    userId?: string;
    /** Agent id (`agt_…`). */
    agentId?: string;
}

/** Turn {@link CheckSubjectOptions} into the request's `subject` field. */
function toSubject(options?: CheckSubjectOptions): CheckSubject | undefined {
    if (!options) return undefined;
    const { userId, agentId } = options;
    // A subject that was given and is empty is an error: without it the check
    // would be about the caller, for example the owner of the API key.
    for (const [field, value] of Object.entries({ userId, agentId })) {
        if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
            throw new LumoAuthValidationError(`${field} is empty. Leave it out to check the caller.`, [{ field }]);
        }
    }
    if (userId && agentId) {
        throw new LumoAuthValidationError('Pass either userId or agentId, not both', []);
    }
    if (userId) return { type: 'user', id: userId };
    if (agentId) return { type: 'agent', id: agentId };
    return undefined;
}

// ─── Module ───────────────────────────────────────────────────────────

/**
 * Permission checks — RBAC-style permission validation.
 *
 * Supports single checks, bulk checks, logical combinations (any / all),
 * and listing all permissions for the authenticated user.
 *
 * @example
 * ```ts
 * const canEdit = await client.permissions.check('document.edit');
 *
 * const bulk = await client.permissions.checkBulk([
 *   'document.edit', 'document.delete', 'document.share'
 * ]);
 * // bulk.results → { 'document.edit': true, ... }
 * ```
 */
export class PermissionsModule {
    private cache: PermissionCache | null;
    /** Raised by `clearCache()`: an answer to a request from before the call is not kept. */
    private generation = 0;

    constructor(
        private http: HttpClient,
        options: PermissionsModuleOptions = {}
    ) {
        // No cache unless the option states a lifetime. A value that states
        // none, or one above 60 seconds, throws here, when the client is created.
        const cacheOptions = permissionCacheOptions((options ?? {}).cache);
        this.cache = cacheOptions ? new PermissionCache(cacheOptions) : null;
    }

    // ── Single check ──────────────────────────────────────────────────

    /**
     * Check if the authenticated user has a specific permission.
     *
     * @param permission  Permission slug, e.g. `"document.edit"`
     * @param context     Optional context for ABAC evaluation. The server reads
     *                    `resource_id` (the resource whose stored attributes the
     *                    policies see) and the slugs of the environment attributes
     *                    that your organization defined. Any other key is ignored.
     * @param options     Optional subject: check this user or agent instead of
     *                    the caller (needs `authz:check`, see {@link CheckSubjectOptions})
     * @returns `true` if the subject has the permission
     *
     * @example
     * ```ts
     * if (await client.permissions.check('document.edit')) {
     *   showEditButton();
     * }
     *
     * // With context
     * const allowed = await client.permissions.check('document.edit', {
     *   resource_id: 'doc-456',
     * });
     *
     * // For another user (the caller needs `authz:check`)
     * const userMay = await lumo.permissions.check('document.edit', undefined, {
     *   userId: '0192f0c4-6c1b-7d4e-9a51-2f1e8f6c3b20',
     * });
     * ```
     */
    async check(
        permission: string,
        context?: Record<string, unknown>,
        options?: CheckSubjectOptions
    ): Promise<boolean> {
        const body = CheckPermissionRequestSchema.parse({ permission, context, subject: toSubject(options) });
        if (!this.cache) {
            // The default: nothing is kept, and every check asks LumoAuth.
            const raw = await this.http.post<unknown>(ROUTES['permissions.check'].path, body);
            return this.validate(CheckPermissionResponseSchema, raw).allowed;
        }

        // The credential is read once: its digest is part of the key, and
        // the request carries this very credential. A client whose
        // credential is a function (a user's token per request) therefore
        // never gives one user the answer of another.
        const generation = this.generation;
        const credential = await this.http.resolveCredential();
        const cacheKey = this.cacheKey(credential, body.permission, body.context, body.subject);
        if (cacheKey !== null) {
            const cached = this.cache.get(cacheKey);
            if (cached !== undefined) return cached;
        }

        const raw = await this.http.post<unknown>(ROUTES['permissions.check'].path, body, undefined, undefined, { credential });
        const result = this.validate(CheckPermissionResponseSchema, raw);

        // Written only from a complete answer that was read. An error left
        // this function above, so it is never kept.
        if (cacheKey !== null && generation === this.generation) {
            this.cache.set(cacheKey, result.allowed);
        }

        return result.allowed;
    }

    /**
     * Check a single permission and return the full response object.
     */
    async checkDetailed(
        permission: string,
        context?: Record<string, unknown>,
        options?: CheckSubjectOptions
    ): Promise<CheckPermissionResponse> {
        const body = CheckPermissionRequestSchema.parse({ permission, context, subject: toSubject(options) });
        const raw = await this.http.post<unknown>(ROUTES['permissions.check'].path, body);
        return this.validate(CheckPermissionResponseSchema, raw);
    }

    // ── Bulk check ────────────────────────────────────────────────────

    /**
     * Check multiple permissions in a single request.
     * Returns a map of `permission → boolean`.
     *
     * @param permissions  Array of permission slugs
     * @param context      Optional shared context for all checks
     *
     * @example
     * ```ts
     * const { results } = await client.permissions.checkBulk([
     *   'document.edit',
     *   'document.delete',
     *   'document.share',
     * ]);
     *
     * if (results['document.edit']) showEditButton();
     * if (results['document.delete']) showDeleteButton();
     * ```
     */
    async checkBulk(
        permissions: string[],
        context?: Record<string, unknown>,
        options?: CheckSubjectOptions
    ): Promise<CheckBulkResponse> {
        const body = CheckBulkRequestSchema.parse({ permissions, context, subject: toSubject(options) });
        if (!this.cache) {
            const raw = await this.http.post<unknown>(ROUTES['permissions.checkBulk'].path, body);
            return this.validate(CheckBulkResponseSchema, raw);
        }

        // A bulk check always asks LumoAuth. With a cache, each answer is
        // kept for a later `check()` of the same question.
        const generation = this.generation;
        const credential = await this.http.resolveCredential();
        const raw = await this.http.post<unknown>(ROUTES['permissions.checkBulk'].path, body, undefined, undefined, { credential });
        const result = this.validate(CheckBulkResponseSchema, raw);

        if (generation === this.generation) {
            for (const asked of body.permissions) {
                // Only a permission that was asked, with a boolean answer of its own.
                if (!Object.prototype.hasOwnProperty.call(result.results, asked)) continue;
                const allowed = result.results[asked];
                const cacheKey = typeof allowed === 'boolean' ? this.cacheKey(credential, asked, body.context, body.subject) : null;
                if (cacheKey !== null) this.cache.set(cacheKey, allowed);
            }
        }

        return result;
    }

    // ── Any / All ─────────────────────────────────────────────────────

    /**
     * Check if the user has **at least one** of the specified permissions (OR logic).
     *
     * @example
     * ```ts
     * const canAccess = await client.permissions.checkAny([
     *   'document.owner',
     *   'document.editor',
     *   'admin.all',
     * ]);
     * ```
     */
    async checkAny(
        permissions: string[],
        context?: Record<string, unknown>,
        options?: CheckSubjectOptions
    ): Promise<boolean> {
        const body = CheckMultipleRequestSchema.parse({ permissions, context, subject: toSubject(options) });
        const raw = await this.http.post<unknown>(ROUTES['permissions.checkAny'].path, body);
        const result = this.validate(CheckMultipleResponseSchema, raw);
        return result.allowed;
    }

    /**
     * Check if the user has **all** of the specified permissions (AND logic).
     *
     * @example
     * ```ts
     * const canPublish = await client.permissions.checkAll([
     *   'document.edit',
     *   'document.publish',
     * ]);
     * ```
     */
    async checkAll(
        permissions: string[],
        context?: Record<string, unknown>,
        options?: CheckSubjectOptions
    ): Promise<boolean> {
        const body = CheckMultipleRequestSchema.parse({ permissions, context, subject: toSubject(options) });
        const raw = await this.http.post<unknown>(ROUTES['permissions.checkAll'].path, body);
        const result = this.validate(CheckMultipleResponseSchema, raw);
        return result.allowed;
    }

    /**
     * Full-response variants for any/all checks.
     */
    async checkAnyDetailed(
        permissions: string[],
        context?: Record<string, unknown>,
        options?: CheckSubjectOptions
    ): Promise<CheckMultipleResponse> {
        const body = CheckMultipleRequestSchema.parse({ permissions, context, subject: toSubject(options) });
        const raw = await this.http.post<unknown>(ROUTES['permissions.checkAny'].path, body);
        return this.validate(CheckMultipleResponseSchema, raw);
    }

    async checkAllDetailed(
        permissions: string[],
        context?: Record<string, unknown>,
        options?: CheckSubjectOptions
    ): Promise<CheckMultipleResponse> {
        const body = CheckMultipleRequestSchema.parse({ permissions, context, subject: toSubject(options) });
        const raw = await this.http.post<unknown>(ROUTES['permissions.checkAll'].path, body);
        return this.validate(CheckMultipleResponseSchema, raw);
    }

    // ── List permissions ──────────────────────────────────────────────

    /**
     * List all permissions granted to the authenticated user.
     * Returns permission objects including slug, description, and source.
     *
     * Needs a user access token that carries `authz:read` (or the blanket
     * `admin` scope). Organization API keys cannot hold that scope, so with an
     * API key this throws {@link LumoAuthPermissionDeniedError} whose
     * `requiredScopes` is `['authz:read']`.
     *
     * @example
     * ```ts
     * const { permissions } = await client.permissions.list();
     * const slugs = new Set(permissions.map(p => p.slug));
     *
     * if (slugs.has('settings.manage')) {
     *   showSettingsNav();
     * }
     * ```
     */
    async list(): Promise<ListPermissionsResponse> {
        const raw = await this.http.get<unknown>(ROUTES['permissions.list'].path);
        return this.validate(ListPermissionsResponseSchema, raw);
    }

    /**
     * Get a flat `Set<string>` of all permission slugs for the current user.
     * Convenience wrapper around `list()`; needs the same `authz:read` scope.
     */
    async listSlugs(): Promise<Set<string>> {
        const { permissions } = await this.list();
        return new Set(permissions.map((p: PermissionObject) => p.slug));
    }

    // ── Cache management ──────────────────────────────────────────────

    /**
     * Remove every kept answer at once. Call it after roles, groups or
     * grants change. An answer to a request that was sent before this call
     * is not kept either. Without the `cache` option this does nothing.
     */
    clearCache(): void {
        this.generation += 1;
        this.cache?.clear();
    }

    // ── Helpers ───────────────────────────────────────────────────────

    /**
     * The key of one question. It covers every input: the address of
     * LumoAuth and the organization, the SHA-256 of the credential that the
     * request carries, the subject, the permission and the whole context.
     * The parts go into a JSON array, so no two different questions give
     * the same key, and the key is stored as its SHA-256.
     *
     * @returns `null` for a context that has no JSON form: that question is not cached.
     */
    private cacheKey(
        credential: ResolvedCredential,
        permission: string,
        context: Record<string, unknown> | undefined,
        subject: CheckSubject | undefined,
    ): string | null {
        try {
            return sha256HexOfText(
                JSON.stringify([
                    'permissions.check',
                    credential.scope,
                    credential.digest,
                    subject ? [subject.type, subject.id] : null,
                    permission,
                    context ?? null,
                ]),
            );
        } catch {
            return null;
        }
    }

    private validate<T>(schema: { parse: (data: unknown) => T }, data: unknown): T {
        try {
            return schema.parse(data);
        } catch (err) {
            const issues =
                err && typeof err === 'object' && 'issues' in err
                    ? (err as { issues: unknown[] }).issues
                    : [];
            throw new LumoAuthValidationError(
                'Unexpected response from LumoAuth API',
                issues
            );
        }
    }
}
