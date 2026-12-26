// The LumoAuth Guard contract data that this package carries.
//
// `contract-data.ts` is generated from the catalog files of the agent-guard
// repository (`scripts/sync-guard-contract.mjs` writes it and checks it). The
// test vectors are copied to `tests/guard/vectors`: they hold hostile example
// commands, so they stay out of the published `dist`.

import * as data from './contract-data';

/** The host name of this Guard in the contract (SPEC §11). */
export const HOST = 'sdk';

/** A risk tier (SPEC §4.2). */
export type Risk = 'read' | 'write' | 'execute' | 'external' | 'destructive' | 'admin';

/** The six risk tiers, in the order of the contract (SPEC §4.2). */
export const RISKS: readonly Risk[] = ['read', 'write', 'execute', 'external', 'destructive', 'admin'];

export function isRisk(value: unknown): value is Risk {
    return typeof value === 'string' && (RISKS as readonly string[]).includes(value);
}

export interface SdkCatalog {
    host: string;
    mcp: { separator: string; prefix: string };
    tierCapabilityPrefix: string;
    description: { maxWords: number; suffixes: string[] };
    persistWords: string[];
    defaultPathArgs: string[];
    pathPrefixes: string[];
    defaultCommandArgs: string[];
    commandTailArgs: string[];
    treeWords: string[];
    packages: { python: string[]; npm: string[] };
    adminCommands: string[];
    adminModules: string[];
    protectedVariables: string[];
    approvalLimits: { perMinute: number; lockAfterRefusals: number; lockSeconds: number };
    /** The names that LumoAuth can authorize (SPEC §11.3). */
    names: { maxBytes: number; maxCharacters: number; forbidden: string[]; controlCharacters?: boolean };
}

export interface CapabilitiesCatalog {
    capabilities: Record<string, { label: string; risk: Risk }>;
    mcpRiskLabels: Record<string, string>;
    tiers: Record<Risk, { meaning: string; label: string; impact: string }>;
    effects: Record<'allow' | 'ask' | 'block', string>;
}

export interface McpVerbs {
    order: Risk[];
    verbs: Partial<Record<Risk, string[]>>;
    untrustedServerWords: string[];
    untrustedToolWords: string[];
}

/** The `sdk` part of a preset (SPEC §11.5). */
export interface SdkPreset {
    label: string;
    allow: Risk[];
    block: Risk[];
}

export interface PresetsCatalog {
    default: string;
    sdkDefault: string;
    presets: Record<string, { label: string; sdk: SdkPreset }>;
}

export function sdkCatalog(): SdkCatalog {
    return data.sdk as SdkCatalog;
}

export function capabilitiesCatalog(): CapabilitiesCatalog {
    return data.capabilities as CapabilitiesCatalog;
}

export function mcpVerbs(): McpVerbs {
    return data.mcpVerbs as McpVerbs;
}

export function presets(): PresetsCatalog {
    return data.presets as PresetsCatalog;
}

/** The tier capability of a risk tier: `tier:read` (SPEC §11.3). */
export function tierCapability(risk: string): string {
    return `${sdkCatalog().tierCapabilityPrefix}:${risk}`;
}

/** The normative sentence for a tier (SPEC §4.2). */
export function tierMeaning(risk: Risk): string {
    return capabilitiesCatalog().tiers[risk].meaning;
}

/** Whether `name` is a preset of the contract. */
export function isPreset(name: unknown): name is string {
    return typeof name === 'string' && Object.prototype.hasOwnProperty.call(presets().presets, name);
}

/**
 * The `sdk` part of a preset: `label`, `allow` and `block`.
 *
 * @throws RangeError for a name that is not a preset.
 */
export function preset(name: string): SdkPreset {
    if (!isPreset(name)) throw new RangeError(`unknown preset: ${name}`);
    return presets().presets[name].sdk;
}

export function defaultPreset(): string {
    return presets().sdkDefault;
}
