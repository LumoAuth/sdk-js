// Risk of a tool from the words of its name (SPEC §4.3, `catalog/mcp-verbs.json`).
//
// The same word rules serve MCP tools (`mcpRisk`) and the developer's own
// tools (`classify`): the name is split into words, and the first word that
// appears in a verb list decides.

import { mcpVerbs, sdkCatalog, type Risk } from './contract';
import { SPACE } from './text';

const SEPARATORS = new RegExp(`[_\\-.${SPACE}]+`, 'u');
// camelCase and acronym boundaries: "listIssues" -> list, Issues; "HTTPGet" -> HTTP, Get.
const CAMEL = /[A-Z]+(?=[A-Z][a-z0-9])|[A-Z]?[a-z0-9]+|[A-Z]+|[^A-Za-z0-9]+/gu;
const TEXT_WORD = /[A-Za-z]+/g;

/** Lower-case words of a name, split at `_ - .`, spaces and camelCase boundaries. */
export function splitWords(name: string): string[] {
    const words: string[] = [];
    for (const part of (name || '').split(SEPARATORS)) {
        if (!part) continue;
        for (const word of part.match(CAMEL) ?? []) {
            if (word) words.push(word.toLowerCase());
        }
    }
    return words;
}

interface Tables {
    order: readonly Risk[];
    verbs: Map<Risk, Set<string>>;
    serverWords: Set<string>;
    toolWords: Set<string>;
}

let cached: Tables | undefined;

function tables(): Tables {
    if (cached === undefined) {
        const data = mcpVerbs();
        const verbs = new Map<Risk, Set<string>>();
        for (const [risk, words] of Object.entries(data.verbs)) verbs.set(risk as Risk, new Set(words));
        cached = {
            order: [...data.order],
            verbs,
            serverWords: new Set(data.untrustedServerWords),
            toolWords: new Set(data.untrustedToolWords),
        };
    }
    return cached;
}

/** The risk of the verb list that holds `word` (lists are checked in `order`), or null. */
export function listedRisk(word: string): Risk | null {
    const { order, verbs } = tables();
    for (const risk of order) {
        if (verbs.get(risk)?.has(word)) return risk;
    }
    return null;
}

/** The risk that the first listed word gives, or null when no word is listed. */
export function baseRisk(words: readonly string[]): Risk | null {
    for (const word of words) {
        const found = listedRisk(word);
        if (found !== null) return found;
    }
    return null;
}

/** `read` and `write` become `admin` when any word is in the admin list (`get_secret`). */
export function raiseToAdmin(risk: Risk, words: readonly string[]): Risk {
    const admin = tables().verbs.get('admin');
    if ((risk === 'read' || risk === 'write') && admin !== undefined && words.some((word) => admin.has(word))) {
        return 'admin';
    }
    return risk;
}

/**
 * SPEC §11.3 step 3: the risk that the first listed word of a description gives.
 *
 * Only the first `maxWords` words are read. A word matches a list entry
 * when it is equal to it, or equal to it followed by `s` or `es`
 * ("Sends an email", "Fetches a page").
 */
export function descriptionRisk(description: string): Risk | null {
    const rules = sdkCatalog().description;
    const words = ((description || '').match(TEXT_WORD) ?? []).map((w) => w.toLowerCase()).slice(0, Math.trunc(rules.maxWords));
    for (const word of words) {
        const found = listedRisk(word);
        if (found !== null) return found;
        for (const suffix of rules.suffixes) {
            if (word.endsWith(suffix) && word.length > suffix.length) {
                const stem = listedRisk(word.slice(0, word.length - suffix.length));
                if (stem !== null) return stem;
            }
        }
    }
    return null;
}

export function namesUntrustedTool(words: readonly string[]): boolean {
    const { toolWords } = tables();
    return words.some((word) => toolWords.has(word));
}

export function namesUntrustedServer(server: string): boolean {
    const { serverWords } = tables();
    return splitWords(server).some((word) => serverWords.has(word));
}

/** `{ risk, ingestsUntrusted }` for MCP tool `tool` of server `server` (SPEC §4.3). */
export function mcpRisk(server: string, tool: string): { risk: Risk; ingestsUntrusted: boolean } {
    const words = splitWords(tool);
    const risk = raiseToAdmin(baseRisk(words) ?? 'execute', words);
    const ingestsUntrusted = risk === 'read' && (namesUntrustedServer(server) || namesUntrustedTool(words));
    return { risk, ingestsUntrusted };
}
