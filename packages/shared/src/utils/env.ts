// ─── Environment names ────────────────────────────────────────────────
//
// The one place that reads an environment value for the SDK packages.
// sdk-contract/env.json lists the names: each value has one standard name
// that starts with `LUMOAUTH_`, and some have names that an earlier release
// read. The standard name is read first. A legacy name is read only when
// the standard name is unset or empty, so an existing deployment keeps
// working. READMEs and error messages show the standard names only.

/**
 * The first of `values` that is a non-empty string, or `undefined`. For
 * values that must be read with a literal `process.env.NAME` access (Next.js
 * replaces `NEXT_PUBLIC_*` names at build time only in that form): pass the
 * standard name's value first, then the legacy ones.
 */
export function firstSet(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value === 'string' && value !== '') return value;
    }
    return undefined;
}

/**
 * The value of the environment name `standard`, or of the first of `legacy`
 * that is set when `standard` is unset or empty. `undefined` when none is
 * set, and where there is no `process.env` (a browser). Two different
 * values give one warning ({@link pickEnv}).
 */
export function readEnv(standard: string, ...legacy: string[]): string | undefined {
    const env = typeof process !== 'undefined' && process.env ? process.env : undefined;
    if (!env) return undefined;
    return pickEnv(standard, env[standard], ...legacy.map((name): [string, unknown] => [name, env[name]]));
}

/** The pairs of names that this process has warned about. */
const conflictsLogged = new Set<string>();

/**
 * {@link readEnv} for values that were read with a literal
 * `process.env.NAME` access. When the standard name and an earlier name are
 * both set with different values, the standard name is used, and
 * `console.warn` gets one line for the pair in each process. The line gives
 * the two names and never a value.
 */
export function pickEnv(standard: string, value: unknown, ...legacy: Array<[name: string, value: unknown]>): string | undefined {
    const chosen = firstSet(value);
    for (const [name, earlier] of legacy) {
        const old = firstSet(earlier);
        if (old === undefined) continue;
        if (chosen === undefined) return old;
        const pair = `${standard} ${name}`;
        if (old !== chosen && !conflictsLogged.has(pair)) {
            conflictsLogged.add(pair);
            console.warn(`[lumoauth] ${standard} and ${name} are both set, with different values. ${standard} is used: remove ${name}.`);
        }
    }
    return chosen;
}

/**
 * `true` when the environment value is `1` or `true` (in any case). Every
 * other value, and no value, is `false`: `yes` and `on` do not switch
 * anything on.
 */
export function envFlag(standard: string, ...legacy: string[]): boolean {
    const value = readEnv(standard, ...legacy);
    return value === '1' || value?.toLowerCase() === 'true';
}
