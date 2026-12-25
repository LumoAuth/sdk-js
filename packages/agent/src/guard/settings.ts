// The Guard's settings (SPEC §3.1, §11.2) and the file that holds them.
//
// The settings file is `<profile>.guard.json` next to the stored enrollment
// `<profile>.json`. Values given in code replace the values of the file.
// An unknown key of the file is ignored. A value that is out of range falls
// back to the default, and `GuardSettings.issues` names it.
//
// The file has the same keys as the file of the Python Guard, so both read
// one file.

import { openSync, closeSync, writeSync, renameSync, unlinkSync, readFileSync } from 'node:fs';
import { RISKS, defaultPreset, isPreset, preset, type Risk } from './core/contract';
import { DEFAULT_TAINT, type DecisionConfig, type TaintPolicy } from './core/decide';

export const SETTINGS_VERSION = 1;

/** Where a person approves a call. */
export type ApprovalChannel = 'auto' | 'lumoauth' | 'host' | 'off';
export const APPROVAL_CHANNELS: readonly ApprovalChannel[] = ['auto', 'lumoauth', 'host', 'off'];
const ESCALATE: readonly string[] = [...RISKS, 'egress'];

/** Every setting of the Guard. The defaults are the defaults of the contract. */
export interface GuardSettings {
    /** The preset that set-up stored: `observer`, `developer` or `operator`. */
    readonly preset: string;
    /** Where a person approves: `auto`, `lumoauth`, `host` or `off`. */
    readonly approvals: ApprovalChannel;
    /** `ask` or `block`: what happens to a call whose capability is not granted. */
    readonly onUngranted: 'ask' | 'block';
    /** Risk tiers that are blocked, not asked, while their capability is not granted. */
    readonly blockUngranted: readonly Risk[];
    readonly taint: TaintPolicy;
    /**
     * How often the Guard reads the agent's permissions again, 30 to 600 seconds.
     * A suspension in LumoAuth takes effect within this time.
     */
    readonly refreshSeconds: number;
    /** How long the Guard may use the last answer while LumoAuth cannot be reached, 0 to 3600 seconds. */
    readonly offlineGraceSeconds: number;
    /** Send one receipt for each decision. Off unless the owner said yes. */
    readonly receipts: boolean;
    /** Send model token counts. Off unless the owner said yes. */
    readonly reportUsage: boolean;
    readonly rememberApprovals: boolean;
    /** `arguments` or `none`: what a LumoAuth approval request carries. */
    readonly approvalDetails: 'arguments' | 'none';
    /** How long a person may answer, 60 to 600 seconds. */
    readonly approvalTimeoutSeconds: number;
    readonly extraProtectedPaths: readonly string[];
    /** What was wrong in the file or in the values given in code. */
    readonly issues: readonly string[];
}

/** The settings that code may give: every member of the file, with the same names. */
export type GuardSettingsValues = {
    -readonly [K in Exclude<keyof GuardSettings, 'issues' | 'taint'>]?: GuardSettings[K];
} & { taint?: Partial<TaintPolicy> };

const KEYS = [
    'preset',
    'approvals',
    'onUngranted',
    'blockUngranted',
    'refreshSeconds',
    'offlineGraceSeconds',
    'receipts',
    'reportUsage',
    'rememberApprovals',
    'approvalDetails',
    'approvalTimeoutSeconds',
    'extraProtectedPaths',
] as const;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function freeze(settings: Mutable<GuardSettings>): GuardSettings {
    return Object.freeze({
        ...settings,
        blockUngranted: Object.freeze([...settings.blockUngranted]),
        taint: Object.freeze({ ...settings.taint, escalate: Object.freeze([...settings.taint.escalate]) }),
        extraProtectedPaths: Object.freeze([...settings.extraProtectedPaths]),
        issues: Object.freeze([...settings.issues]),
    });
}

/** The settings that set-up stores for a preset (SPEC §11.5). */
export function forPreset(name: string): GuardSettings {
    const data = preset(name);
    return freeze({
        preset: name,
        approvals: 'auto',
        onUngranted: 'ask',
        blockUngranted: [...data.block],
        taint: DEFAULT_TAINT,
        refreshSeconds: 60,
        offlineGraceSeconds: 300,
        receipts: false,
        reportUsage: false,
        rememberApprovals: true,
        approvalDetails: 'arguments',
        approvalTimeoutSeconds: 120,
        extraProtectedPaths: [],
        issues: [],
    });
}

/** The settings of the default preset. */
export function defaultSettings(): GuardSettings {
    return forPreset(defaultPreset());
}

/** The part of the settings that the decision reads. */
export function decisionConfig(settings: GuardSettings): DecisionConfig {
    return {
        approvals: settings.approvals,
        onUngranted: settings.onUngranted,
        refreshSeconds: settings.refreshSeconds,
        offlineGraceSeconds: settings.offlineGraceSeconds,
        taint: settings.taint,
        blockUngranted: settings.blockUngranted,
    };
}

/** The content of the settings file, with the keys in the order of the file. */
export function settingsToJson(settings: GuardSettings): Record<string, unknown> {
    return {
        version: SETTINGS_VERSION,
        preset: settings.preset,
        approvals: settings.approvals,
        onUngranted: settings.onUngranted,
        blockUngranted: [...settings.blockUngranted],
        taint: {
            enabled: settings.taint.enabled,
            windowSeconds: settings.taint.windowSeconds,
            escalate: [...settings.taint.escalate],
        },
        refreshSeconds: settings.refreshSeconds,
        offlineGraceSeconds: settings.offlineGraceSeconds,
        receipts: settings.receipts,
        reportUsage: settings.reportUsage,
        rememberApprovals: settings.rememberApprovals,
        approvalDetails: settings.approvalDetails,
        approvalTimeoutSeconds: settings.approvalTimeoutSeconds,
        extraProtectedPaths: [...settings.extraProtectedPaths],
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function has(raw: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(raw, key);
}

function riskList(value: unknown, allowed: readonly string[]): string[] | null {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !allowed.includes(item))) return null;
    return [...new Set(value as string[])];
}

function whole(value: unknown, low: number, high: number): number | null {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high) return null;
    return value;
}

/** Settings from the content of the file. Never throws for a bad value. */
export function parseSettings(raw: unknown, base?: GuardSettings): GuardSettings {
    const start = base ?? defaultSettings();
    if (!isRecord(raw)) return freeze({ ...start, issues: [...start.issues, 'the settings are not a JSON object'] });
    const values: Record<string, unknown> = {};
    const issues: string[] = [...start.issues];
    const take = (key: string, parsed: unknown): void => {
        if (parsed === null) issues.push(`${key} has a value that is not valid; the default is used`);
        else values[key] = parsed;
    };

    if (has(raw, 'preset')) {
        const name = raw.preset;
        const known = isPreset(name);
        take('preset', known ? name : null);
        if (known && !has(raw, 'blockUngranted') && start.preset !== name) values.blockUngranted = [...preset(name as string).block];
    }
    if (has(raw, 'approvals')) take('approvals', (APPROVAL_CHANNELS as readonly unknown[]).includes(raw.approvals) ? raw.approvals : null);
    if (has(raw, 'onUngranted')) take('onUngranted', raw.onUngranted === 'ask' || raw.onUngranted === 'block' ? raw.onUngranted : null);
    if (has(raw, 'blockUngranted')) take('blockUngranted', riskList(raw.blockUngranted, RISKS));
    if (has(raw, 'refreshSeconds')) take('refreshSeconds', whole(raw.refreshSeconds, 30, 600));
    if (has(raw, 'offlineGraceSeconds')) take('offlineGraceSeconds', whole(raw.offlineGraceSeconds, 0, 3600));
    if (has(raw, 'approvalTimeoutSeconds')) take('approvalTimeoutSeconds', whole(raw.approvalTimeoutSeconds, 60, 600));
    for (const key of ['receipts', 'reportUsage', 'rememberApprovals']) {
        if (has(raw, key)) take(key, typeof raw[key] === 'boolean' ? raw[key] : null);
    }
    if (has(raw, 'approvalDetails')) {
        take('approvalDetails', raw.approvalDetails === 'arguments' || raw.approvalDetails === 'none' ? raw.approvalDetails : null);
    }
    if (has(raw, 'extraProtectedPaths')) {
        const paths = raw.extraProtectedPaths;
        const valid = Array.isArray(paths) && paths.every((p) => typeof p === 'string' && p);
        take('extraProtectedPaths', valid ? [...(paths as string[])] : null);
    }
    if (has(raw, 'taint')) {
        const taint = raw.taint;
        let parsed: TaintPolicy | null = null;
        if (isRecord(taint)) {
            const enabled = has(taint, 'enabled') ? taint.enabled : true;
            const window = whole(has(taint, 'windowSeconds') ? taint.windowSeconds : 1800, 60, 86400);
            const escalate = riskList(has(taint, 'escalate') ? taint.escalate : ['external'], ESCALATE);
            if (typeof enabled === 'boolean' && window !== null && escalate !== null) {
                parsed = { enabled, windowSeconds: window, escalate };
            }
        }
        if (parsed === null) issues.push('taint has a value that is not valid; the default is used');
        else values.taint = parsed;
    }
    return freeze({ ...start, ...(values as Partial<GuardSettings>), issues });
}

/**
 * A copy of the settings with these members replaced, checked like the file.
 *
 * @throws TypeError for a name that is not a setting.
 */
export function withValues(settings: GuardSettings, values: GuardSettingsValues): GuardSettings {
    const given = values as Record<string, unknown>;
    const names = Object.keys(given).filter((key) => given[key] !== undefined);
    const unknown = names.filter((key) => !(KEYS as readonly string[]).includes(key) && key !== 'taint').sort();
    if (unknown.length > 0) throw new TypeError(`unknown Guard setting: ${unknown.join(', ')}`);
    const raw: Record<string, unknown> = {};
    for (const key of names) raw[key] = given[key];
    if (isRecord(raw.taint)) {
        // A part of the taint policy keeps the other members as they are.
        raw.taint = { ...settings.taint, ...raw.taint };
    }
    return parseSettings(raw, settings);
}

// ── The file ────────────────────────────────────────────────────────────────

function stem(enrollmentJsonPath: string): string {
    return enrollmentJsonPath.endsWith('.json') ? enrollmentJsonPath.slice(0, -5) : enrollmentJsonPath;
}

/** `<profile>.guard.json` next to `<profile>.json`. */
export function settingsPath(enrollmentJsonPath: string): string {
    return `${stem(enrollmentJsonPath)}.guard.json`;
}

/** `<profile>.guard.lock`: while this file exists, every call is blocked (SPEC §6.1 step 1). */
export function lockPath(enrollmentJsonPath: string): string {
    return `${stem(enrollmentJsonPath)}.guard.lock`;
}

/** `<profile>.guard.seals`: one empty file for each sealed approval that was used (SPEC §11.7). */
export function sealsPath(enrollmentJsonPath: string): string {
    return `${stem(enrollmentJsonPath)}.guard.seals`;
}

/** The settings of the file, or the defaults when there is no file. */
export function loadSettings(path: string): GuardSettings {
    let raw: unknown;
    try {
        raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === 'ENOENT') return defaultSettings();
        const kind = typeof code === 'string' ? code : error instanceof Error ? error.name : 'Error';
        return freeze({ ...defaultSettings(), issues: [`${path} cannot be read (${kind}); the defaults are used`] });
    }
    const name = isRecord(raw) ? raw.preset : null;
    return parseSettings(raw, isPreset(name) ? forPreset(name) : undefined);
}

/** Write the file for this user only (mode 0600), through a temporary file. */
export function saveSettings(path: string, settings: GuardSettings): void {
    const text = `${JSON.stringify(settingsToJson(settings), null, 2)}\n`;
    const temporary = `${path}.${process.pid}.tmp`;
    const descriptor = openSync(temporary, 'w', 0o600);
    try {
        try {
            writeSync(descriptor, text);
        } finally {
            closeSync(descriptor);
        }
        renameSync(temporary, path);
    } catch (error) {
        try {
            unlinkSync(temporary);
        } catch {
            // The temporary file is already gone.
        }
        throw error;
    }
}
