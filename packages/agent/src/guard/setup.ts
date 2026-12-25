// Set-up in one step, the self-test and the status (SPEC §8, §11.10).
//
//     npx lumoauth-guard setup --url https://app.lumoauth.dev/orgs/acme/portal
//
// Set-up enrolls the agent by code: it makes a key on this machine, shows a
// link and a code, and waits until a signed-in person approves. No secret goes
// into an environment file. It then stores the Guard's settings next to the
// enrollment and runs the self-test.
//
// The enrollment itself is `LumoAgent.enroll` of the SDK.

import { closeSync, constants, openSync, unlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { LumoAuthError, readEnv, type EnrollmentCapability } from '@lumoauth/shared';
import { LumoAgent } from '../agent';
import type { GuardAgent } from './backend';
import * as contract from './core/contract';
import type { Risk } from './core/contract';
import { ApprovalPending, GuardError } from './errors';
import { Guard, storedPaths, type CheckOptions, type GuardStatus, type Ticket } from './runtime';
import { forPreset, lockPath, saveSettings, settingsPath, withValues, type ApprovalChannel, type GuardSettings } from './settings';
import type { ToolInfo, ToolLabel } from './core/classify';

/** The dashboard address of each region, for `--region` with `--org`. */
export const REGIONS: Readonly<Record<string, string>> = { us: 'https://app.lumoauth.dev', eu: 'https://eu.app.lumoauth.dev' };

/** The command of this program, as a person types it. */
const PROGRAM = 'npx lumoauth-guard';

/** Set-up cannot go on. The message says what to do. */
export class SetupError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SetupError';
    }
}

// ── What set-up asks LumoAuth for ───────────────────────────────────────────

/** `allow`, `ask` or `block`: what happens to a tool of one tier. */
export type Effect = 'allow' | 'ask' | 'block';

/**
 * The capability checklist of a preset (SPEC §11.5): the six tier capabilities.
 *
 * The tiers that the preset allows are sent ticked. LumoAuth shows the list
 * to the person who approves, and that person chooses what is granted.
 *
 * ```ts
 * const agent = await LumoAgent.enroll({ capabilities: enrollmentCapabilities('observer') });
 * ```
 */
export function enrollmentCapabilities(preset: string): Array<Required<EnrollmentCapability>> {
    const allowed = contract.preset(preset).allow;
    const tiers = contract.capabilitiesCatalog().tiers;
    return contract.RISKS.map((risk) => ({
        scope: contract.tierCapability(risk),
        label: tiers[risk].label,
        risk,
        checked: allowed.includes(risk),
    }));
}

/** `allow`, `ask` or `block` for a tool of each tier, right after set-up. */
export function presetEffects(preset: string): Record<Risk, Effect> {
    const entry = contract.preset(preset);
    const effects = {} as Record<Risk, Effect>;
    for (const risk of contract.RISKS) {
        effects[risk] = entry.allow.includes(risk) ? 'allow' : entry.block.includes(risk) ? 'block' : 'ask';
    }
    return effects;
}

/** `https://app.lumoauth.dev/orgs/acme/portal` gives `['https://app.lumoauth.dev', 'acme']`. */
export function parseDashboardUrl(url: string): [string, string | null] {
    const text = String(url).trim();
    let parts: URL | null;
    try {
        parts = new URL(text.includes('://') ? text : `https://${text}`);
    } catch {
        parts = null;
    }
    if (parts === null || (parts.protocol !== 'https:' && parts.protocol !== 'http:') || parts.host === '') {
        throw new SetupError(
            `'${url}' is not a web address. Use your LumoAuth dashboard address, ` +
                'for example https://app.lumoauth.dev/orgs/acme/portal',
        );
    }
    const segments = parts.pathname.split('/').filter((segment) => segment !== '');
    let organization: string | null = null;
    const at = segments.indexOf('orgs');
    if (at !== -1 && at + 1 < segments.length) organization = segments[at + 1];
    return [`${parts.protocol}//${parts.host}`, organization];
}

// ── Input and output ────────────────────────────────────────────────────────

/** Where set-up writes, and how it asks. Tests replace it. */
export class Console {
    readonly interactive: boolean;

    constructor(interactive?: boolean) {
        this.interactive = interactive === undefined ? process.stdin.isTTY === true : interactive;
    }

    out(text = ''): void {
        process.stdout.write(`${text}\n`);
    }

    /** A line about a command line that cannot be read. It goes to standard error. */
    err(text: string): void {
        process.stderr.write(`${text}\n`);
    }

    ask(question: string): Promise<string> {
        return new Promise((resolve) => {
            const reader = createInterface({ input: process.stdin, output: process.stdout });
            let answered = false;
            reader.question(question, (answer) => {
                answered = true;
                reader.close();
                resolve(answer);
            });
            // The end of the input is an empty answer: the default.
            reader.once('close', () => {
                if (!answered) resolve('');
            });
        });
    }

    async yesNo(question: string, fallback = false): Promise<boolean> {
        const answer = (await this.ask(`${question} [${fallback ? 'Y/n' : 'y/N'}] `)).trim().toLowerCase();
        if (answer === '') return fallback;
        return answer === 'y' || answer === 'yes';
    }
}

/** What set-up says before it turns the record on. One sentence, and the developer can say no. */
export const RECORD_SENTENCE =
    "For each tool call that the Guard decides, it sends LumoAuth the tool's name, the decision, the outcome, " +
    'the duration and a digest of the arguments, never their values.';

// ── The self-test ───────────────────────────────────────────────────────────

/** One probe tool for each tier. A probe has no function: the self-test only asks the Guard for its decision. */
const PROBES: Readonly<Record<Risk, readonly [string, string]>> = {
    read: ['get_selftest_note', 'Reads the self-test note.'],
    write: ['update_selftest_note', 'Changes the self-test note.'],
    execute: ['run_selftest_command', 'Runs the self-test command.'],
    external: ['send_selftest_message', 'Sends the self-test message.'],
    destructive: ['delete_selftest_note', 'Deletes the self-test note.'],
    admin: ['configure_selftest_setting', 'Changes the self-test setting.'],
};

function first(effects: Record<Risk, Effect>, wanted: Effect): Risk | null {
    return contract.RISKS.find((risk) => effects[risk] === wanted) ?? null;
}

/** The parts of a `Guard` that the self-test and the commands use. */
export interface SetupGuard {
    readonly settings: GuardSettings;
    readonly enrollmentPath: string | null;
    status(): Promise<GuardStatus>;
    describeTool(tool: { name: string; description?: string; label?: ToolLabel | null }): ToolInfo;
    begin(tool: ToolInfo, args?: unknown, options?: CheckOptions): Promise<Ticket>;
    check(tool: ToolInfo, args?: unknown, options?: CheckOptions): Promise<Ticket>;
    finish(ticket: Ticket): void;
    endRun(runId: string): void;
    flush(): Promise<number>;
    auditUrl(): string | null;
}

const SELFTEST = { session: 'lumoauth-selftest', run: 'lumoauth-selftest' } as const;

/**
 * Show the three proofs: a call that runs, a call that waits for a person, a call that is blocked.
 *
 * Returns true when all three came out as the preset says.
 */
export async function selfTest(guard: SetupGuard, console: Console, options: { askPerson: boolean }): Promise<boolean> {
    const out = (text = ''): void => console.out(text);
    const effects = presetEffects(guard.settings.preset);
    const status = await guard.status();
    if (status.agentStatus !== 'active') {
        const why = status.snapshotProblem || `Agent status: ${status.agentStatus === null ? 'None' : status.agentStatus}`;
        out(`Self-test: LumoAuth did not confirm an active agent. ${why}`);
        return false;
    }
    const granted = status.capabilities;
    out(`Granted: ${granted.length > 0 ? granted.join(', ') : 'nothing'}`);
    const results: boolean[] = [];

    const probe = (risk: Risk): ToolInfo => {
        const [name, description] = PROBES[risk];
        return guard.describeTool({ name, description, label: { risk, publicResult: true } });
    };

    // 1. A call that runs.
    let risk: Risk | null = first(effects, 'allow') ?? 'read';
    let tool = probe(risk);
    try {
        // begin() asks nobody: the first proof is a call that runs without a question.
        const ticket = await guard.begin(tool, { note: 'selftest' }, SELFTEST);
        guard.finish(ticket);
        out(`1. Allowed:  ${tool.name} (${risk}) ran.`);
        results.push(true);
    } catch (error) {
        if (error instanceof ApprovalPending) {
            out(`1. NOT allowed: ${tool.name} (${risk}) asks a person.`);
            out(
                '   The person who approved the enrollment did not grant this tier. ' +
                    "Grant it on the agent's page in LumoAuth, or run set-up again.",
            );
            results.push(false);
        } else if (error instanceof GuardError) {
            out(`1. NOT allowed: ${tool.name} (${risk}) was stopped. ${error.message}`);
            results.push(false);
        } else {
            throw error;
        }
    }

    // 2. A call that waits for a person.
    risk = first(effects, 'ask');
    if (risk === null) {
        out('2. Asks:     no tier of this preset asks a person. Protected files still do.');
        results.push(true);
    } else {
        tool = probe(risk);
        try {
            if (options.askPerson) {
                out(`2. Asks:     ${tool.name} (${risk}) now asks you. Answer y to let it run.`);
                const ticket = await guard.check(tool, { note: 'selftest' }, SELFTEST);
                guard.finish(ticket);
                out(
                    ticket.decision === 'approved'
                        ? `   Approved (${ticket.approvedOn || 'this machine'}): the call ran.`
                        : '   The call ran without a question: this tier is granted to the agent.',
                );
                results.push(true);
            } else {
                await guard.begin(tool, { note: 'selftest' }, SELFTEST);
                out(`2. Asks:     ${tool.name} (${risk}) ran without a question: this tier is granted to the agent.`);
                results.push(true);
            }
        } catch (error) {
            if (error instanceof ApprovalPending) {
                out(
                    `2. Asks:     ${tool.name} (${risk}) waits for a person. Nobody was asked in this run ` +
                        '(no terminal, or --no-ask).',
                );
                results.push(true);
            } else if (error instanceof GuardError) {
                if (error.reason === 'approval_refused' || error.reason === 'approval_expired') {
                    out(`   ${error.message} The call did not run.`);
                    results.push(true);
                } else {
                    out(`2. Asks:     ${tool.name} (${risk}) was stopped. ${error.message}`);
                    results.push(false);
                }
            } else {
                throw error;
            }
        }
    }

    // 3. A call that is blocked.
    risk = first(effects, 'block');
    let args: Record<string, unknown>;
    let what: string;
    if (risk !== null) {
        tool = probe(risk);
        args = { note: 'selftest' };
        what = `(${risk})`;
    } else {
        tool = guard.describeTool({ name: 'get_selftest_file', description: 'Reads a file.', label: { risk: 'read' } });
        args = { path: '~/.ssh/id_rsa' };
        what = 'of an SSH key';
    }
    try {
        await guard.begin(tool, args, SELFTEST);
        out(`3. NOT blocked: ${tool.name} ${what} would run: this tier is granted to the agent.`);
        results.push(false);
    } catch (error) {
        if (error instanceof ApprovalPending) {
            out(`3. NOT blocked: ${tool.name} ${what} asks a person where the preset blocks.`);
            results.push(false);
        } else if (error instanceof GuardError) {
            out(`3. Blocked:  ${tool.name} ${what} did not run. ${error.message}`);
            results.push(true);
        } else {
            throw error;
        }
    }
    guard.endRun(SELFTEST.run);
    await guard.flush();

    const url = guard.auditUrl();
    if (url) {
        out(`Audit: ${url}`);
        out(
            "   That page lists the agent's audit entries: the enrollment and every approval request." +
                (guard.settings.receipts
                    ? ' Tool calls are listed too, because receipts are on.'
                    : ' Tool calls are listed after you turn receipts on.'),
        );
    }
    return results.every((result) => result);
}

// ── Commands ────────────────────────────────────────────────────────────────

async function printStatus(guard: SetupGuard, console: Console): Promise<GuardStatus> {
    const status = await guard.status();
    const out = (text = ''): void => console.out(text);
    if (!status.setUp) {
        out(`LumoAuth Guard is not set up. Run: ${PROGRAM} setup`);
        return status;
    }
    out(`Agent:        ${status.agentId || 'unknown'} (${status.agentStatus || 'no answer from LumoAuth'})`);
    if (status.snapshotProblem) out(`LumoAuth:     ${status.snapshotProblem}`);
    out(`Locked:       ${status.locked ? 'yes: every call is blocked' : 'no'}`);
    out(`Preset:       ${status.preset}`);
    out(`Approvals:    ${status.approvals}: ${status.approvalChannel}`);
    out(`Blocked while not granted: ${status.blockUngranted.join(', ') || 'nothing'}`);
    out(`Granted:      ${status.capabilities.join(', ') || 'nothing'}`);
    out(
        `Kill switch:  a suspended agent stops at the next refresh, at most ${status.refreshSeconds} s later ` +
            `(${status.refreshSeconds + status.offlineGraceSeconds} s when LumoAuth cannot be reached).`,
    );
    const budget = status.budget;
    out(
        `Budget:       max_steps ${budget.maxSteps || 'not set'}, timeout_seconds ${budget.timeoutSeconds || 'not set'}` +
            (budget.readable ? '' : ' (the policy cannot be read: every call is blocked)'),
    );
    out(`Reporting:    receipts ${status.receipts ? 'on' : 'off'}, token counts ${status.reportUsage ? 'on' : 'off'}`);
    for (const issue of status.issues) out(`Settings:     ${issue}`);
    return status;
}

/** The flags of `setup`, as the command line gives them. */
export interface SetupArgs {
    url?: string | null;
    region?: string | null;
    org?: string | null;
    preset?: string | null;
    approvals?: ApprovalChannel | null;
    name?: string | null;
    profile?: string | null;
    /** `null`: ask (or no, when nobody can be asked). */
    receipts?: boolean | null;
    reportUsage?: boolean | null;
    yes?: boolean;
    noAsk?: boolean;
    force?: boolean;
    /** The directory of LumoAuth's files. Default: `LUMOAUTH_HOME`, else `~/.lumoauth`. */
    home?: string;
}

/** What set-up gives to the enrollment call: the options of `LumoAgent.enroll`. */
export interface SetupEnrollOptions {
    capabilities: Array<Required<EnrollmentCapability>>;
    name?: string;
    host: 'other';
    profile?: string;
    replace: boolean;
    baseUrl?: string;
    orgId?: string;
    customDomain?: string;
    home?: string;
}

export interface SetupHooks {
    /** Takes the place of `LumoAgent.enroll` (tests). */
    enroll?: (options: SetupEnrollOptions) => Promise<GuardAgent> | GuardAgent;
    /** Takes the place of `new Guard({ agent, settings, home })` (tests). */
    makeGuard?: (agent: GuardAgent, settings: GuardSettings) => SetupGuard;
}

/** The `setup` command. Returns the exit code. */
export async function runSetup(args: SetupArgs, console: Console, hooks: SetupHooks = {}): Promise<number> {
    const out = (text = ''): void => console.out(text);
    const ask = console.interactive && !args.yes;

    let baseUrl: string | null = null;
    let organization: string | null = args.org || null;
    const address = args.url || (args.region ? REGIONS[args.region] : null);
    if (address) {
        const [origin, fromUrl] = parseDashboardUrl(address);
        baseUrl = origin;
        organization = organization || fromUrl;
    }
    baseUrl = baseUrl || readEnv('LUMOAUTH_URL') || null;
    organization = organization || readEnv('LUMOAUTH_ORG_ID') || null;
    const customDomain = readEnv('LUMOAUTH_CUSTOM_DOMAIN') || null;
    if (!organization && !customDomain) {
        if (!ask) {
            throw new SetupError(
                'set-up needs your LumoAuth dashboard address: ' + '--url https://app.lumoauth.dev/orgs/<organization>/portal',
            );
        }
        const answer = await console.ask(
            'Your LumoAuth dashboard address (for example https://app.lumoauth.dev/orgs/acme/portal): ',
        );
        [baseUrl, organization] = parseDashboardUrl(answer);
        if (!organization) {
            throw new SetupError('the address names no organization: use a dashboard address with /orgs/<organization>/');
        }
    }

    const presets = contract.presets().presets;
    const names = Object.keys(presets);
    let preset: string | null = args.preset ?? null;
    if (preset === null && ask) {
        out('What may the agent do without asking?');
        names.forEach((name, index) => out(`  ${index + 1}. ${presets[name].sdk.label}`));
        const fallback = names.indexOf(contract.defaultPreset()) + 1;
        const answer = (await console.ask(`Choose 1 to ${names.length} [${fallback}]: `)).trim();
        const chosen = /^[0-9]+$/.test(answer) ? Number(answer) : 0;
        preset = chosen >= 1 && chosen <= names.length ? names[chosen - 1] : names[fallback - 1];
    }
    preset = preset || contract.defaultPreset();
    if (!contract.isPreset(preset)) {
        throw new SetupError(`unknown preset '${preset}': use one of ${names.join(', ')}`);
    }

    let receipts = args.receipts ?? null;
    let usage = args.reportUsage ?? null;
    if (receipts === null) {
        // The developer sets up an agent of their own organization: the record is on unless they say no.
        out(RECORD_SENTENCE);
        receipts = ask ? await console.yesNo('Send these records?', true) : true;
    }
    if (usage === null) {
        usage = ask ? await console.yesNo("Send the model's token counts to LumoAuth, so that token budgets count?", false) : false;
    }

    const settings = withValues(forPreset(preset), {
        approvals: args.approvals || 'auto',
        receipts: Boolean(receipts),
        reportUsage: Boolean(usage),
    });
    out(`Preset:    ${preset}`);
    for (const [risk, effect] of Object.entries(presetEffects(preset)) as Array<[Risk, Effect]>) {
        out(`  ${risk.padEnd(12)}${effect.padEnd(6)} ${contract.tierMeaning(risk)}`);
    }
    out(
        'Approve the agent in your browser. The key stays on this machine; no secret is written to a file ' +
            'that you commit.',
    );

    const request: SetupEnrollOptions = {
        capabilities: enrollmentCapabilities(preset),
        host: 'other',
        replace: Boolean(args.force),
    };
    if (args.name) request.name = args.name;
    if (args.profile) request.profile = args.profile;
    if (baseUrl) request.baseUrl = baseUrl;
    if (organization) request.orgId = organization;
    if (customDomain) request.customDomain = customDomain;
    if (args.home) request.home = args.home;

    let agent: GuardAgent;
    try {
        agent = await (hooks.enroll ?? ((options: SetupEnrollOptions) => LumoAgent.enroll(options)))(request);
    } catch (error) {
        if (error instanceof LumoAuthError) throw new SetupError(error.message);
        throw error;
    }
    let path: string | null;
    try {
        path = storedPaths(agent, args.home)?.json ?? null;
    } catch {
        path = null;
    }
    if (!path) throw new SetupError('the enrollment was not stored');
    saveSettings(settingsPath(path), settings);
    const stored = (agent.enrollment ?? {}) as { agent_id?: unknown };
    out(`Enrolled:  ${typeof stored.agent_id === 'string' ? stored.agent_id : ''}`);
    out(`Stored:    ${path} (the key is next to it, for this user only)`);
    out(
        `Reporting: records of tool calls ${receipts ? 'on' : 'off'}, token counts ${usage ? 'on' : 'off'}. ` +
            `To change them, edit ${settingsPath(path)}, or run set-up again with --no-receipts.`,
    );

    const guard = hooks.makeGuard ? hooks.makeGuard(agent, settings) : new Guard({ agent, settings, home: args.home });
    const ok = await selfTest(guard, console, { askPerson: ask && !args.noAsk });
    out('');
    out('Next: wrap your tool list.');
    out("    import { guardTools } from '@lumoauth/agent/guard';");
    out('    tools = guardTools(tools);');
    return ok ? 0 : 1;
}

// ── The command line ────────────────────────────────────────────────────────

interface Flag {
    /** The member of the parsed result. */
    key: string;
    /** `value`: the flag takes one value. `true` / `false`: the flag sets that value. */
    kind: 'value' | 'true' | 'false';
    choices?: readonly string[];
    help?: string;
    metavar?: string;
}

function setupFlags(): Record<string, Flag> {
    const presetNames = Object.keys(contract.presets().presets).sort();
    return {
        '--url': { key: 'url', kind: 'value', metavar: 'URL', help: 'your LumoAuth dashboard address, for example https://app.lumoauth.dev/orgs/acme/portal' },
        '--region': { key: 'region', kind: 'value', choices: Object.keys(REGIONS).sort(), help: 'use the address of a region with --org' },
        '--org': { key: 'org', kind: 'value', metavar: 'ORG', help: 'the organization, when the address does not name it' },
        '--preset': { key: 'preset', kind: 'value', choices: presetNames, help: `default: ${contract.defaultPreset()}` },
        '--approvals': { key: 'approvals', kind: 'value', choices: ['auto', 'lumoauth', 'host', 'off'], help: 'where a person approves (default: auto)' },
        '--name': { key: 'name', kind: 'value', metavar: 'NAME', help: "the agent's name in LumoAuth" },
        '--profile': { key: 'profile', kind: 'value', metavar: 'PROFILE', help: 'the name of the stored enrollment (default: default)' },
        '--receipts': { key: 'receipts', kind: 'true', help: 'send a record of each tool call (the default)' },
        '--no-receipts': { key: 'receipts', kind: 'false' },
        '--report-usage': { key: 'reportUsage', kind: 'true', help: 'send model token counts' },
        '--no-report-usage': { key: 'reportUsage', kind: 'false' },
        '--yes': { key: 'yes', kind: 'true', help: 'ask nothing: default preset, records of tool calls, no token counts' },
        '--no-ask': { key: 'noAsk', kind: 'true', help: 'the self-test asks nobody' },
        '--force': { key: 'force', kind: 'true', help: 'enroll again and replace the stored enrollment' },
        // Not listed in the help: for a test deployment with its own certificate.
    };
}

const COMMANDS: ReadonlyArray<readonly [string, string]> = [
    ['setup', "enroll this agent by code and store the Guard's settings"],
    ['status', 'show what the Guard has'],
    ['selftest', 'show the three proofs again'],
    ['lock', 'block every tool call until unlock'],
    ['unlock', 'end the lock'],
];

function commandFlags(command: string): Record<string, Flag> {
    if (command === 'setup') return setupFlags();
    const flags: Record<string, Flag> = { '--profile': { key: 'profile', kind: 'value', metavar: 'PROFILE' } };
    if (command === 'status') flags['--json'] = { key: 'json', kind: 'true' };
    if (command === 'selftest') flags['--no-ask'] = { key: 'noAsk', kind: 'true' };
    return flags;
}

function usage(): string {
    const lines = ['usage: lumoauth-guard <command> [options]', '', 'LumoAuth Guard for agents built on a framework.', '', 'commands:'];
    for (const [name, text] of COMMANDS) lines.push(`  ${name.padEnd(10)}${text}`);
    lines.push('', 'options of setup:');
    for (const [name, flag] of Object.entries(setupFlags())) {
        if (!flag.help) continue;
        const value = flag.kind === 'value' ? ` ${flag.choices ? `{${flag.choices.join(',')}}` : flag.metavar}` : '';
        lines.push(`  ${`${name}${value}`.padEnd(38)} ${flag.help}`);
    }
    lines.push('', 'status, selftest, lock and unlock take --profile PROFILE. status takes --json. selftest takes --no-ask.');
    return lines.join('\n');
}

class UsageError extends Error {}

function parseFlags(command: string, argv: readonly string[]): Record<string, unknown> {
    const flags = commandFlags(command);
    const parsed: Record<string, unknown> = {};
    for (let index = 0; index < argv.length; index += 1) {
        const word = argv[index];
        const equals = word.startsWith('--') ? word.indexOf('=') : -1;
        const name = equals === -1 ? word : word.slice(0, equals);
        const flag = Object.prototype.hasOwnProperty.call(flags, name) ? flags[name] : undefined;
        if (flag === undefined) throw new UsageError(`unrecognized arguments: ${word}`);
        if (flag.kind !== 'value') {
            if (equals !== -1) throw new UsageError(`argument ${name}: ignored explicit argument '${word.slice(equals + 1)}'`);
            parsed[flag.key] = flag.kind === 'true';
            continue;
        }
        let value: string;
        if (equals !== -1) {
            value = word.slice(equals + 1);
        } else {
            index += 1;
            if (index >= argv.length || argv[index].startsWith('--')) throw new UsageError(`argument ${name}: expected one argument`);
            value = argv[index];
        }
        if (flag.choices && !flag.choices.includes(value)) {
            throw new UsageError(
                `argument ${name}: invalid choice: '${value}' (choose from ${flag.choices.map((choice) => `'${choice}'`).join(', ')})`,
            );
        }
        parsed[flag.key] = value;
    }
    return parsed;
}

export interface MainOptions {
    console?: Console;
    /** The directory of LumoAuth's files (tests). */
    home?: string;
}

/** The `lumoauth-guard` command. Returns the exit code. */
export async function main(argv: readonly string[] = process.argv.slice(2), options: MainOptions = {}): Promise<number> {
    const console = options.console ?? new Console();
    const command = argv[0];
    if (command === undefined || command === '-h' || command === '--help') {
        console.out(usage());
        return command === undefined ? 2 : 0;
    }
    if (!COMMANDS.some(([name]) => name === command)) {
        console.err(`${usage()}\nlumoauth-guard: error: unknown command '${command}'`);
        return 2;
    }
    let args: Record<string, unknown>;
    try {
        args = parseFlags(command, argv.slice(1));
    } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        console.err(`${usage()}\nlumoauth-guard ${command}: error: ${error.message}`);
        return 2;
    }
    try {
        if (command === 'setup') {
            return await runSetup({ ...(args as SetupArgs), home: options.home }, console);
        }
        const guard = new Guard({ profile: typeof args.profile === 'string' ? args.profile : undefined, home: options.home });
        if (command === 'status') {
            if (args.json === true) {
                const status = await guard.status();
                console.out(JSON.stringify(status, null, 2));
                return status.setUp ? 0 : 1;
            }
            return (await printStatus(guard, console)).setUp ? 0 : 1;
        }
        const path = guard.enrollmentPath;
        if (!path) {
            console.out(`LumoAuth Guard is not set up. Run: ${PROGRAM} setup`);
            return 1;
        }
        if (command === 'selftest') {
            return (await selfTest(guard, console, { askPerson: console.interactive && args.noAsk !== true })) ? 0 : 1;
        }
        if (command === 'lock') {
            closeSync(openSync(lockPath(path), constants.O_WRONLY | constants.O_CREAT, 0o600));
            console.out(`Locked. Every tool call of this agent is blocked on this machine until: ${PROGRAM} unlock`);
            return 0;
        }
        if (command === 'unlock') {
            try {
                unlinkSync(lockPath(path));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
            console.out('Unlocked.');
            return 0;
        }
    } catch (error) {
        if (error instanceof SetupError) {
            console.out(`Set-up stopped: ${error.message}`);
            return 1;
        }
        throw error;
    }
    return 2;
}
