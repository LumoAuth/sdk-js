// Canonical JSON text and the digests made from it (SPEC §7.4, §6.4, §11.7).
//
// `canonicalJson` sorts object keys at every level (by UTF-16 code units,
// like `Array.prototype.sort`), writes no whitespace and writes numbers and
// strings the way `JSON.stringify` does. This is the RFC 8785 form for the
// values that JSON has. `callSha256` is the digest of one exact call, as
// LumoAuth computes it (`vectors/call-digest.json`).

import { argumentsSha256 as sharedArgumentsSha256, callCanonicalJson, callDigest } from '@lumoauth/shared';

const MAX_DEPTH = 200;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** A value that has no JSON form (a cycle, a number that is not finite, a class instance). */
export class Unserializable extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'Unserializable';
    }
}

function isPlainObject(value: object): boolean {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function typeName(value: unknown): string {
    if (typeof value !== 'object' || value === null) return typeof value;
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === 'string' && name ? name : 'object';
}

function encode(value: unknown, sortKeys: boolean, strict: boolean, depth: number, ancestors: Set<object>): string {
    if (depth > MAX_DEPTH) throw new Unserializable('arguments are nested too deeply');
    if (value === null) return 'null';
    if (value === true) return 'true';
    if (value === false) return 'false';
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            if (strict) throw new Unserializable('a number that is not finite has no JSON form');
            return 'null';
        }
        return Object.is(value, -0) ? '0' : String(value);
    }
    if (typeof value === 'string') {
        if (strict && LONE_SURROGATE.test(value)) throw new Unserializable('a string with a lone surrogate has no canonical form');
        return JSON.stringify(value);
    }
    if (typeof value === 'object') {
        if (ancestors.has(value)) throw new Unserializable('arguments contain a cycle');
        ancestors.add(value);
        try {
            if (Array.isArray(value)) {
                const items: string[] = [];
                for (let index = 0; index < value.length; index += 1) {
                    const item: unknown = value[index];
                    if (item === undefined && !strict) items.push('null');
                    else items.push(encode(item, sortKeys, strict, depth + 1, ancestors));
                }
                return `[${items.join(',')}]`;
            }
            if (!isPlainObject(value)) {
                if (strict) throw new Unserializable(`a value of type ${typeName(value)} has no JSON form`);
                return JSON.stringify(String(value));
            }
            const record = value as Record<string, unknown>;
            const keys = Object.keys(record);
            if (sortKeys) keys.sort();
            const members: string[] = [];
            for (const key of keys) {
                const member = record[key];
                // A member without a value is absent in JSON (as `JSON.stringify` writes it).
                if (member === undefined) continue;
                if (strict && LONE_SURROGATE.test(key)) throw new Unserializable('an object key with a lone surrogate');
                members.push(`${JSON.stringify(key)}:${encode(member, sortKeys, strict, depth + 1, ancestors)}`);
            }
            return `{${members.join(',')}}`;
        } finally {
            ancestors.delete(value);
        }
    }
    if (strict) throw new Unserializable(`a value of type ${typeName(value)} has no JSON form`);
    return JSON.stringify(String(value));
}

/**
 * Keys sorted at every level, no whitespace, `JSON.stringify` number and string forms.
 *
 * With `strict`, a value without a JSON form throws `Unserializable`.
 */
export function canonicalJson(value: unknown, options: { strict?: boolean } = {}): string {
    return encode(value, true, options.strict === true, 0, new Set());
}

/** `JSON.stringify(value)`: key order as given, no whitespace. */
export function compactJson(value: unknown): string {
    return encode(value, false, false, 0, new Set());
}

// The two digests come from the SDK's one routine (`@lumoauth/shared`,
// `callDigest` and `argumentsSha256`), so that the Guard and the approval
// calls of the agent client can never disagree about a call.

/** The reason of a refusal by the shared routine, as `Unserializable`. */
function unserializable(error: unknown): Unserializable {
    return new Unserializable(error instanceof Error ? error.message : String(error));
}

/**
 * Hex SHA-256 of the canonical JSON of a tool call's arguments (a receipt's digest).
 *
 * Absent arguments count as `{}`. Arguments without a JSON form give the
 * digest of the text `"[unserializable]"` (sdk-contract `tool-call-receipts.json`).
 */
export function argumentsSha256(args: unknown): string {
    return sharedArgumentsSha256(args);
}

/** The RFC 8785 text of `{"arguments": A, "name": N}` for one call. */
export function callCanonical(name: unknown, args: unknown): string {
    try {
        return callCanonicalJson(name as string, args as Record<string, unknown>);
    } catch (error) {
        throw unserializable(error);
    }
}

/**
 * The digest of one exact call: lower-case hex SHA-256 of `callCanonical`.
 *
 * This is the value that binds an approval to a call (SPEC §11.7) and that
 * LumoAuth's redemption takes. Arguments without a JSON form throw
 * `Unserializable`: such a call cannot be bound, so it cannot be approved.
 */
export function callSha256(name: unknown, args: unknown): string {
    try {
        return callDigest(name as string, args as Record<string, unknown>);
    } catch (error) {
        throw unserializable(error);
    }
}
