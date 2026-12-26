// Turn a tool and the arguments of one call into a classification (SPEC §4, §11.3).
//
// There is no catalog of built-in tools for an agent that a developer builds.
// A tool is classified from, in this order: the developer's label, the words
// of its name, the first words of its description, and its annotations. The
// label is the only part that the developer states on purpose, so it wins.

import { normalizeCapability } from '../../capabilities';
import { RISKS, isRisk, sdkCatalog, tierCapability, type Risk } from './contract';
import type { Env } from './environment';
import { cleanPath, expandVariables, resolvePath } from './paths';
import { strip } from './text';
import { baseRisk, descriptionRisk, namesUntrustedServer, namesUntrustedTool, raiseToAdmin, splitWords } from './words';

const UNSAFE = /[^a-z0-9_-]/gu;
/** A capability that a label may name: `<resource>:<action>`, no wildcard (SPEC §4.1). */
const LABEL_CAPABILITY = /^[a-z0-9_-]+(:[a-z0-9_-]+)+$/;
/** What a URL parser takes for a web address, after it removed what it ignores: `http:/host` and `http:host` too. */
const WEB_ADDRESS = /^https?:[\\/]*[^\\/?#\s]/i;
// eslint-disable-next-line no-control-regex
const IGNORED_LEAD = /^[\u0000-\u0020]+/;
/** An address with a scheme other than file: is not listed as a path. On Windows `c://` is a drive. */
const OTHER_SCHEME = /^(?!file:)[a-z][a-z0-9+.-]+:\/\/|^[a-z]:\/\/(?!\/)/i;
/** Path arguments that a call writes one entry into (SPEC §5.4). */
const DESTINATIONS = new Set(['destination', 'dest', 'dst']);
const WINDOWS_START = /^(?:[a-z]:|\\|~[^\\/]*\\|\.{1,2}\\|%[a-z]+%)/i;
/** At most this many names and string values are looked at for paths and addresses (SPEC §4.4). More need a person. */
export const MAX_ARGUMENT_STRINGS = 20000;
/** Values below this depth are not looked at. A call that has them needs a person. */
export const MAX_ARGUMENT_DEPTH = 64;

/** Lower-case; every character outside `[a-z0-9_-]` becomes `_` (SPEC §4.1). */
/** The longest capability of a label, and the longest part before and after its last `:` (SPEC §11.3). */
export const MAX_CAPABILITY = 200;
export const MAX_CAPABILITY_PART = 128;

export function sanitize(name: string): string {
    return (name || '').toLowerCase().replace(UNSAFE, '_');
}

/**
 * What the developer states about a tool. Each member that is set wins over
 * what the Guard derives from the tool's name and description.
 */
export interface ToolLabel {
    /** The risk tier of the tool: read, write, execute, external, destructive or admin. */
    risk?: Risk;
    /** The capability of the tool, written `<resource>:<action>`, for example `refunds:create`. */
    capability?: string;
    /** The result holds text that a stranger may have written (a web page, an e-mail). */
    ingestsUntrusted?: boolean;
    /** The call sends data to an address outside this machine. */
    egress?: boolean;
    /** The result holds nothing private. */
    publicResult?: boolean;
    /** The call writes text that a later session reads as instructions. */
    persistsInstructions?: boolean;
    /** The names of the arguments that hold a file path. */
    pathArgs?: readonly string[];
    /** The names of the arguments that hold a command or code. */
    commandArgs?: readonly string[];
}

const LABEL_MEMBERS = ['risk', 'capability', 'ingestsUntrusted', 'egress', 'publicResult', 'persistsInstructions', 'pathArgs', 'commandArgs'];
const LABEL_FLAGS = ['ingestsUntrusted', 'egress', 'publicResult', 'persistsInstructions'] as const;

function show(value: unknown): string {
    try {
        return typeof value === 'string' ? `'${value}'` : String(JSON.stringify(value));
    } catch {
        return String(value);
    }
}

/**
 * A checked label. A label with a member that is not in the list, or
 * with a value that is not valid, throws: a typing mistake in a label
 * must not make a tool look less risky than the developer meant.
 *
 * @throws TypeError for an unknown member or a value that is not valid.
 */
export function toolLabel(raw: ToolLabel | null | undefined): ToolLabel | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('a label must be an object');
    const source = raw as Record<string, unknown>;
    const unknown = Object.keys(source).filter((key) => !LABEL_MEMBERS.includes(key));
    if (unknown.length > 0) throw new TypeError(`unknown label member: ${unknown.sort().join(', ')}`);
    const label: { -readonly [K in keyof ToolLabel]: ToolLabel[K] } = {};
    if (source.risk !== undefined && source.risk !== null) {
        if (!isRisk(source.risk)) throw new TypeError(`risk must be one of ${RISKS.join(', ')}; got ${show(source.risk)}`);
        label.risk = source.risk;
    }
    if (source.capability !== undefined && source.capability !== null) {
        const given = source.capability;
        const canonical = typeof given === 'string' ? normalizeCapability(given) : '';
        if (!LABEL_CAPABILITY.test(canonical) || (typeof given === 'string' && given.includes('.'))) {
            throw new TypeError(`capability must be written <resource>:<action>, for example refunds:create; got ${show(given)}`);
        }
        const cut = canonical.lastIndexOf(':');
        if (canonical.length > MAX_CAPABILITY || cut > MAX_CAPABILITY_PART || canonical.length - cut - 1 > MAX_CAPABILITY_PART) {
            throw new TypeError(
                `capability holds at most ${MAX_CAPABILITY} characters, with at most ${MAX_CAPABILITY_PART} ` +
                    `before and after its last ':'; got ${canonical.length} characters`,
            );
        }
        label.capability = canonical;
    }
    for (const name of LABEL_FLAGS) {
        const value = source[name];
        if (value === undefined || value === null) continue;
        if (typeof value !== 'boolean') throw new TypeError(`${name} must be true or false; got ${show(value)}`);
        label[name] = value;
    }
    for (const name of ['pathArgs', 'commandArgs'] as const) {
        let value = source[name];
        if (value === undefined || value === null) continue;
        if (typeof value === 'string') value = [value];
        if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item)) {
            throw new TypeError(`${name} must be a list of argument names`);
        }
        label[name] = Object.freeze([...(value as string[])]);
    }
    return Object.freeze(label);
}

/** What the Guard has about a tool before any call. */
export interface ToolInfo {
    name: string;
    description?: string;
    /** MCP-style hints: `readOnlyHint`, `destructiveHint`, `openWorldHint`. */
    annotations?: Readonly<Record<string, unknown>> | null;
    label?: ToolLabel | null;
    /** The MCP server that the tool comes from, when the adapter has its name. */
    server?: string | null;
    /** The names of the arguments that the schema of the tool declares, when the adapter has the schema. */
    declared?: readonly string[];
}

export type RiskSource = 'label' | 'name' | 'description' | 'annotations' | 'unknown';

export interface Classification {
    tool: string;
    capability: string;
    risk: Risk;
    /** `tier:<risk>` for the developer's own tools; null for MCP tools (SPEC §11.3). */
    tierCapability: string | null;
    ingestsUntrusted: boolean;
    persistsInstructions: boolean;
    egress: boolean;
    publicResult: boolean;
    paths: string[];
    command: string | null;
    server: string | null;
    mcpTool: string | null;
    hardRule: string | null;
    // Not part of the vectors: what the rules and the approval text need.
    /** Names of the arguments of this call that hold a command or code. */
    commandNames: readonly string[];
    /** Every absolute form of every path (lexical and, when it differs, the real path). */
    pathForms: string[];
    /** Where the risk came from. */
    riskSource: RiskSource;
    /** Texts that do not look like a path, and that count when they name a protected one (SPEC §4.4). */
    otherTexts: readonly string[];
    /** The paths of a call that works on everything below them: a search, a list, a copy, a deletion (SPEC §5.4). */
    treePaths: readonly string[];
    /** The commands and codes of the call, as the scan reads them. */
    commandTexts: readonly string[];
    /** The arguments hold more than the Guard reads. */
    incomplete: boolean;
}

/** The members of a classification that the contract vectors compare. */
export function classificationRecord(c: Classification): Record<string, unknown> {
    return {
        tool: c.tool,
        capability: c.capability,
        risk: c.risk,
        tierCapability: c.tierCapability,
        ingestsUntrusted: c.ingestsUntrusted,
        persistsInstructions: c.persistsInstructions,
        egress: c.egress,
        publicResult: c.publicResult,
        paths: [...c.paths],
        command: c.command,
        server: c.server,
        mcpTool: c.mcpTool,
        hardRule: c.hardRule,
    };
}

/** `mcp__<server>__<tool>` -> `[server, tool]`; the first separator after the prefix splits. */
function partProblem(what: string, value: string): string | null {
    const limits = sdkCatalog().names;
    // Bytes of the UTF-8 text, as LumoAuth counts them; never UTF-16 units.
    const size = Buffer.byteLength(value, 'utf8');
    if (size < 1) return `${what} is empty`;
    if (size > limits.maxBytes) return `${what} is ${size} bytes long, and LumoAuth takes at most ${limits.maxBytes} bytes (UTF-8)`;
    for (const character of limits.forbidden) {
        if (value.includes(character)) {
            return `${what} holds the character ${character}, and LumoAuth takes none of ${limits.forbidden.join(' ')}`;
        }
    }
    if (limits.controlCharacters !== true) {
        for (const character of value) {
            const code = character.codePointAt(0) ?? 0;
            // Unicode category Cc, as LumoAuth refuses it.
            if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
                const hex = code.toString(16).toUpperCase().padStart(4, '0');
                return `${what} holds the control character U+${hex}, and LumoAuth takes no control character`;
            }
        }
    }
    return null;
}

/**
 * Why LumoAuth cannot authorize a tool with this name, or null (SPEC §11.3, `names`).
 *
 * `name` is the name as the model sees it and `server` the MCP server that
 * the adapter named. Nothing is shortened: a call of a tool with a name that
 * does not fit is blocked. `vectors/sdk-guard.json` (`names`) is the reference.
 */
export function nameProblem(name: unknown, server?: string | null): string | null {
    if (typeof name !== 'string' || !name) return 'the tool has no name';
    const limits = sdkCatalog().names;
    const characters = [...name].length;
    if (characters > limits.maxCharacters) {
        return `the tool's name is ${characters} characters long, and LumoAuth takes at most ${limits.maxCharacters} characters`;
    }
    let serverRaw: string | null = null;
    let own = name;
    const split = splitMcpName(name);
    if (server) {
        serverRaw = server;
        if (split !== null && sanitize(split[0]) === sanitize(server)) own = split[1];
    } else if (split !== null) {
        [serverRaw, own] = split;
    }
    if (serverRaw !== null) {
        const problem = partProblem('the name of the MCP server', serverRaw);
        if (problem !== null) return problem;
    }
    return partProblem("the tool's name", own);
}

export function splitMcpName(name: string): [string, string] | null {
    const { prefix, separator } = sdkCatalog().mcp;
    if (!prefix || !name.startsWith(prefix)) return null;
    const rest = name.slice(prefix.length);
    const index = rest.indexOf(separator);
    if (index <= 0 || index + separator.length >= rest.length) return null;
    return [rest.slice(0, index), rest.slice(index + separator.length)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every string in a value and every member name, in order, and whether that is all of them (SPEC §4.4). */
function argumentStrings(args: Record<string, unknown>): { texts: string[]; names: Set<string>; complete: boolean } {
    const texts: string[] = [];
    const names = new Set<string>();
    let complete = true;
    const push = (text: string): void => {
        if (texts.length >= MAX_ARGUMENT_STRINGS) complete = false;
        else texts.push(text);
    };
    const walk = (value: unknown, depth: number): void => {
        if (!complete) return;
        if (typeof value === 'string') {
            push(value);
        } else if (typeof value === 'object' && value !== null) {
            if (depth > MAX_ARGUMENT_DEPTH) {
                complete = false;
            } else if (Array.isArray(value)) {
                for (const item of value) walk(item, depth + 1);
            } else {
                for (const [key, member] of Object.entries(value)) {
                    names.add(key);
                    push(key);
                    walk(member, depth + 1);
                }
            }
        }
    };
    walk(args, 0);
    return { texts, names, complete };
}

/** Every string in a value, at any depth. */
function strings(value: unknown, depth = 0): string[] {
    if (typeof value === 'string') return [value];
    if (typeof value !== 'object' || value === null || depth > MAX_ARGUMENT_DEPTH) return [];
    return Object.values(value).flatMap((item) => strings(item, depth + 1));
}

/** One text for a command that is a string, or a list of words. */
function commandText(value: unknown): string {
    return strings(value).join(' ');
}

/** Whether a URL parser reads the value as an `http` or `https` address (SPEC §11.3). */
export function isWebAddress(value: string): boolean {
    return WEB_ADDRESS.test(value.replace(/[\t\r\n]/g, '').replace(IGNORED_LEAD, ''));
}

/**
 * The names of the arguments that a schema declares: a JSON schema, the
 * `jsonSchema()` of the AI SDK, a Zod object, or a record of Zod types.
 */
export function declaredArguments(schema: unknown): readonly string[] {
    try {
        if (!isRecord(schema)) return [];
        const inner = isRecord(schema.jsonSchema) ? schema.jsonSchema : schema;
        if (isRecord(inner.properties)) return Object.keys(inner.properties);
        const definition = isRecord(schema._def) ? schema._def : {};
        const shape = schema.shape ?? (typeof definition.shape === 'function' ? (definition.shape as () => unknown)() : definition.shape);
        if (isRecord(shape)) return Object.keys(shape);
        const members = Object.values(schema);
        const isType = (member: unknown): boolean => isRecord(member) && ('_def' in member || '_zod' in member);
        return members.length > 0 && members.every(isType) ? Object.keys(schema) : [];
    } catch {
        return []; // a schema that cannot be read changes only the order of the approval text
    }
}

/** `[risk, source]` of a tool (SPEC §11.3 steps 1 to 3). */
export function deriveRisk(tool: ToolInfo, mcpTool: string | null): [Risk, RiskSource] {
    const label = tool.label;
    if (label && label.risk !== undefined) return [label.risk, 'label'];
    const words = splitWords(mcpTool !== null ? mcpTool : tool.name);
    let found = baseRisk(words);
    let source: RiskSource = 'name';
    if (found === null && mcpTool === null) {
        // The developer wrote the description of their own tool. An MCP server wrote
        // its own, so for MCP tools only the name is read (§4.3).
        found = descriptionRisk(typeof tool.description === 'string' ? tool.description : '');
        source = 'description';
    }
    const named = found !== null;
    let risk = raiseToAdmin(found ?? 'execute', words);
    if (!named) source = 'unknown';
    if (mcpTool !== null) {
        // §4.3: the capability of an MCP tool holds its risk, and it must be the same
        // string in every Guard. So only the name decides, never the annotations.
        return [risk, source];
    }
    const annotations = isRecord(tool.annotations) ? tool.annotations : {};
    if (!named && annotations.readOnlyHint === true) {
        risk = 'read';
        source = 'annotations';
    }
    if (annotations.destructiveHint === true && risk !== 'destructive' && risk !== 'admin') {
        risk = 'destructive';
        source = 'annotations';
    }
    return [risk, source];
}

/** The classification of one call of `tool` with `args` (SPEC §11.3). */
export function classify(tool: ToolInfo, rawArgs: unknown, env: Env): Classification {
    const args = isRecord(rawArgs) ? rawArgs : {};
    const label: ToolLabel = tool.label ?? {};
    const name = typeof tool.name === 'string' ? tool.name : '';
    const annotations = isRecord(tool.annotations) ? tool.annotations : {};

    let serverRaw: string | null = null;
    let mcpTool: string | null = null;
    const split = splitMcpName(name);
    if (tool.server) {
        serverRaw = tool.server;
        mcpTool = name;
        if (split !== null && sanitize(split[0]) === sanitize(tool.server)) mcpTool = split[1];
    } else if (split !== null) {
        [serverRaw, mcpTool] = split;
    }

    const [risk, source] = deriveRisk(tool, mcpTool);
    const words = splitWords(mcpTool !== null ? mcpTool : name);
    const server = serverRaw !== null ? sanitize(serverRaw) : null;

    let capability: string;
    if (label.capability !== undefined) capability = label.capability;
    else if (server !== null && mcpTool !== null) capability = `mcp:${server}:${risk}:${sanitize(mcpTool)}`;
    else capability = `tool:${sanitize(name)}`;
    const tier = server !== null ? null : tierCapability(risk);

    const catalog = sdkCatalog();
    const { texts: values, names: memberNames, complete } = argumentStrings(args);
    const ingests =
        label.ingestsUntrusted !== undefined
            ? label.ingestsUntrusted
            : risk === 'read' &&
              (namesUntrustedTool(words) || annotations.openWorldHint === true || (serverRaw !== null && namesUntrustedServer(serverRaw)));
    const egress = label.egress !== undefined ? label.egress : risk === 'read' && values.some(isWebAddress);
    const persists =
        label.persistsInstructions !== undefined
            ? label.persistsInstructions
            : risk !== 'read' && words.some((word) => catalog.persistWords.includes(word));

    const paths: string[] = [];
    const forms: string[] = [];
    const treePaths: string[] = [];
    /** §5.4: the call works on everything below its paths. */
    const tree = risk === 'destructive' || words.some((word) => catalog.treeWords.includes(word));
    const keep = (list: string[], items: readonly string[]): void => {
        for (const item of items) if (!list.includes(item)) list.push(item);
    };
    const add = (rawPath: string): string[] => {
        const text = strip(rawPath);
        const resolved = resolvePath(text, env);
        if (OTHER_SCHEME.test(text) && !(env.windows && /^[a-z]:/i.test(text))) {
            // §4.4: an address is not listed as a path. A program that joins it to a directory opens a
            // relative path. Without `..` or a link on the way, that path is only the address itself below
            // the working directory (`https:/host/a.pem`), and protects nothing on this machine.
            const climbs = /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(text);
            const itself = `/${cleanPath(text)}`;
            keep(forms, climbs ? resolved : resolved.filter((form) => !form.endsWith(itself)));
            return [];
        }
        if (resolved.length > 0) keep(paths, [resolved[0]]);
        keep(forms, resolved);
        return resolved;
    };
    // §11.3: the arguments that the label names, else the arguments with a usual path name.
    const pathNames = label.pathArgs !== undefined ? label.pathArgs : catalog.defaultPathArgs;
    let named = false;
    /** The folders that a copy or a move writes into: nothing below them is read. */
    const intoFolder = new Set<string>();
    for (const argName of pathNames) {
        if (!Object.prototype.hasOwnProperty.call(args, argName)) continue;
        const given = args[argName];
        for (const value of Array.isArray(given) ? given : [given]) {
            if (typeof value !== 'string') continue;
            if (strip(value)) named = true;
            const resolved = add(value);
            if (DESTINATIONS.has(argName)) intoFolder.add(value);
            else keep(treePaths, resolved);
        }
    }
    // A label with path arguments states where the tool works. Without one of them it works on the working directory.
    if (!named && label.pathArgs !== undefined && label.pathArgs.length > 0) keep(treePaths, resolvePath('.', env));
    // SPEC §4.4: every other text that has the shape of a path is a path too, and so is a member name.
    const otherTexts: string[] = [];
    for (const value of new Set(values)) {
        const lowered = value.toLowerCase();
        const prefix = value === '~' || catalog.pathPrefixes.some((start) => lowered.startsWith(start));
        const plainName = memberNames.has(value) && value.startsWith('$') && expandVariables(value, env) === value;
        if ((prefix && !plainName) || (env.windows && WINDOWS_START.test(value))) {
            const resolved = add(value);
            // `/` and `//` are often a search text. A pattern such as `/**` is not.
            if (!intoFolder.has(value) && !/^[\\/]*(?:\*(?!\*).*)?$/s.test(value)) keep(treePaths, resolved);
        } else if (/[\\/]|^\./.test(value) && value.length <= 4096) {
            otherTexts.push(value);
        }
    }

    const candidates = label.commandArgs !== undefined ? label.commandArgs : catalog.defaultCommandArgs;
    const commandNames = candidates.filter((n) => Object.prototype.hasOwnProperty.call(args, n) && strip(commandText(args[n])) !== '');
    const command = commandNames.length > 0 ? commandText(args[commandNames[0]]) : null;
    const commandTexts: string[] = [];
    for (const n of commandNames) {
        // §5.3: a list is scanned as one command, and each of its words that is a command itself.
        keep(commandTexts, [commandText(args[n]), ...strings(args[n]).filter((item) => /\s/.test(strip(item)))]);
    }
    if (command !== null) {
        for (const n of catalog.commandTailArgs) {
            if (commandNames.includes(n) || !Object.prototype.hasOwnProperty.call(args, n)) continue;
            const tail = strings(args[n]);
            if (strip(tail.join(' ')) === '') continue;
            keep(commandTexts, [`${command} ${tail.join(' ')}`, ...tail.filter((item) => /\s/.test(strip(item)))]);
        }
    }

    return {
        tool: name,
        capability,
        risk,
        tierCapability: tier,
        ingestsUntrusted: Boolean(ingests),
        persistsInstructions: Boolean(persists),
        egress: Boolean(egress),
        publicResult: Boolean(label.publicResult),
        paths,
        command,
        server,
        mcpTool,
        hardRule: null,
        commandNames,
        pathForms: forms,
        riskSource: source,
        otherTexts,
        treePaths: tree ? treePaths : [],
        commandTexts,
        incomplete: !complete,
    };
}
