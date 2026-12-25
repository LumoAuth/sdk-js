// The state of one authorization check in a hook (`usePermission`,
// `useZanzibar`, `useAbac`). An answer belongs to the question that it was
// asked for: when the question changes, the old answer is not shown for the
// new one, not even for one render.

/** The answer to one check, with the question (`key`) and the client that asked. */
export interface DecisionAnswer {
    key: string;
    client: unknown;
    allowed: boolean;
}

/**
 * The answer to store for a finished check. `allowed` is `true` only for the
 * boolean `true`; a failed check is stored with `false`.
 *
 * @internal
 */
export function decisionAnswer(key: string, client: unknown, result: unknown): DecisionAnswer {
    return { key, client, allowed: result === true };
}

/**
 * What a hook returns for the current question. `key` is `null` when there
 * is nothing to ask (not loaded, or nobody is signed in): not allowed, not
 * pending. An answer for another question or from another client does not
 * count: the check is pending and nothing is allowed.
 *
 * @internal
 */
export function currentDecision(
    answer: DecisionAnswer | null,
    key: string | null,
    client: unknown,
): { allowed: boolean; pending: boolean } {
    if (key === null) return { allowed: false, pending: false };
    if (!answer || answer.key !== key || answer.client !== client) return { allowed: false, pending: true };
    return { allowed: answer.allowed === true, pending: false };
}
