// Approval text (SPEC §6.4): built only from the classification and the arguments.
//
// Never from the model's own explanation. `vectors/approval-text.json` is the
// reference.

import { compactJson } from './canonical';
import { splitWords } from './words';

export const TITLE_LIMIT = 80;
export const DESCRIPTION_LIMIT = 480;
export const VALUE_LIMIT = 80;
const NAME_LIMIT = 80;
const WHY_LIMIT = 160;
/** How much of the value of an argument named `key` is shown. */
const KEY_LIMIT = 16;
export const COMMAND_LIMIT = 240;
export const MAX_ARGUMENT_LINES = 5;

// Control characters and bidi/zero-width characters (the set that LumoAuth strips from untrusted
// text) become U+FFFD, so that model-chosen text cannot disguise itself (SPEC §6.4). The class is
// built from a string: a regex literal must not hold these characters themselves.
const DISGUISE = new RegExp('[\\x00-\\x1f\\x7f-\\x9f\\u00ad\\u061c\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff]', 'g');
/** A word of a name that holds one of these makes the name a secret one. */
const SECRET_PARTS = ['password', 'passwd', 'passphrase', 'secret', 'cookie', 'credential'];
/** Words that start with `auth` and state who wrote something. */
const AUTHOR = /^(?:co)?author(?:s|ed|ing|ship|ity|ities)?$/;
/** `token_account`, `token_count`: the word after `token` states something about it, and is not the token. */
const TOKEN_FACTS = new Set(['account', 'address', 'budget', 'count', 'limit', 'mint', 'name', 'symbol', 'type']);
/** Arguments that say who gets something, how much or where. They are shown before the others (SPEC §6.4). */
const FIRST_NAMES = new Set([
    'to', 'recipient', 'recipients', 'cc', 'bcc', 'amount', 'currency', 'account', 'destination', 'url', 'host', 'path', 'file_path',
]);
export const HIDDEN = '[hidden]';

// SPEC §6.4 step 3: secrets inside a value's text, in this order (case-insensitive, ASCII classes).
// The same patterns are in every Guard; vectors/approval-text.json checks them.
const NAME_WORDS = '(?:password|passwd|secret|token|key|auth|cookie|credential)';
const WS = '[ \\t\\r\\n]';
/** Text that a shell runs or expands. A value that holds it is never hidden: a person must see what runs. */
const SUBSTITUTION = /\$\(|\$\{|`|[<>]\(/;
/** What ends the value of a secret in a command: a blank, or a character with which a shell starts something else. */
const VALUE_END = ' \\t\\r\\n;|&<>()';
const PEM_BREAK = '(?:[ \\t\\r\\n]|\\\\[nr])';
const PEM_LINE =
    '(?:[A-Za-z0-9+/]{40,}={0,2}|(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[a-z0-9])[A-Za-z0-9+][A-Za-z0-9+/]*={0,2}' +
    `(?=${PEM_BREAK}|["']|-----|$)|(?:Proc-Type|DEK-Info): [A-Za-z0-9,-]+)`;

type Hide = readonly [RegExp, (match: string, ...groups: string[]) => string];
/** Hide with `replacement`, but leave a match alone that holds a command. */
const unlessCommand =
    (replacement: (...groups: string[]) => string) =>
    (match: string, ...groups: string[]): string =>
        SUBSTITUTION.test(match) ? match : replacement(...groups);

// The two patterns with a name start at the start of a word and look for its end first: a long word is read once.
const SECRET_PATTERNS: readonly Hide[] = [
    // A key without its end line: only what has the form of key text is hidden, never the command after it.
    [
        new RegExp(`-----BEGIN [A-Z ]*PRIVATE KEY-----(?:${PEM_BREAK}+${PEM_LINE})*(?:${PEM_BREAK}*-----END [A-Z ]*PRIVATE KEY-----)?`, 'g'),
        () => HIDDEN,
    ],
    [
        /\b(?:sk-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/gi,
        () => HIDDEN,
    ],
    [new RegExp(`\\b(Bearer|Basic)${WS}+[A-Za-z0-9._~+/=-]+`, 'gi'), (_match, scheme) => `${scheme} [hidden]`],
    [new RegExp('(://[^/ \\t\\r\\n:@]+):[^/ \\t\\r\\n@;|<>]+@', 'gi'), unlessCommand((lead) => `${lead}:[hidden]@`)],
    [new RegExp(`(${WS}(?:-u|--user)(?:${WS}+|=)[^${VALUE_END}:]+):[^${VALUE_END}]+\\(?`, 'gi'), unlessCommand((lead) => `${lead}:[hidden]`)],
    [
        new RegExp(`(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+${WS})(--?([A-Za-z0-9_-]*${NAME_WORDS}[A-Za-z0-9_-]*))${WS}+(?:"[^"]*"|'[^']*'|[^${VALUE_END}"'-][^${VALUE_END}]*\\(?)`, 'gi'),
        (match, flag, name) => (SUBSTITUTION.test(match) || !isHiddenName(name) ? match : `${flag} [hidden]`),
    ],
    [
        new RegExp(
            `(?<![A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]+["']?${WS}*[:=])([A-Za-z0-9_.-]*${NAME_WORDS}[A-Za-z0-9_.-]*)(["']?${WS}*[:=]${WS}*["']?)(?!(?:Bearer|Basic)${WS})([^"',}${VALUE_END}]+\\(?)`,
            'gi',
        ),
        (match, name, sign, value) => (SUBSTITUTION.test(value) || !isHiddenName(name) ? match : `${name}${sign}[hidden]${value.endsWith('(') ? '(' : ''}`),
    ],
];

export const IMPACT: Readonly<Record<string, string>> = {
    read: 'low',
    write: 'medium',
    execute: 'high',
    external: 'high',
    destructive: 'critical',
    admin: 'critical',
};
export const SEVERITY: Readonly<Record<string, string>> = {
    read: 'info',
    write: 'info',
    execute: 'warning',
    external: 'warning',
    destructive: 'critical',
    admin: 'critical',
};

export interface ApprovalText {
    title: string;
    description: string;
    impact: string;
    severity: string;
    /** The argument lines alone (at most 5, cut, secrets hidden, with the number that is not shown): `meta.args` of SPEC §7.5. */
    argLines: readonly string[];
}

/** The first `limit - 1` characters and `…` when the text is longer than `limit`. */
export function cut(text: string, limit: number): string {
    if (text.length <= limit) return text;
    const characters = Array.from(text);
    return characters.length <= limit ? text : `${characters.slice(0, limit - 1).join('')}…`;
}

function oneLine(text: string): string {
    return text.replace(/\r\n/g, '⏎').replace(/\n/g, '⏎').replace(/\r/g, '⏎');
}

/** Replace control, bidi-override and zero-width characters with U+FFFD. */
export function visible(text: string): string {
    return text.replace(DISGUISE, '\ufffd');
}

/**
 * Whether a name says that its value is a secret (SPEC §6.4). The name is read
 * word by word, so `author` and `keywords` are not secret names.
 */
export function isHiddenName(name: string): boolean {
    const words = splitWords(name);
    return words.some((word, index) => {
        if (SECRET_PARTS.some((part) => word.includes(part))) return true;
        if (word.endsWith('token') || word.endsWith('tokens')) return !TOKEN_FACTS.has(words[index + 1] ?? '');
        if (word.endsWith('key') || word.endsWith('keys')) return true;
        return word.includes('auth') && !AUTHOR.test(word);
    });
}

/** SPEC §6.4 step 3: hide secrets inside a value's text. */
export function hideSecrets(text: string): string {
    let out = text;
    for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
    return out;
}

/** The value of a secret name as it is shown, or null when nothing of it needs hiding. */
function hiddenValue(name: string, value: unknown): string | null {
    if (!isHiddenName(name) || value === null || typeof value === 'number' || typeof value === 'boolean') return null;
    if (typeof value !== 'string') return HIDDEN;
    if (SUBSTITUTION.test(value)) return null; // a person must see what a shell would run
    if (!/^keys?$/i.test(name)) return HIDDEN;
    // `key` alone is often the name of an object or a row: its start is shown.
    const shown = hideSecrets(value);
    const characters = Array.from(shown);
    if (characters.length <= KEY_LIMIT) return shown;
    return `${characters.slice(0, KEY_LIMIT).join('')}… (${characters.length} characters)`;
}

/** SPEC §6.4 step 2: members with a secret name, at any depth, are hidden. */
function hideSecretMembers(value: unknown, depth = 0): unknown {
    if (value === null || typeof value !== 'object') return value;
    if (depth > 64) return HIDDEN;
    if (Array.isArray(value)) return value.map((item) => hideSecretMembers(item, depth + 1));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
        Object.defineProperty(out, key, {
            value: hiddenValue(key, member) ?? hideSecretMembers(member, depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return out;
}

function valueText(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
        return compactJson(hideSecretMembers(value));
    } catch {
        return '…';
    }
}

function byCodePoints(a: string, b: string): number {
    const left = Array.from(a);
    const right = Array.from(b);
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
        const difference = (left[index].codePointAt(0) as number) - (right[index].codePointAt(0) as number);
        if (difference !== 0) return difference;
    }
    return left.length - right.length;
}

interface Line {
    name: string;
    line: string;
    command: boolean;
}

/** The arguments as lines, the most important first: command arguments, then who, how much and where, then what the schema declares, then the rest. */
function rankedLines(args: Record<string, unknown>, commandArgs: Iterable<string>, command: string | null, declared: readonly string[]): Line[] {
    const names = Object.keys(args);
    const commandNames = [...commandArgs].filter((name) => Object.prototype.hasOwnProperty.call(args, name));
    if (command !== null) {
        for (const name of names) {
            if (args[name] === command && !commandNames.includes(name)) commandNames.push(name);
        }
    }
    const rank = (name: string): number => (declared.length === 0 || declared.includes(name) ? 0 : 2) + (FIRST_NAMES.has(name.toLowerCase()) ? 0 : 1);
    const others = names.filter((name) => !commandNames.includes(name)).sort((a, b) => rank(a) - rank(b) || byCodePoints(a, b));
    const line = (name: string): string => {
        const shownName = cut(oneLine(name), NAME_LIMIT);
        const isCommand = commandNames.includes(name);
        // A command is always shown: only the secrets inside it are hidden.
        const hidden = isCommand ? null : hiddenValue(name, args[name]);
        return `${shownName}: ${cut(oneLine(hidden ?? hideSecrets(valueText(args[name]))), isCommand ? COMMAND_LIMIT : VALUE_LIMIT)}`;
    };
    return [...commandNames, ...others].slice(0, MAX_ARGUMENT_LINES).map((name) => ({ name, line: line(name), command: commandNames.includes(name) }));
}

function notShown(count: number): string {
    return `Not shown: ${count} more ${count === 1 ? 'argument' : 'arguments'}`;
}

/** The first `count` lines by rank, in the order that a person reads them, and the number that is left out. */
function shownLines(lines: readonly Line[], count: number, total: number): string[] {
    const chosen = lines.slice(0, count);
    const commands = chosen.filter((entry) => entry.command);
    const others = chosen.filter((entry) => !entry.command).sort((a, b) => byCodePoints(a.name, b.name));
    const out = [...commands, ...others].map((entry) => entry.line);
    if (total > chosen.length) out.push(notShown(total - chosen.length));
    return out;
}

/** Up to five lines: `name: value`, and as the last one the number of arguments that are not shown. */
export function argumentLines(
    args: Record<string, unknown>,
    commandArgs: Iterable<string> = [],
    command: string | null = null,
    declared: readonly string[] = [],
): string[] {
    const total = Object.keys(args).length;
    return shownLines(rankedLines(args, commandArgs, command, declared), total > MAX_ARGUMENT_LINES ? MAX_ARGUMENT_LINES - 1 : total, total);
}

export interface BuildInput {
    tool: string;
    capability: string;
    risk: string;
    why: string;
    args: unknown;
    server?: string | null;
    mcpTool?: string | null;
    commandArgs?: Iterable<string>;
    command?: string | null;
    /** The names of the arguments that the schema of the tool declares. */
    declared?: readonly string[];
    hardRule?: boolean;
}

export function build(input: BuildInput): ApprovalText {
    const args =
        typeof input.args === 'object' && input.args !== null && !Array.isArray(input.args) ? (input.args as Record<string, unknown>) : {};
    const title = input.server && input.mcpTool ? `Allow ${input.mcpTool} on ${input.server}?` : `Allow ${input.tool}?`;
    const total = Object.keys(args).length;
    const lines = rankedLines(args, input.commandArgs ?? [], input.command ?? null, input.declared ?? []);
    const most = total > MAX_ARGUMENT_LINES ? MAX_ARGUMENT_LINES - 1 : total;
    const argLines = shownLines(lines, most, total).map(visible);
    const header = [`Why: ${cut(input.why, WHY_LIMIT)}`, `Capability: ${input.capability}`, `Risk: ${input.risk}`].map(visible);
    // The text names every argument that it leaves out, so a line that does not fit is counted, not cut away.
    let count = most;
    let body = argLines;
    const size = (parts: readonly string[]): number => Array.from(parts.join('\n')).length;
    while (count > 1 && size([...header, ...body]) > DESCRIPTION_LIMIT) {
        count -= 1;
        body = shownLines(lines, count, total).map(visible);
    }
    const excess = size([...header, ...body]) - DESCRIPTION_LIMIT;
    if (excess > 0 && body.length > 0) body = [cut(body[0], Math.max(1, Array.from(body[0]).length - excess)), ...body.slice(1)];
    return {
        title: cut(visible(title), TITLE_LIMIT),
        description: cut([...header, ...body].join('\n'), DESCRIPTION_LIMIT),
        impact: IMPACT[input.risk] ?? 'high',
        severity: input.hardRule ? 'critical' : (SEVERITY[input.risk] ?? 'warning'),
        argLines,
    };
}
