// ─── Tool-call receipts ───────────────────────────────────────────────
//
// What an agent tells LumoAuth about a tool call that it made: the tool, how
// the call was decided and how it ended. A receipt never holds arguments or
// results, only a SHA-256 digest of the arguments.
// sdk-contract/vectors/tool-call-receipts.json holds the rules.

import { LumoAuthValidationError } from '../errors';
import { isValidTraceparent } from './trace';

/** How a tool call was decided. */
export type ToolCallDecision = 'allowed' | 'approved' | 'denied' | 'refused' | 'expired' | 'blocked';

/** How a tool call ended. */
export type ToolCallOutcome = 'succeeded' | 'failed' | 'not_run';

/**
 * One tool-call receipt. It has no member for the arguments or the result of
 * the call: put the digest of the arguments in `argumentsSha256`
 * (`argumentsSha256(args)`), or build the receipt with `toolCallReceipt()`.
 */
export interface ToolCallReceipt {
    /** The tool's name, at most 200 characters. */
    tool: string;
    /** The MCP server or tool group that the tool belongs to. */
    serverId?: string;
    /** How the call was decided. */
    decision: ToolCallDecision;
    /**
     * How the call ended. For a decision of `denied`, `refused`, `expired`
     * or `blocked` it is `not_run`, and that is the default there.
     */
    outcome?: ToolCallOutcome;
    /** How long the call ran, in whole milliseconds (0 to 86 400 000). */
    durationMs?: number;
    /** `argumentsSha256(args)`: 64 lower-case hex characters. */
    argumentsSha256?: string;
    /** The `audit_id` of the Ask answer for the call: 16 lower-case hex characters. */
    auditId?: string;
    /** The action that the call belongs to: `act_` and 24 lower-case hex characters. */
    actionId?: string;
    /** The task that the call belongs to: 1 to 100 letters, digits, `_`, `.`, `:` and `-`. */
    taskId?: string;
    /** The trace of the call: a W3C `traceparent` value. */
    traceparent?: string;
    /** When the call happened: a `Date`, or RFC 3339 text in UTC. Default: the time of the report call. */
    occurredAt?: string | Date;
    /**
     * A short code for a failed call: 1 to 64 letters, digits, `_`, `.`, `:`
     * and `-`. Never an error message with data in it.
     */
    errorCode?: string;
}

/** The input of {@link toolCallReceipt}: a receipt, with the arguments in place of their digest. */
export type ToolCallReceiptInput = Omit<ToolCallReceipt, 'argumentsSha256'> & {
    /** The arguments of the call. Only their SHA-256 digest is kept. */
    arguments?: unknown;
    /** The digest, when you computed it yourself. It wins over `arguments`. */
    argumentsSha256?: string;
};

const DECISIONS: readonly string[] = ['allowed', 'approved', 'denied', 'refused', 'expired', 'blocked'];
const OUTCOMES: readonly string[] = ['succeeded', 'failed', 'not_run'];
/** Decisions that mean that the call did not run. */
const NOT_RUN: readonly string[] = ['denied', 'refused', 'expired', 'blocked'];

/** The most receipts that one request carries. */
export const TOOL_CALL_RECEIPTS_PER_REQUEST = 50;

// ── Canonical JSON ────────────────────────────────────────────────────

// The one canonical JSON routine of the SDK: the RFC 8785 (JCS) form of a
// value that JSON has. The receipt digest, the call digest and the Guard
// runtime of `@lumoauth/agent` all use it.

/** A value that has no canonical JSON form. The message says why. */
class Unserializable extends Error {}

/** The deepest nesting that the routine follows. */
const MAX_DEPTH = 200;

function typeName(value: unknown): string {
    if (typeof value !== 'object' || value === null) return typeof value;
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    return typeof name === 'string' && name ? name : 'object';
}

/** True for a string with a surrogate that has no partner: such a string has no UTF-8 form. */
function hasLoneSurrogate(text: string): boolean {
    for (let index = 0; index < text.length; index += 1) {
        const unit = text.charCodeAt(index);
        if (unit < 0xd800 || unit > 0xdfff) continue;
        const next = unit <= 0xdbff ? text.charCodeAt(index + 1) : NaN;
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
        index += 1;
    }
    return false;
}

function canonical(value: unknown, seen: Set<object>, depth = 0): string {
    if (depth > MAX_DEPTH) throw new Unserializable('the value is nested too deeply');
    if (value === null) return 'null';
    switch (typeof value) {
        case 'boolean':
            return value ? 'true' : 'false';
        case 'string':
            if (hasLoneSurrogate(value)) throw new Unserializable('a string with a lone surrogate has no canonical form');
            return JSON.stringify(value);
        case 'number':
            if (!Number.isFinite(value)) throw new Unserializable('a number that is not finite has no JSON form');
            // JSON.stringify writes a double as RFC 8785 asks: 1.0 is 1, -0 is 0, 1e21 is 1e+21.
            return JSON.stringify(value);
        case 'object':
            break;
        default:
            // undefined, a function, a symbol or a bigint has no JSON form.
            throw new Unserializable(`a value of type ${typeof value} has no JSON form`);
    }
    const object = value as object;
    if (seen.has(object)) throw new Unserializable('the value contains a cycle');
    const prototype = Object.getPrototypeOf(object);
    const isArray = Array.isArray(object);
    if (!isArray && prototype !== Object.prototype && prototype !== null) {
        // A host object (a Date, a Map, a class instance): no agreed JSON form.
        throw new Unserializable(`a value of type ${typeName(object)} has no JSON form`);
    }
    seen.add(object);
    let out: string;
    try {
        if (isArray) {
            const list = object as unknown[];
            const items: string[] = [];
            // By index, so that an empty slot is refused like `undefined`.
            for (let index = 0; index < list.length; index += 1) items.push(canonical(list[index], seen, depth + 1));
            out = `[${items.join(',')}]`;
        } else {
            const record = object as Record<string, unknown>;
            // The default sort compares UTF-16 code units, as the rule asks.
            // A member without a value is left out, as JSON.stringify leaves it out.
            const keys = Object.keys(record)
                .filter((key) => record[key] !== undefined)
                .sort();
            const members: string[] = [];
            for (const key of keys) {
                if (hasLoneSurrogate(key)) throw new Unserializable('an object key with a lone surrogate has no canonical form');
                members.push(`${JSON.stringify(key)}:${canonical(record[key], seen, depth + 1)}`);
            }
            out = `{${members.join(',')}}`;
        }
    } finally {
        seen.delete(object);
    }
    return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

// ── The digest of one exact call ──────────────────────────────────────

/**
 * The canonical text of one call: the RFC 8785 form of
 * `{"arguments": A, "name": N}`. Absent arguments count as `{}`.
 * {@link callDigest} is the SHA-256 of this text.
 *
 * @throws LumoAuthValidationError when `name` is not a string, when the
 *   arguments are not an object, and when a value has no JSON form.
 */
export function callCanonicalJson(name: string, args?: Record<string, unknown> | null): string {
    const refuse = (field: string, why: string): never => {
        throw new LumoAuthValidationError(`The call has no digest: ${why}.`, [{ field, message: why }]);
    };
    if (typeof name !== 'string') return refuse('name', 'the name of a call is a string');
    if (hasLoneSurrogate(name)) return refuse('name', 'a string with a lone surrogate has no canonical form');
    const value: unknown = args === undefined || args === null ? {} : args;
    if (!isPlainRecord(value)) return refuse('arguments', 'the arguments of a call are an object');
    try {
        return canonical({ arguments: value, name }, new Set());
    } catch (error) {
        if (error instanceof Unserializable) return refuse('arguments', error.message);
        if (error instanceof RangeError) return refuse('arguments', 'the value is nested too deeply');
        throw error;
    }
}

/**
 * The digest of one exact call (`call_sha256`): the lower-case hex SHA-256 of
 * the UTF-8 bytes of {@link callCanonicalJson}. LumoAuth computes the same
 * value, so an approval or a grant that holds this digest can be redeemed
 * for this call only.
 *
 * ```ts
 * const digest = callDigest('create_refund', { order_id: 'order_8841', amount: '50.00', currency: 'USD' });
 * ```
 *
 * The name is used as it is: no trimming and no change of case. The order of
 * the keys does not matter. Numbers are doubles, so write an amount of money
 * and an integer beyond 2^53 as a string.
 *
 * @param name The name of the tool or action, as the code that runs it receives it.
 * @param args The arguments of the call: an object. A call without arguments uses `{}`.
 * @throws LumoAuthValidationError when the call has no canonical form: a
 *   name that is not a string, arguments that are not an object, a number
 *   that is not finite, a cycle, or a host object such as a `Date`.
 */
export function callDigest(name: string, args?: Record<string, unknown> | null): string {
    return sha256Hex(new TextEncoder().encode(callCanonicalJson(name, args)));
}

// ── The digest of the arguments of a receipt ──────────────────────────

/**
 * The canonical JSON text of a tool call's arguments: object keys sorted,
 * no white space. Absent arguments count as `{}`. A value without a JSON
 * form (a number that is not finite, a cycle, a host object such as a
 * `Date`) gives the text `"[unserializable]"`.
 */
export function canonicalArgumentsJson(args: unknown): string {
    if (args === undefined || args === null) return '{}';
    try {
        return canonical(args, new Set());
    } catch (error) {
        if (error instanceof Unserializable || error instanceof RangeError) return '"[unserializable]"';
        throw error;
    }
}

// ── SHA-256 (synchronous, so that a receipt is built without `await`) ──

const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
    0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
    0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
    0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2,
]);

function sha256Hex(bytes: Uint8Array): string {
    const h = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const length = bytes.length;
    const padded = new Uint8Array((((length + 8) >> 6) + 1) << 6);
    padded.set(bytes);
    padded[length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(length / 0x20000000), false);
    view.setUint32(padded.length - 4, (length << 3) >>> 0, false);

    const w = new Uint32Array(64);
    const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
    for (let offset = 0; offset < padded.length; offset += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, hh] = h;
        for (let i = 0; i < 64; i++) {
            const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (hh + s1 + ch + K[i] + w[i]) >>> 0;
            const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (s0 + maj) >>> 0;
            hh = g;
            g = f;
            f = e;
            e = (d + t1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (t1 + t2) >>> 0;
        }
        h[0] = (h[0] + a) >>> 0;
        h[1] = (h[1] + b) >>> 0;
        h[2] = (h[2] + c) >>> 0;
        h[3] = (h[3] + d) >>> 0;
        h[4] = (h[4] + e) >>> 0;
        h[5] = (h[5] + f) >>> 0;
        h[6] = (h[6] + g) >>> 0;
        h[7] = (h[7] + hh) >>> 0;
    }
    let out = '';
    for (const word of h) out += word.toString(16).padStart(8, '0');
    return out;
}

/**
 * The digest of a tool call's arguments for a receipt: the lower-case hex
 * SHA-256 of their canonical JSON (`canonicalArgumentsJson`). The same
 * arguments give the same digest in every LumoAuth SDK, whatever the order
 * of the keys.
 */
export function argumentsSha256(args: unknown): string {
    return sha256Hex(new TextEncoder().encode(canonicalArgumentsJson(args)));
}

/** @internal The lower-case hex SHA-256 of the UTF-8 bytes of a text. Works in a browser too. */
export function sha256HexOfText(text: string): string {
    return sha256Hex(new TextEncoder().encode(text));
}

// ── Receipts ──────────────────────────────────────────────────────────

/**
 * Build a receipt from a tool call. The arguments are reduced to their
 * digest at once, and `occurredAt` is the present time when you give none.
 *
 * ```ts
 * const receipt = toolCallReceipt({ tool: 'github__create_issue', decision: 'allowed', outcome: 'succeeded', arguments: args });
 * await agent.reportToolCalls([receipt]);
 * ```
 */
export function toolCallReceipt(input: ToolCallReceiptInput): ToolCallReceipt {
    const { arguments: args, ...rest } = input ?? ({} as ToolCallReceiptInput);
    const receipt: ToolCallReceipt = { ...rest };
    // `arguments: undefined` reads as "not given"; pass `{}` for a call without arguments.
    if (receipt.argumentsSha256 === undefined && args !== undefined) {
        receipt.argumentsSha256 = argumentsSha256(args);
    }
    receipt.occurredAt ??= new Date();
    return receipt;
}

function invalid(index: number, field: string, message: string): LumoAuthValidationError {
    // The value is not part of the error: a receipt may name a tool or a
    // code that the caller does not want in a log line.
    return new LumoAuthValidationError(`Tool-call receipt ${index}: ${message}`, [{ field: `calls[${index}].${field}` }]);
}

function timeText(value: string | Date | undefined, index: number, now: () => Date): string {
    const date = value === undefined || value === null ? now() : value;
    if (date instanceof Date) {
        if (Number.isNaN(date.getTime())) throw invalid(index, 'occurredAt', 'occurredAt is not a valid date.');
        return date.toISOString().replace(/\.000Z$/, 'Z');
    }
    if (typeof date !== 'string' || date === '') throw invalid(index, 'occurredAt', 'occurredAt must be a Date or RFC 3339 text.');
    return date;
}

function optionalText(value: unknown, index: number, field: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || value === '') throw invalid(index, field, `${field} must be a non-empty string.`);
    return value;
}

const MEMBERS: readonly string[] = [
    'tool',
    'serverId',
    'decision',
    'outcome',
    'durationMs',
    'argumentsSha256',
    'auditId',
    'occurredAt',
    'errorCode',
    'actionId',
    'taskId',
    'traceparent',
];

/** A member with a fixed format. The error names the format and never the value. */
function formatted(value: unknown, index: number, field: string, pattern: RegExp, format: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || !pattern.test(value)) throw invalid(index, field, `${field} must be ${format}.`);
    return value;
}

/**
 * The wire form of one receipt, after the checks of the contract. A receipt
 * has twelve members and no other: a member for arguments or a result is an
 * error that names the member and never its value, so that such data is
 * neither sent nor dropped without a word.
 *
 * @internal
 */
export function toolCallReceiptBody(receipt: ToolCallReceipt, index: number, now: () => Date = () => new Date()): Record<string, unknown> {
    if (typeof receipt !== 'object' || receipt === null) throw invalid(index, 'tool', 'a receipt must be an object.');
    for (const name of Object.keys(receipt)) {
        if (MEMBERS.includes(name)) continue;
        throw invalid(
            index,
            name,
            name === 'arguments'
                ? 'a receipt holds no arguments, only their digest: build it with toolCallReceipt(), or set argumentsSha256.'
                : `a receipt has no member "${name}".`,
        );
    }
    if (typeof receipt.tool !== 'string' || receipt.tool === '') throw invalid(index, 'tool', 'tool is required.');
    if (receipt.tool.length > 200) throw invalid(index, 'tool', 'tool must have at most 200 characters.');
    if (typeof receipt.decision !== 'string' || !DECISIONS.includes(receipt.decision)) {
        throw invalid(index, 'decision', `decision must be one of ${DECISIONS.join(', ')}.`);
    }
    let outcome: unknown = receipt.outcome ?? undefined;
    if (outcome !== undefined && (typeof outcome !== 'string' || !OUTCOMES.includes(outcome))) {
        throw invalid(index, 'outcome', `outcome must be one of ${OUTCOMES.join(', ')}.`);
    }
    if (NOT_RUN.includes(receipt.decision)) {
        if (outcome !== undefined && outcome !== 'not_run') {
            throw invalid(index, 'outcome', `a call with the decision ${receipt.decision} did not run, so its outcome is not_run.`);
        }
        outcome = 'not_run';
    }
    const duration = receipt.durationMs ?? undefined;
    if (duration !== undefined && (!Number.isInteger(duration) || duration < 0 || duration > 86_400_000)) {
        throw invalid(index, 'durationMs', 'durationMs must be a whole number from 0 to 86400000.');
    }
    const digest = receipt.argumentsSha256 ?? undefined;
    if (digest !== undefined && (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest))) {
        throw invalid(index, 'argumentsSha256', 'argumentsSha256 must be 64 lower-case hex characters: use argumentsSha256(args).');
    }

    const body: Record<string, unknown> = { tool: receipt.tool };
    const serverId = optionalText(receipt.serverId, index, 'serverId');
    if (serverId !== undefined) body.server_id = serverId;
    body.decision = receipt.decision;
    if (outcome !== undefined) body.outcome = outcome;
    if (duration !== undefined) body.duration_ms = duration;
    if (digest !== undefined) body.arguments_sha256 = digest;
    const auditId = formatted(receipt.auditId, index, 'auditId', /^[0-9a-f]{16}$/, '16 lower-case hex characters, as `audit_id` of an Ask answer');
    if (auditId !== undefined) body.audit_id = auditId;
    body.occurred_at = timeText(receipt.occurredAt, index, now);
    const errorCode = formatted(
        receipt.errorCode,
        index,
        'errorCode',
        /^[A-Za-z0-9_.:-]{1,64}$/,
        'a code of 1 to 64 letters, digits, `_`, `.`, `:` and `-`, and not a message',
    );
    if (errorCode !== undefined) body.error_code = errorCode;
    const actionId = formatted(receipt.actionId, index, 'actionId', /^act_[0-9a-f]{24}$/, '`act_` and 24 lower-case hex characters');
    if (actionId !== undefined) body.action_id = actionId;
    const taskId = formatted(receipt.taskId, index, 'taskId', /^[A-Za-z0-9_.:-]{1,100}$/, '1 to 100 letters, digits, `_`, `.`, `:` and `-`');
    if (taskId !== undefined) body.task_id = taskId;
    const traceparent = receipt.traceparent ?? undefined;
    if (traceparent !== undefined) {
        if (!isValidTraceparent(traceparent)) throw invalid(index, 'traceparent', 'traceparent must be a valid W3C traceparent value.');
        body.traceparent = traceparent;
    }
    return body;
}
