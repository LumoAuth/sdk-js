// ─── Debug forms ──────────────────────────────────────────────────────
//
// What `console.log(client)`, `util.inspect(client)` and
// `JSON.stringify(client)` show of an object that holds a credential: a short
// summary of public values, and never a secret, a key or a token. Each class
// that holds a credential has a `toJSON()` that lists its public values one
// by one, and its inspect form is built from the same list.

/** The method that `util.inspect` and `console.log` of Node.js call for an object. */
export const INSPECT: unique symbol = Symbol.for('nodejs.util.inspect.custom') as never;

/** The inspect form of an object: its class name and its public summary. */
export function debugText(name: string, summary: Record<string, unknown>): string {
    return `${name} ${JSON.stringify(summary)}`;
}

/**
 * An identifier for a debug form. An agent API key (`agk_`) or an
 * organization API key (`lmk_`) can stand in the place of a client ID: it is
 * never shown.
 */
export function publicId(value: unknown): string | undefined {
    if (typeof value !== 'string' || value === '') return undefined;
    return /^(agk|lmk)_/.test(value) ? '[redacted]' : value;
}
