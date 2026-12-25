// Turn a tool and the arguments of one call into a classification (SPEC §4, §11.3).
//
// There is no catalog of built-in tools for an agent that a developer builds.
// A tool is classified from, in this order: the developer's label, the words
// of its name, the first words of its description, and its annotations. The
// label is the only part that the developer states on purpose, so it wins.

import { normalizeCapability } from '../../capabilities';
import { RISKS, isRisk, sdkCatalog, tierCapability, type Risk } from './contract';
import type { Env } from './environment';
import { resolvePath } from './paths';
import { strip } from './text';
import { baseRisk, descriptionRisk, namesUntrustedServer, namesUntrustedTool, raiseToAdmin, splitWords } from './words';

const UNSAFE = /[^a-z0-9_-]/gu;
/** A capability that a label may name: `<resource>:<action>`, no wildcard (SPEC §4.1). */
const LABEL_CAPABILITY = /^[a-z0-9_-]+(:[a-z0-9_-]+)+$/;
const URL_START = /^https?:\/\//i;
/** An address with a scheme other than file: is not a path on this machine. */
const OTHER_SCHEME = /^(?!file:)[a-z][a-z0-9+.-]*:\/\//i;
/** At most this many string values are looked at for paths and addresses (SPEC §4.4). */
export const MAX_ARGUMENT_STRINGS = 200;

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

function argumentStrings(args: Record<string, unknown>): string[] {
    const out: string[] = [];
    const walk = (value: unknown, depth: number): boolean => {
        if (depth > 64) return true;
        if (typeof value === 'string') {
            if (out.length >= MAX_ARGUMENT_STRINGS) return false;
            out.push(value);
            return true;
        }
        if (Array.isArray(value)) {
            for (const item of value) if (!walk(item, depth + 1)) return false;
        } else if (isRecord(value)) {
            for (const key of Object.keys(value)) if (!walk(value[key], depth + 1)) return false;
        }
        return true;
    };
    walk(args, 0);
    return out;
}

function strings(value: unknown): string[] {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
    return [];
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
    const values = argumentStrings(args);
    const ingests =
        label.ingestsUntrusted !== undefined
            ? label.ingestsUntrusted
            : risk === 'read' &&
              (namesUntrustedTool(words) || annotations.openWorldHint === true || (serverRaw !== null && namesUntrustedServer(serverRaw)));
    const egress = label.egress !== undefined ? label.egress : risk === 'read' && values.some((value) => URL_START.test(value));
    const persists =
        label.persistsInstructions !== undefined
            ? label.persistsInstructions
            : risk !== 'read' && words.some((word) => catalog.persistWords.includes(word));

    const paths: string[] = [];
    const forms: string[] = [];
    const add = (rawPath: string): void => {
        if (OTHER_SCHEME.test(strip(rawPath))) return;
        const resolved = resolvePath(rawPath, env);
        if (resolved.length > 0 && !paths.includes(resolved[0])) paths.push(resolved[0]);
        for (const form of resolved) if (!forms.includes(form)) forms.push(form);
    };
    // §11.3: the arguments that the label names, else the arguments with a usual path name.
    const pathNames = label.pathArgs !== undefined ? label.pathArgs : catalog.defaultPathArgs;
    for (const argName of pathNames) {
        if (!Object.prototype.hasOwnProperty.call(args, argName)) continue;
        for (const value of strings(args[argName])) add(value);
    }
    // SPEC §4.4: every other value that has the shape of a path is a path too.
    for (const value of values) {
        const lowered = value.toLowerCase();
        if (value === '~' || catalog.pathPrefixes.some((prefix) => lowered.startsWith(prefix))) add(value);
    }

    const candidates = label.commandArgs !== undefined ? label.commandArgs : catalog.defaultCommandArgs;
    const commandNames = candidates.filter((n) => {
        if (!Object.prototype.hasOwnProperty.call(args, n)) return false;
        const value = args[n];
        return typeof value === 'string' && strip(value) !== '';
    });
    const command = commandNames.length > 0 ? (args[commandNames[0]] as string) : null;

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
    };
}
