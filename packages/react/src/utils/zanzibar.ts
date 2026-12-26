import type { LumoAuthUser } from '../types';

/**
 * The Zanzibar subject for a check in `<Protect zanzibar>` or
 * `useZanzibar()`: the explicit `subject` when given, else `user:<sub>` of
 * the signed-in user. `null` when there is no subject to ask about (nobody is
 * signed in, or `subject` is empty).
 *
 * @internal
 */
export function resolveZanzibarSubject(
    explicit: string | undefined,
    user: Pick<LumoAuthUser, 'id' | 'sub'> | null | undefined,
): string | null {
    // An empty subject is a mistake of the caller, not "the signed-in user".
    if (explicit !== undefined) return typeof explicit === 'string' && explicit.trim() !== '' ? explicit : null;
    const sub = user?.sub || user?.id;
    return sub ? `user:${sub}` : null;
}
