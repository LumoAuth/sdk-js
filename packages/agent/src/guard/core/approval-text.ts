// Approval text (SPEC §6.4): built only from the classification and the arguments.
//
// Never from the model's own explanation. `vectors/approval-text.json` is the
// reference.

import { compactJson } from './canonical';

export const TITLE_LIMIT = 80;
export const DESCRIPTION_LIMIT = 480;
export const VALUE_LIMIT = 80;
export const COMMAND_LIMIT = 240;
export const MAX_ARGUMENT_LINES = 5;

// Control characters and bidi/zero-width characters (the set that LumoAuth strips from untrusted
// text) become U+FFFD, so that model-chosen text cannot disguise itself (SPEC §6.4). The class is
// built from a string: a regex literal must not hold these characters themselves.
const DISGUISE = new RegExp('[\\x00-\\x1f\\x7f-\\x9f\\u00ad\\u061c\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff]', 'g');
const HIDDEN_WORDS = ['password', 'passwd', 'secret', 'token', 'key', 'auth', 'cookie', 'credential'];
export const HIDDEN = '[hidden]';

// SPEC §6.4 step 3: secrets inside a value's text, in this order (case-insensitive, ASCII classes).
// The same patterns are in every Guard; vectors/approval-text.json checks them.
const NAME_WORDS = '(?:password|passwd|secret|token|key|auth|cookie|credential)';
const WS = '[ \\t\\r\\n]';
const NOT_WS = '[^ \\t\\r\\n]';
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|(?![\s\S]))/gi, HIDDEN],
    [
        /\b(?:sk-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/gi,
        HIDDEN,
    ],
    [new RegExp(`\\b(Bearer|Basic)${WS}+[A-Za-z0-9._~+/=-]+`, 'gi'), '$1 [hidden]'],
    [new RegExp('(://[^/ \\t\\r\\n:@]+):[^/ \\t\\r\\n@]+@', 'gi'), '$1:[hidden]@'],
    [new RegExp(`(${WS}(?:-u|--user)(?:${WS}+|=)[^ \\t\\r\\n:]+):${NOT_WS}+`, 'gi'), '$1:[hidden]'],
    [new RegExp(`(--?[A-Za-z0-9_-]*${NAME_WORDS}[A-Za-z0-9_-]*)${WS}+(?:"[^"]*"|'[^']*'|[^ \\t\\r\\n"'-]${NOT_WS}*)`, 'gi'), '$1 [hidden]'],
    [
        new RegExp(
            `([A-Za-z0-9_.-]*${NAME_WORDS}[A-Za-z0-9_.-]*)(["']?${WS}*[:=]${WS}*["']?)(?!(?:Bearer|Basic)${WS})[^ \\t\\r\\n"'&,;}]+`,
            'gi',
        ),
        '$1$2[hidden]',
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
    /** The argument lines alone (at most 5, cut, secrets hidden): `meta.args` of SPEC §7.5. */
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

export function isHiddenName(name: string): boolean {
    const lowered = name.toLowerCase();
    return HIDDEN_WORDS.some((word) => lowered.includes(word));
}

/** SPEC §6.4 step 3: hide secrets inside a value's text. */
export function hideSecrets(text: string): string {
    let out = text;
    for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
    return out;
}

/** SPEC §6.4 step 2: members with a secret name, at any depth, become `[hidden]`. */
function hideSecretMembers(value: unknown, depth = 0): unknown {
    if (value === null || typeof value !== 'object') return value;
    if (depth > 64) return HIDDEN;
    if (Array.isArray(value)) return value.map((item) => hideSecretMembers(item, depth + 1));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
        Object.defineProperty(out, key, {
            value: isHiddenName(key) ? HIDDEN : hideSecretMembers(member, depth + 1),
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

/** Up to five `name: value` lines: command arguments first, then the others by name. */
export function argumentLines(args: Record<string, unknown>, commandArgs: Iterable<string> = [], command: string | null = null): string[] {
    const names = Object.keys(args);
    const commandNames = [...commandArgs].filter((name) => Object.prototype.hasOwnProperty.call(args, name));
    if (command !== null) {
        for (const name of names) {
            if (args[name] === command && !commandNames.includes(name)) commandNames.push(name);
        }
    }
    const others = names.filter((name) => !commandNames.includes(name)).sort(byCodePoints);
    const lines: string[] = [];
    for (const name of [...commandNames, ...others]) {
        if (lines.length >= MAX_ARGUMENT_LINES) break;
        if (isHiddenName(name)) {
            lines.push(`${name}: [hidden]`);
            continue;
        }
        const limit = commandNames.includes(name) ? COMMAND_LIMIT : VALUE_LIMIT;
        lines.push(`${name}: ${cut(oneLine(hideSecrets(valueText(args[name]))), limit)}`);
    }
    return lines;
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
    hardRule?: boolean;
}

export function build(input: BuildInput): ApprovalText {
    const args =
        typeof input.args === 'object' && input.args !== null && !Array.isArray(input.args) ? (input.args as Record<string, unknown>) : {};
    const title = input.server && input.mcpTool ? `Allow ${input.mcpTool} on ${input.server}?` : `Allow ${input.tool}?`;
    const argLines = argumentLines(args, input.commandArgs ?? [], input.command ?? null).map(visible);
    const lines = [`Why: ${input.why}`, `Capability: ${input.capability}`, `Risk: ${input.risk}`, ...argLines];
    return {
        title: cut(visible(title), TITLE_LIMIT),
        description: cut(lines.map(visible).join('\n'), DESCRIPTION_LIMIT),
        impact: IMPACT[input.risk] ?? 'high',
        severity: input.hardRule ? 'critical' : (SEVERITY[input.risk] ?? 'warning'),
        argLines,
    };
}
