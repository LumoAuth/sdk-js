// The Guard: one check outside the model for every tool call (SPEC §11).
//
// Order of one check (`Guard.check`):
//
// 1. classify the call (label, name, description, annotations);
// 2. hard rules (protected paths, commands);
// 3. the decision: lock, set-up, snapshot, capability, taint;
// 4. the run budget (`max_steps`, `timeout_seconds`);
// 5. an approval when the decision asks for one, bound to the digest of the
//    exact call;
// 6. a `Ticket` for the call that may run, or a typed error.
//
// The decision is made on this machine from the capability snapshot. No call
// to LumoAuth is made per tool call, apart from the snapshot refresh.

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { LumoAuthConfigError, readEnv, resolveTraceparent } from '@lumoauth/shared';
import { LumoAgent } from '../agent';
import { enrollmentPaths, type EnrollmentPaths } from '../enrollment';
import {
    APPROVED,
    CallbackApprover,
    Channels,
    EXPIRED,
    LumoAuthApprover,
    REFUSED,
    TerminalApprover,
    UNAVAILABLE,
    isApprover,
    monotonic,
    stderr,
    wait,
    type ApprovalAnswer,
    type ApprovalFunction,
    type ApprovalRequest,
    type ApprovalRequested,
    type Approver,
} from './approvals';
import { BackendRefused, BackendUnavailable, LumoAuthBackend, type Backend, type GuardAgent, type GuardReceipt, type Snapshot } from './backend';
import * as approvalText from './core/approval-text';
import * as budgetRules from './core/budget';
import { ApprovalMeter, type ApprovalLimits, type RunLimits } from './core/budget';
import { argumentsSha256, callCanonical, callSha256 } from './core/canonical';
import { classify, declaredArguments, nameProblem, toolLabel, type Classification, type ToolInfo, type ToolLabel } from './core/classify';
import { isPreset } from './core/contract';
import { REASONS, decide, receiptDecision, type SnapshotView } from './core/decide';
import { currentEnv, type Env } from './core/environment';
import * as hardRules from './core/hard-rules';
import { ApprovalPending, GuardError, errorFor, type StopDecision } from './errors';
import * as hooks from './hooks';
import * as plain from './plain';
import {
    decisionConfig,
    defaultSettings,
    forPreset,
    loadSettings,
    lockPath,
    parseSettings,
    sealsPath,
    settingsPath,
    withValues,
    type GuardSettings,
    type GuardSettingsValues,
} from './settings';
import { flushAtExit, shared, type OuterCall } from './shared-state';

/** How long a failed snapshot refresh waits before the next try, in seconds. */
export const RETRY_SECONDS = 5.0;
export const MAX_RECEIPTS = 1000;
export const FLUSH_AT = 20;
export const FLUSH_SECONDS = 5.0;
/** A pending approval of a paused run can be answered this long, in seconds. */
export const PENDING_SECONDS = 86400;
/** How long a person's "yes, for this session" holds, in seconds (SPEC §11.7). */
export const REMEMBER_SECONDS = 8 * 3600;
/** Above this number of runs, runs without a call for `PENDING_SECONDS` are forgotten. */
export const RUNS_KEPT = 2000;
/** The `type` of the interrupt value and of the resume value. */
export const INTERRUPT_TYPE = 'lumoauth_guard_approval';

export const SETUP_COMMAND = 'npx lumoauth-guard setup';

/** The innermost guarded tool call that is still running in this scope. */
function outerCall(): OuterCall | undefined {
    let outer = shared().scope.getStore()?.outer;
    while (outer !== undefined && (outer.over === true || outer.session === undefined)) outer = outer.parent;
    return outer;
}

function hex(): string {
    return randomUUID().replace(/-/g, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── State kept in memory ────────────────────────────────────────────────────

/** Sessions with a mark and the time of the mark (taint, private data). */
class Marks {
    private readonly marks = new Map<string, number>();
    constructor(private readonly clock: () => number) {}

    mark(key: string): void {
        this.marks.delete(key);
        this.marks.set(key, this.clock());
        if (this.marks.size > 5000) {
            const oldest = [...this.marks.entries()].sort((a, b) => a[1] - b[1]).slice(0, 1000);
            for (const [old] of oldest) this.marks.delete(old);
        }
    }

    has(key: string, windowSeconds: number): boolean {
        const at = this.marks.get(key);
        return at !== undefined && this.clock() - at <= windowSeconds;
    }
}

interface RunState {
    started: number;
    steps: number;
    /** The last time a call of the run was decided. A run that is idle for a day is forgotten. */
    last: number;
}

interface SessionState {
    meter: ApprovalMeter;
    /** One approval request at a time for a session (SPEC §11.7). */
    gate: Promise<void>;
    /** The calls that hold the turn or wait for it. */
    queued: number;
    /**
     * Capabilities that a person allowed for this session (`not_granted` approvals only), with the
     * time of that answer. Kept in memory only, and for at most `REMEMBER_SECONDS`.
     */
    remembered: Map<string, number>;
}

/**
 * One call that may run, exactly as it was decided.
 *
 * An adapter runs the tool with `arguments` (a private copy that nothing
 * else can change), then calls `Guard.finish`.
 */
export interface Ticket {
    readonly id: string;
    readonly tool: string;
    /** The arguments of the call that was decided. Run the tool with these. */
    readonly arguments: Record<string, unknown>;
    readonly callSha256: string;
    /** `allowed` or `approved`. */
    readonly decision: 'allowed' | 'approved';
    readonly reason: string;
    readonly classification: Classification;
    readonly session: string;
    readonly run: string;
    /** The channel that approved, when a person approved. */
    readonly approvedOn: string;
    readonly started: number;
    readonly argumentsSha256: string;
    /** The W3C trace context of the call: every request to LumoAuth for this call carries it. */
    readonly traceparent: string;
    /** The id of LumoAuth's record of the approval that the call ran under, and the task id of that request. */
    readonly actionId: string;
    readonly taskId: string;
}

/** What an adapter hands to the framework for a call that waits for a person (SPEC §11.7). */
export interface ApprovalInterrupt {
    type: typeof INTERRUPT_TYPE;
    /** The framework's id of the tool call. */
    id: string;
    title: string;
    description: string;
    tool: string;
    capability: string;
    risk: string;
    call_sha256: string;
    issued_at: number;
    seal: string;
}

/** The resume value that `approve()` and `deny()` build from an interrupt value. */
export interface ApprovalResume {
    type: typeof INTERRUPT_TYPE;
    approved: boolean;
    remember: boolean;
    id: unknown;
    call_sha256: unknown;
    issued_at: unknown;
    seal: unknown;
}

/**
 * A call that waits for a person while the framework pauses the run.
 *
 * `asInterrupt()` is what an adapter hands to the framework. It holds only
 * text, digests and a seal, so it can be stored in the framework's state.
 */
export class PendingApproval {
    readonly id: string;
    readonly request: ApprovalRequest;
    readonly reason: string;
    readonly tool: string;
    readonly session: string;
    readonly run: string;
    readonly mayRemember: boolean;
    readonly created: number;
    /** Wall-clock time of the request, in seconds since 1970. */
    readonly issuedAt: number;
    /** HMAC of id, digest and time with a key that only this Guard has. */
    readonly seal: string;
    /** How often the framework came back to this call after the request was shown. */
    passes = 0;

    constructor(values: {
        id: string;
        request: ApprovalRequest;
        reason: string;
        tool: string;
        session: string;
        run: string;
        mayRemember: boolean;
        created: number;
        issuedAt: number;
        seal: string;
    }) {
        this.id = values.id;
        this.request = values.request;
        this.reason = values.reason;
        this.tool = values.tool;
        this.session = values.session;
        this.run = values.run;
        this.mayRemember = values.mayRemember;
        this.created = values.created;
        this.issuedAt = values.issuedAt;
        this.seal = values.seal;
    }

    get callSha256(): string {
        return this.request.callSha256;
    }

    asInterrupt(): ApprovalInterrupt {
        return {
            type: INTERRUPT_TYPE,
            id: this.id,
            title: this.request.title,
            description: this.request.description,
            tool: this.tool,
            capability: this.request.capability,
            risk: this.request.risk,
            call_sha256: this.request.callSha256,
            issued_at: this.issuedAt,
            seal: this.seal,
        };
    }
}

function answerFor(interruptValue: unknown, approved: boolean, remember: boolean): ApprovalResume {
    if (!isRecord(interruptValue) || interruptValue.type !== INTERRUPT_TYPE) {
        throw new TypeError('pass the value of a LumoAuth Guard approval interrupt');
    }
    return {
        type: INTERRUPT_TYPE,
        approved,
        remember: Boolean(remember) && approved,
        id: interruptValue.id,
        call_sha256: interruptValue.call_sha256,
        issued_at: interruptValue.issued_at,
        seal: interruptValue.seal,
    };
}

/**
 * The resume value that approves the call of an interrupt.
 *
 * Pass the value that the framework showed for the interrupt (the object of
 * `PendingApproval.asInterrupt()`). The answer carries the digest and the
 * seal of the call that the person saw, so the Guard can check the call at
 * resume even after the process restarted.
 */
export function approve(interruptValue: unknown, options: { remember?: boolean } = {}): ApprovalResume {
    return answerFor(interruptValue, true, options.remember === true);
}

/** The resume value that refuses the call of an interrupt. */
export function deny(interruptValue: unknown): ApprovalResume {
    return answerFor(interruptValue, false, false);
}

/** The options of one check. */
export interface CheckOptions {
    /** The conversation that the call belongs to. Default: the session of `guard.run`, else the run. */
    session?: string;
    /** The run that the call belongs to. Default: the run of `guard.run`. */
    run?: string;
    /** The framework's id of the tool call. */
    callId?: string;
    /**
     * Called when `check` asked a person and the call waits for the answer.
     * With a LumoAuth request it names the page where the agent's owner
     * answers. An error of this function changes nothing for the call.
     */
    onApprovalRequested?: (requested: ApprovalRequested) => void;
}

/** The options of `new Guard()`. Every setting of the settings file may be given too, by its name. */
export interface GuardOptions extends GuardSettingsValues {
    /** A `LumoAgent`. Default: the agent of the stored enrollment (`new LumoAgent()`). */
    agent?: GuardAgent | null;
    /** Settings in the form of the settings file. Default: the settings file of the enrollment. */
    settings?: GuardSettings | Readonly<Record<string, unknown>>;
    /** Your own approval function or `Approver`. It takes the place of the terminal prompt as the host's approval. */
    approver?: Approver | ApprovalFunction;
    /** Labels by tool name: `{ create_refund: { risk: 'external' } }`. */
    labels?: Readonly<Record<string, ToolLabel>>;
    /** Replaces the LumoAuth client (tests). */
    backend?: Backend;
    /** The name of the stored enrollment to load. */
    profile?: string;
    /** The directory of LumoAuth's files. Give the same value that you gave to the agent. */
    home?: string;
    /** The `fetch` for the Guard's own requests. Give the same function that you gave to the agent. */
    fetch?: typeof globalThis.fetch;
    env?: Env;
    /** The time in seconds, from a clock that only moves forward. */
    clock?: () => number;
    /** Wait this many seconds. */
    sleep?: (seconds: number) => Promise<void> | void;
    /** Where the Guard writes its lines for the developer. Default: standard error. */
    notify?: (message: string) => void;
}

const OWN_OPTIONS = ['agent', 'settings', 'approver', 'labels', 'backend', 'profile', 'home', 'fetch', 'env', 'clock', 'sleep', 'notify'];

type Decided =
    | { kind: 'ticket'; ticket: Ticket }
    | { kind: 'ask'; request: ApprovalRequest; reason: string; ticket: Ticket; mayRemember: boolean };

/** What `Guard.status()` returns. */
export interface GuardStatus {
    setUp: boolean;
    locked: boolean;
    agentId: string | null;
    agentStatus: string | null;
    capabilities: string[];
    snapshotAgeSeconds: number | null;
    snapshotProblem: string | null;
    preset: string;
    approvals: string;
    approvalChannel: string;
    blockUngranted: string[];
    refreshSeconds: number;
    offlineGraceSeconds: number;
    receipts: boolean;
    reportUsage: boolean;
    budget: { maxSteps: number | null; timeoutSeconds: number | null; readable: boolean };
    receiptsDropped: number;
    issues: string[];
}

/**
 * The decision point for the tool calls of one agent.
 *
 * ```ts
 * import { Guard } from '@lumoauth/agent/guard';
 *
 * const guard = new Guard();               // loads the enrollment that set-up stored
 * const tools = guard.tools([getWeather, sendEmail, deleteCustomer]);
 * ```
 *
 * The Guard has no timer. Before a decision it reads the agent's permissions
 * again when its copy is older than `refreshSeconds`. An agent that you
 * suspend in LumoAuth has its next tool call blocked at most `refreshSeconds`
 * later (60 seconds by default, 30 at least). An agent that cannot reach
 * LumoAuth at all runs for at most `refreshSeconds + offlineGraceSeconds`
 * (360 seconds by default) on its last copy.
 */
export class Guard implements hooks.OutcomeSource {
    /** The agent of this Guard, or null when a backend was given or nothing is set up. */
    readonly agent: GuardAgent | null;
    readonly settings: GuardSettings;
    readonly channels: Channels;
    /** The file of the stored enrollment. The settings file and the lock file are next to it. Null without a stored enrollment. */
    readonly enrollmentPath: string | null;

    private readonly clock: () => number;
    private readonly notify: (message: string) => void;
    private readonly env: Env | null;
    private readonly backend: Backend | null;
    private readonly setUp: boolean;
    private notSetUpDetail = '';
    private readonly lockFile: string | null;
    private readonly labels = new Map<string, ToolLabel>();
    private readonly limits: ApprovalLimits;
    private readonly sealKey: Buffer;

    private snapshot: Snapshot | null = null;
    private snapshotAt = 0;
    private lastTry: number | null = null;
    private snapshotProblem = '';
    private refreshing: Promise<Snapshot | null> | null = null;
    private readonly tainted: Marks;
    private readonly privateData: Marks;
    private readonly runs = new Map<string, RunState>();
    private readonly sessions = new Map<string, SessionState>();
    private readonly pending = new Map<string, PendingApproval>();
    private usedSeals: string[] = [];
    /** Where used sealed approvals are recorded, so that a stored answer is used once across restarts. */
    private readonly sealDir: string | null;
    private sealsPruned = 0;
    private readonly runTraces = new Map<string, string>();
    /** The trace of the call that a classification was made for, for the report of a stop. */
    private readonly callTraces = new WeakMap<object, string>();
    /** Ids of tickets whose step was given back (`release`), oldest first. */
    private readonly released = new Set<string>();
    private receipts: GuardReceipt[] = [];
    private receiptsDropped = 0;
    private lastFlush: number;
    private announced = false;

    constructor(options: GuardOptions = {}) {
        const clock = options.clock ?? monotonic;
        const sleep = options.sleep ?? wait;
        this.clock = clock;
        this.notify = options.notify ?? stderr;
        this.env = options.env ?? null;

        let agent: GuardAgent | null = options.agent ?? null;
        let backend: Backend | null = options.backend ?? null;
        if (backend === null) {
            if (agent === null) agent = this.loadAgent(options.profile, options.home);
            if (agent !== null) backend = new LumoAuthBackend(agent, { fetch: options.fetch });
        }
        // The settings file and the lock file are next to the stored enrollment.
        const stored = agent !== null ? storedPaths(agent, options.home) : null;
        this.enrollmentPath = stored !== null ? stored.json : null;
        this.agent = agent;
        this.backend = backend;
        this.setUp = backend !== null;

        const overrides: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(options)) {
            if (!OWN_OPTIONS.includes(name) && value !== undefined) overrides[name] = value;
        }
        let resolved: GuardSettings;
        if (isRecord(options.settings)) {
            const given = options.settings as Record<string, unknown>;
            resolved = parseSettings(given, isPreset(given.preset) ? forPreset(given.preset) : undefined);
            if (Array.isArray(given.issues)) {
                const issues = given.issues.filter((issue): issue is string => typeof issue === 'string');
                if (issues.length > 0) resolved = Object.freeze({ ...resolved, issues: Object.freeze([...issues, ...resolved.issues]) });
            }
        } else if (stored !== null) {
            resolved = loadSettings(settingsPath(stored.json));
        } else {
            resolved = defaultSettings();
        }
        if (Object.keys(overrides).length > 0) {
            if (isPreset(overrides.preset) && !('blockUngranted' in overrides)) {
                // A preset given in code brings its own list of blocked tiers.
                overrides.blockUngranted = [...forPreset(overrides.preset).blockUngranted];
            }
            resolved = withValues(resolved, overrides as GuardSettingsValues);
        }
        this.settings = resolved;
        this.lockFile = stored !== null ? lockPath(stored.json) : null;
        this.sealDir = stored !== null ? sealsPath(stored.json) : null;

        for (const [name, raw] of Object.entries(options.labels ?? {})) {
            this.labels.set(name, toolLabel(raw) ?? {});
        }

        let host: Approver;
        if (options.approver === undefined || options.approver === null) host = new TerminalApprover();
        else if (isApprover(options.approver)) host = options.approver;
        else if (typeof options.approver === 'function') host = new CallbackApprover(options.approver);
        else throw new TypeError('approver must be a function or an Approver');
        // No on_behalf_of: the request goes to the agent's own owner (every plan).
        const lumoauth =
            backend !== null
                ? new LumoAuthApprover(backend, { approvalDetails: resolved.approvalDetails, notify: this.notify, sleep, clock })
                : null;
        this.channels = new Channels(resolved.approvals, host, lumoauth);

        this.tainted = new Marks(clock);
        this.privateData = new Marks(clock);
        this.sealKey = makeSealKey(stored);
        this.lastFlush = clock();
        this.limits = budgetRules.approvalLimits();
        if (resolved.receipts && backend !== null) flushAtExit(this);
    }

    // ── Construction helpers ───────────────────────────────────────────────

    /** The agent of the stored enrollment, or null when nothing is set up. */
    private loadAgent(profile: string | undefined, home: string | undefined): GuardAgent | null {
        let agent: LumoAgent;
        try {
            agent = new LumoAgent({ profile, home });
        } catch (error) {
            this.notSetUpDetail = error instanceof Error ? error.message : String(error);
            return null;
        }
        const credential =
            agent.enrollment !== null ||
            Boolean(readEnv('LUMOAUTH_AGENT_CLIENT_SECRET', 'AGENT_CLIENT_SECRET')) ||
            Boolean(readEnv('LUMOAUTH_AGENT_PRIVATE_KEY', 'AGENT_PRIVATE_KEY')) ||
            Boolean(readEnv('LUMOAUTH_AGENT_API_KEY'));
        if (!credential) {
            this.notSetUpDetail = 'no enrollment is stored for this profile on this machine';
            return null;
        }
        return agent;
    }

    private seal(pendingId: string, digest: string, issuedAt: number): string {
        return createHmac('sha256', this.sealKey).update(`${pendingId}\n${digest}\n${issuedAt}`, 'utf8').digest('hex');
    }

    // ── Public helpers ─────────────────────────────────────────────────────

    /** The `ToolInfo` of a tool. A label given here wins over `labels` of the Guard. */
    describeTool(tool: {
        name: string;
        description?: string;
        annotations?: Readonly<Record<string, unknown>> | null;
        label?: ToolLabel | null;
        server?: string | null;
        /** The schema of the arguments, as the framework holds it. The Guard reads only the names in it. */
        parameters?: unknown;
    }): ToolInfo {
        const label = toolLabel(tool.label) ?? this.labels.get(tool.name) ?? null;
        return {
            name: tool.name,
            description: typeof tool.description === 'string' ? tool.description : '',
            annotations: { ...(tool.annotations ?? {}) },
            label,
            server: tool.server ?? null,
            declared: declaredArguments(tool.parameters),
        };
    }

    /**
     * Wrap a list of plain tools in one call. Every tool keeps its name, its
     * description and its other members; only `execute` is replaced.
     *
     * A plain tool is an object `{ name, description, parameters?, execute(args) }`.
     * `labels` maps a tool name to its label:
     * `{ create_refund: { capability: 'refunds:create', risk: 'external' } }`.
     * The tools of a framework have their own function, for example
     * `guardTools` of `@lumoauth/agent/guard/ai-sdk`.
     *
     * @throws TypeError for an entry that has no `execute` function: such a
     *   tool cannot be checked, so the list is refused.
     */
    tools<T extends plain.PlainTool>(tools: readonly T[], options: plain.ToolsOptions = {}): T[] {
        return plain.wrapTools(this, tools, options);
    }

    /**
     * A function that the Guard checks before every call. `fn` takes one
     * object with the arguments of the call.
     *
     * ```ts
     * const refund = guard.tool('create_refund', async ({ orderId }) => { ... }, { label: { risk: 'external' } });
     * await refund({ orderId: 'order_8841' });
     * ```
     */
    tool<A extends Record<string, unknown>, R>(
        name: string,
        fn: (args: A) => R | Promise<R>,
        options: plain.FunctionOptions = {},
    ): plain.GuardedFunction<A, R> {
        return plain.wrapFunction(this, name, fn, options);
    }

    /** How the Guard classifies one call of `tool`. Makes no request. */
    classify(tool: ToolInfo, args?: unknown): Classification {
        return classify(tool, isRecord(args) ? args : {}, this.environment());
    }

    private environment(): Env {
        return this.env ?? currentEnv();
    }

    /**
     * One agent run. The budget (`max_steps`, `timeout_seconds`) counts inside it.
     *
     * `session` names the conversation that the run belongs to: taint and
     * remembered approvals are kept per session. Default: the run.
     *
     * ```ts
     * const answer = await guard.run(() => agent.generate(prompt), { session: conversationId });
     * ```
     */
    async run<T>(fn: (runId: string) => T | Promise<T>, options: { runId?: string; session?: string } = {}): Promise<T> {
        const scope = shared().scope;
        const runKey = options.runId || hex();
        const session = options.session || scope.getStore()?.session || runKey;
        // A block that names its session itself wins over the tool call around it.
        const outer = options.session ? undefined : outerCall();
        if (!this.runs.has(runKey)) this.runs.set(runKey, { started: this.clock(), steps: 0, last: 0 });
        try {
            return await scope.run({ run: runKey, session, outer }, () => fn(runKey));
        } finally {
            if (!options.runId) {
                this.runs.delete(runKey);
                this.runTraces.delete(runKey);
            }
        }
    }

    /**
     * Run the tool of a ticket in `fn`. The calls that the tool makes belong to the session of the
     * ticket, also those of an agent that the tool runs (SPEC §11.11).
     */
    inside<T>(ticket: Ticket, fn: () => T): T {
        const scope = shared().scope;
        return scope.run({ ...scope.getStore(), outer: { session: ticket.session } }, fn);
    }

    /** `inside` for a tool that gives its results one by one: every step of the tool runs in the call. */
    async *insideStream<T>(ticket: Ticket, start: () => AsyncIterable<T>): AsyncGenerator<T, void, undefined> {
        const steps = this.inside(ticket, () => start()[Symbol.asyncIterator]());
        let done = false;
        try {
            for (;;) {
                const step = await this.inside(ticket, () => steps.next()).catch((error: unknown) => {
                    done = true;
                    throw error;
                });
                if (step.done === true) {
                    done = true;
                    return;
                }
                yield step.value;
            }
        } finally {
            // The reader stopped early: the tool gets the chance to clean up.
            if (!done) await this.inside(ticket, () => steps.return?.());
        }
    }

    /**
     * `inside` for a framework that calls one function before the tool and one after it. Call it
     * before the first `await` of the first function. Set `session` on the result when the Guard let
     * the call through, and `over` at the end of the call.
     */
    enter(): OuterCall {
        const scope = shared().scope;
        const outer: OuterCall = { parent: outerCall() };
        try {
            scope.enterWith({ ...scope.getStore(), outer });
        } catch {
            // A JavaScript runtime without `enterWith`: the calls of an inner agent keep their own session.
        }
        return outer;
    }

    /** Remove the counters of a run that an adapter named itself. */
    endRun(runId: string): void {
        this.runs.delete(runId);
        this.runTraces.delete(runId);
    }

    /** Print once, on standard error, where approvals are asked. */
    announce(): void {
        if (this.announced) return;
        this.announced = true;
        if (!this.setUp) {
            this.notify(`LumoAuth Guard is not set up: every tool call is blocked. Run: ${SETUP_COMMAND}`);
            return;
        }
        this.notify(`LumoAuth Guard: approvals are asked with ${this.channels.describe()}.`);
        for (const issue of this.settings.issues) this.notify(`LumoAuth Guard settings: ${issue}.`);
    }

    // ── Snapshot ───────────────────────────────────────────────────────────

    /** Read the snapshot again when it is older than `refreshSeconds` (or `force`). */
    async refresh(force = false): Promise<Snapshot | null> {
        const backend = this.backend;
        if (backend === null) return null;
        const now = this.clock();
        const fresh = this.snapshot !== null && now - this.snapshotAt < this.settings.refreshSeconds;
        const retryTooSoon = this.lastTry !== null && now - this.lastTry < RETRY_SECONDS;
        if (!force && (fresh || (retryTooSoon && this.snapshotProblem !== ''))) return this.snapshot;
        // One request at a time: calls that arrive meanwhile wait for the same answer.
        if (this.refreshing !== null && !force) return this.refreshing;
        const previous = this.refreshing;
        const task = (async (): Promise<Snapshot | null> => {
            if (previous !== null) await previous.catch(() => undefined);
            const start = this.clock();
            if (!force && this.snapshot !== null && start - this.snapshotAt < this.settings.refreshSeconds) return this.snapshot;
            this.lastTry = start;
            let snapshot: Snapshot;
            try {
                snapshot = await backend.snapshot();
            } catch (error) {
                if (error instanceof BackendRefused) {
                    this.snapshot = null;
                    this.snapshotProblem = (error as Error).message;
                    return null;
                }
                if (error instanceof BackendUnavailable) {
                    this.snapshotProblem = (error as Error).message;
                    return this.snapshot;
                }
                throw error;
            }
            this.snapshot = snapshot;
            this.snapshotAt = this.clock();
            this.snapshotProblem = '';
            return snapshot;
        })();
        this.refreshing = task;
        const clear = (): void => {
            if (this.refreshing === task) this.refreshing = null;
        };
        task.then(clear, clear);
        return task;
    }

    private async view(): Promise<[SnapshotView | null, Snapshot | null]> {
        await this.refresh();
        const snapshot = this.snapshot;
        if (snapshot === null) return [null, null];
        const ageSeconds = this.clock() - this.snapshotAt;
        return [{ capabilities: snapshot.capabilities, status: snapshot.status, ageSeconds }, snapshot];
    }

    private locked(): boolean {
        return this.lockFile !== null && existsSync(this.lockFile);
    }

    // ── The check ──────────────────────────────────────────────────────────

    private keys(session: string | undefined, run: string | undefined): [string, string] {
        const scope = shared().scope.getStore();
        const runKey = run || scope?.run || 'process';
        // SPEC §11.11: the agent that a tool runs keeps the session of the outer run, whatever the
        // framework names for it. What the inner agent read counts for the outer one.
        const sessionKey = outerCall()?.session || session || scope?.session || runKey;
        return [sessionKey, runKey];
    }

    private session(key: string): SessionState {
        let state = this.sessions.get(key);
        if (state === undefined) {
            state = { meter: new ApprovalMeter(this.limits), gate: Promise.resolve(), queued: 0, remembered: new Map() };
            this.sessions.set(key, state);
            if (this.sessions.size > 5000) {
                for (const old of [...this.sessions.keys()].slice(0, 1000)) {
                    if (old !== key) this.sessions.delete(old);
                }
            }
        }
        return state;
    }

    private runState(key: string): RunState {
        let state = this.runs.get(key);
        if (state === undefined) {
            state = { started: this.clock(), steps: 0, last: 0 };
            this.runs.set(key, state);
        }
        return state;
    }

    /** Build the error of a stopped call and queue its receipt. */
    private stop(reason: string, cls: Classification, text: string, args: unknown, detail = '', decision?: StopDecision): GuardError {
        const message = `${text}${detail ? `: ${detail}` : ''}.`;
        const error = errorFor(reason, message, { tool: cls.tool, capability: cls.capability, risk: cls.risk, detail, decision });
        this.queueReceipt(cls, error.decision, args, { outcome: 'not_run', errorCode: reason, traceparent: this.callTraces.get(cls) });
        return error;
    }

    /** The trace of a call: the trace of its run, or a trace of its own when no run was named. */
    private trace(runKey: string): string {
        const provider = (this.backend as { agent?: { traceparentProvider?: () => string | undefined | null } } | null)?.agent
            ?.traceparentProvider;
        try {
            if (runKey === 'process') return resolveTraceparent(undefined, provider);
            let value = this.runTraces.get(runKey);
            if (value === undefined) {
                value = resolveTraceparent(undefined, provider);
                this.runTraces.set(runKey, value);
                if (this.runTraces.size > 2 * RUNS_KEPT) {
                    for (const old of [...this.runTraces.keys()].slice(0, RUNS_KEPT)) {
                        if (old !== runKey) this.runTraces.delete(old);
                    }
                }
            }
            return value;
        } catch {
            // A tracing fault never stops a decision.
            return '';
        }
    }

    /** Whether a person allowed this capability for the session, not longer ago than `REMEMBER_SECONDS`. */
    private remembered(sessionKey: string, capability: string): boolean {
        const state = this.session(sessionKey);
        const at = state.remembered.get(capability);
        if (at === undefined) return false;
        if (this.clock() - at > REMEMBER_SECONDS) {
            state.remembered.delete(capability);
            return false;
        }
        return true;
    }

    /**
     * Mark a sealed approval as used. Returns the problem, or '' when this answer is its first use.
     *
     * The mark is kept in this process and, with a stored enrollment, as an
     * empty file next to it. The file is created with "fail if it exists",
     * so two processes on one machine cannot both use one answer, and a
     * stored answer does not work again after a restart. Nothing here awaits.
     */
    private claimSeal(seal: string, bySeal: boolean): string {
        if (bySeal && this.usedSeals.includes(seal)) return 'the approval was already used';
        this.usedSeals.push(seal);
        if (this.usedSeals.length > 10000) this.usedSeals = this.usedSeals.slice(-10000);
        if (this.sealDir === null) return '';
        const name = createHash('sha256').update(seal, 'utf8').digest('hex');
        let made = false;
        try {
            mkdirSync(this.sealDir, { recursive: true, mode: 0o700 });
            made = true;
            closeSync(openSync(join(this.sealDir, name), 'wx', 0o600));
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | null)?.code ?? 'error';
            if (made && code === 'EEXIST') return 'the approval was already used';
            // In the process that asked, the request that waited is the proof, and the mark in memory holds.
            // An answer that has only its seal is not accepted without a mark that outlives the process.
            return bySeal ? `the Guard cannot record the use of the approval (${code})` : '';
        }
        this.pruneSeals();
        return '';
    }

    /** Remove the marks of approvals that are too old to be accepted anyway. At most once an hour. */
    private pruneSeals(): void {
        const now = Date.now() / 1000;
        if (this.sealDir === null || now - this.sealsPruned < 3600) return;
        this.sealsPruned = now;
        try {
            for (const name of readdirSync(this.sealDir)) {
                const path = join(this.sealDir, name);
                if (now - statSync(path).mtimeMs / 1000 > PENDING_SECONDS + 3600) unlinkSync(path);
            }
        } catch {
            // The marks stay: an old mark refuses nothing that would be accepted.
        }
    }

    /** Steps 1 to 4. Returns a ticket or an approval request; throws a stop. */
    private async decideCall(
        tool: ToolInfo,
        rawArgs: unknown,
        session: string | undefined,
        run: string | undefined,
        callId: string | null,
    ): Promise<Decided> {
        this.announce();
        const given = rawArgs === null || rawArgs === undefined ? {} : rawArgs;
        const [sessionKey, runKey] = this.keys(session, run);
        const env = this.environment();
        const settings = this.settings;
        const traceparent = this.trace(runKey);
        /** A classification of this call, known to `stop` by the trace of the call. */
        const traced = <C extends Classification>(made: C): C => {
            this.callTraces.set(made, traceparent);
            return made;
        };

        // Before every other step: a name that LumoAuth cannot authorize is never shortened.
        const badName = nameProblem(tool.name, tool.server);
        if (badName !== null) {
            const named = classify(tool, {}, env);
            // The receipt names no cut name.
            const error = this.stop('tool_name', traced({ ...named, tool: 'unknown' }), budgetRules.REASONS.tool_name, null,
                `${badName}; give the tool a shorter or plainer name`);
            throw errorFor('tool_name', error.message, {
                tool: typeof tool.name === 'string' ? tool.name : '', capability: named.capability, risk: named.risk, detail: error.detail,
            });
        }
        const unbindable = (detail: string): GuardError =>
            this.stop('unbindable', traced(classify(tool, {}, env)), budgetRules.REASONS.unbindable, null, detail);
        if (!isRecord(given)) throw unbindable('the arguments of a tool call must be an object');
        // The call is frozen here: what is decided is what runs.
        let frozen: Record<string, unknown>;
        let digest: string;
        try {
            // A value without a JSON form is refused before the copy is made: a copy
            // would turn an object of a class into a plain object.
            callCanonical(tool.name, given);
            frozen = structuredClone(given);
            digest = callSha256(tool.name, frozen);
        } catch (error) {
            throw unbindable(error instanceof Error ? error.message : String(error));
        }
        // Everything below reads the private copy, never the object that the caller holds.
        const cls = traced(classify(tool, frozen, env));

        const tainted = this.tainted.has(sessionKey, settings.taint.windowSeconds);
        const holdsPrivateData = this.privateData.has(sessionKey, settings.taint.windowSeconds);
        const rule = hardRules.evaluate(cls, frozen, env, { tainted, extraProtected: settings.extraProtectedPaths });
        cls.hardRule = rule.rule;

        // A locked Guard asks LumoAuth nothing: the lock is decided on this machine.
        const [view, snapshot] = this.setUp && !this.locked() ? await this.view() : [null, null];
        const decision = decide({
            capability: cls.capability,
            risk: cls.risk,
            tierCapability: cls.tierCapability,
            egress: cls.egress,
            persistsInstructions: cls.persistsInstructions,
            hardRule: rule.rule,
            locked: this.locked(),
            setUp: this.setUp,
            snapshot: view,
            tainted,
            holdsPrivateData,
            config: decisionConfig(settings),
        });
        if (decision.outcome !== 'allow' && decision.outcome !== 'approve') {
            let detail = '';
            if (decision.reason === 'hard_rule') detail = rule.detail;
            else if (decision.reason === 'not_set_up') detail = `run ${SETUP_COMMAND}`;
            else if (decision.reason === 'snapshot_unavailable' && this.snapshotProblem) {
                detail = 'LumoAuth did not answer, or it refused this agent';
            } else if (decision.reason === 'not_granted') {
                detail = `grant ${cls.capability}${cls.tierCapability ? ` or ${cls.tierCapability}` : ''} to the agent in LumoAuth to allow it`;
            }
            throw this.stop(decision.reason, cls, REASONS[decision.reason], frozen, detail, receiptDecision(decision) as StopDecision);
        }

        // Budget: only a call that would run counts against the run.
        const limits = budgetRules.limitsFromPolicy(snapshot?.budgetPolicy);
        const state = this.runState(runKey);
        const reason = budgetRules.checkRun(limits, state.steps, this.clock() - state.started);
        if (reason !== null) {
            let detail = '';
            if (reason === 'budget_steps') detail = `max_steps is ${limits.maxSteps}`;
            else if (reason === 'budget_timeout') detail = `timeout_seconds is ${limits.timeoutSeconds}`;
            throw this.stop(reason, cls, budgetRules.REASONS[reason], frozen, detail);
        }

        const ticket: Ticket = {
            id: hex(),
            tool: tool.name,
            arguments: frozen,
            callSha256: digest,
            decision: 'allowed',
            reason: decision.reason,
            classification: cls,
            session: sessionKey,
            run: runKey,
            approvedOn: '',
            started: this.clock(),
            argumentsSha256: argumentsSha256(frozen),
            traceparent,
            actionId: '',
            taskId: '',
        };
        if (decision.outcome === 'allow') return { kind: 'ticket', ticket };

        const mayRemember = decision.reason === 'not_granted' && settings.rememberApprovals;
        if (mayRemember && this.remembered(sessionKey, cls.capability)) {
            return { kind: 'ticket', ticket: { ...ticket, decision: 'approved', approvedOn: 'remembered' } };
        }
        const why = REASONS[decision.reason] + (decision.reason === 'hard_rule_approve' && rule.detail ? ` (${rule.detail})` : '');
        const text = approvalText.build({
            tool: tool.name,
            capability: cls.capability,
            risk: cls.risk,
            why,
            args: frozen,
            server: cls.server,
            mcpTool: cls.mcpTool,
            commandArgs: cls.commandNames,
            command: cls.command,
            declared: tool.declared,
            hardRule: decision.reason === 'hard_rule_approve',
        });
        const request: ApprovalRequest = Object.freeze({
            title: text.title,
            description: text.description,
            tool: tool.name,
            capability: cls.capability,
            risk: cls.risk,
            why,
            impact: text.impact,
            argLines: Object.freeze([...text.argLines]),
            callSha256: digest,
            argumentsSha256: ticket.argumentsSha256,
            server: cls.server,
            session: sessionKey,
            callId,
            timeoutSeconds: settings.approvalTimeoutSeconds,
            descriptionWithoutArguments: text.description.split('\n').slice(0, 3).join('\n'),
            traceparent: traceparent || null,
        });
        return { kind: 'ask', request, reason: decision.reason, ticket, mayRemember };
    }

    /** The approval limits of the session (SPEC §11.7). Throws a stop. */
    private mayAsk(sessionKey: string, ticket: Ticket): void {
        const meter = this.session(sessionKey).meter;
        const reason = meter.check(this.clock());
        if (reason === null) {
            meter.requested(this.clock());
            return;
        }
        throw this.stop(reason, ticket.classification, budgetRules.REASONS[reason], ticket.arguments);
    }

    /**
     * Turn a person's answer into a ticket, or throw the stop.
     *
     * `again` decides the same call once more. A caller that waited for the
     * person gives it, because the machine and the agent can change meanwhile.
     */
    private async answered(
        ticket: Ticket,
        answer: ApprovalAnswer,
        mayRemember: boolean,
        asked?: { request: ApprovalRequest; again: () => Promise<Decided> },
    ): Promise<Ticket> {
        const session = this.session(ticket.session);
        const status = isRecord(answer) ? answer.status : UNAVAILABLE;
        if (status === APPROVED || status === REFUSED || status === EXPIRED) {
            session.meter.answered(status === APPROVED, this.clock());
        }
        const cls = ticket.classification;
        const detail = isRecord(answer) && typeof answer.detail === 'string' ? answer.detail : '';
        if (status === APPROVED) {
            let rememberable = mayRemember;
            if (asked !== undefined) {
                // SPEC §11.7: a lock, a suspended agent, a hard rule or the budget stops the call after the
                // wait too. The approval is not redeemed for a call that does not run.
                const now = await asked.again();
                rememberable = mayRemember && now.kind === 'ask' && now.mayRemember;
                if (now.kind === 'ask' && now.reason === 'hard_rule_approve' && now.request.why !== asked.request.why) {
                    throw this.stop('call_changed', cls, budgetRules.REASONS.call_changed, ticket.arguments,
                        'a rule that the person was not shown protects this call now');
                }
            }
            const record: { actionId?: string } = { actionId: typeof answer.actionId === 'string' ? answer.actionId : '' };
            if (answer.token) {
                // A LumoAuth approval is used for this exact call, once.
                const problem = await hooks.redeemApprovedCall(this.backend, answer.token, ticket.callSha256, {
                    traceparent: ticket.traceparent || null,
                    record,
                });
                if (problem) {
                    throw this.stop('call_changed', cls, 'LumoAuth did not release the approval for this call', ticket.arguments, problem);
                }
            }
            if (rememberable && answer.remember === true) session.remembered.set(cls.capability, this.clock());
            return {
                ...ticket,
                decision: 'approved',
                approvedOn: answer.channel || 'host',
                actionId: record.actionId ?? '',
                taskId: typeof answer.taskId === 'string' ? answer.taskId : '',
            };
        }
        if (status === REFUSED) throw this.stop('approval_refused', cls, 'A person refused this call', ticket.arguments, detail);
        if (status === EXPIRED) throw this.stop('approval_expired', cls, 'Nobody approved this call in time', ticket.arguments, detail);
        throw this.stop('approval_unavailable', cls, 'This call needs approval, and no person could be asked', ticket.arguments, detail);
    }

    /** One approval request at a time for a session: the next one waits for its turn. */
    private async inTurn<T>(state: SessionState, work: (waited: boolean) => Promise<T>): Promise<T> {
        const previous = state.gate;
        const waited = state.queued > 0;
        state.queued += 1;
        let release: () => void = () => undefined;
        state.gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await work(waited);
        } finally {
            state.queued -= 1;
            release();
        }
    }

    /**
     * Decide one call, and ask a person when the decision needs one.
     *
     * Returns a `Ticket` when the call may run. Run the tool with
     * `ticket.arguments`, then call `finish`. Throws a `GuardError` when the
     * call must not run.
     */
    async check(tool: ToolInfo, args?: unknown, options: CheckOptions = {}): Promise<Ticket> {
        const callId = options.callId ?? null;
        const first = await this.decideCall(tool, args, options.session, options.run, callId);
        if (first.kind === 'ticket') return this.admit(first.ticket);
        const { session, run, arguments: frozen } = first.ticket;
        /** The decision on the same frozen arguments, as the machine and the agent are now. */
        const again = (): Promise<Decided> => this.decideCall(tool, frozen, session, run, callId);
        return this.inTurn(this.session(session), async (waited) => {
            // Another call of the session was asked about meanwhile: its answer or its result can change this decision.
            const decided = waited ? await again() : first;
            if (decided.kind === 'ticket') return this.admit(decided.ticket);
            const { request, ticket, mayRemember } = decided;
            this.mayAsk(session, ticket);
            let answer: ApprovalAnswer = { status: UNAVAILABLE, detail: 'no approval channel is configured' };
            const onRequested = options.onApprovalRequested;
            for (const approver of this.channels.order()) {
                answer = await approver.ask(request, onRequested ? { mayRemember, onRequested } : { mayRemember });
                if (!isRecord(answer) || answer.status !== UNAVAILABLE) break;
            }
            return this.admit(await this.answered(ticket, answer, mayRemember, { request, again }));
        });
    }

    /** Count the call against its run. The count and the limit test are one step. */
    private admit(ticket: Ticket): Ticket {
        const limits = budgetRules.limitsFromPolicy(this.snapshot?.budgetPolicy);
        const state = this.runState(ticket.run);
        const now = this.clock();
        const reason = budgetRules.checkRun(limits, state.steps, now - state.started);
        if (reason !== null) throw this.stop(reason, ticket.classification, budgetRules.REASONS[reason], ticket.arguments);
        state.steps += 1;
        state.last = now;
        this.forgetIdleRuns(now);
        // The call is released now. Where the tool runs outside this process, finish() may never
        // arrive, so untrusted content and private data count from this moment (and again at finish).
        this.mark(ticket);
        // The reported duration starts here, so that it does not hold the wait for a person.
        return { ...ticket, started: now };
    }

    private mark(ticket: Ticket): void {
        const cls = ticket.classification;
        if (cls.ingestsUntrusted) this.tainted.mark(ticket.session);
        if (!cls.publicResult) this.privateData.mark(ticket.session);
    }

    /** Drop runs without a call for a day, so that a long-lived process does not keep every run. */
    private forgetIdleRuns(now: number): void {
        if (this.runs.size <= RUNS_KEPT) return;
        for (const [key, state] of [...this.runs]) {
            if (now - (state.last || state.started) > PENDING_SECONDS) this.runs.delete(key);
        }
    }

    // ── Two steps, for a framework that pauses the run ─────────────────────

    /**
     * Decide one call without asking. For adapters that pause the run for the person.
     *
     * Returns a `Ticket` when the call may run now. Throws `ApprovalPending`
     * (with `.pending`) when a person must approve: the adapter shows
     * `pending.asInterrupt()` through the framework and calls `resolve` with
     * the answer. Throws a `GuardError` when the call must not run.
     *
     * `callId` names the call in the framework (the tool call id). A
     * framework that runs its code again at resume calls `begin` again with
     * the same `callId`: the same call gets the same pending approval, and a
     * call that changed is refused.
     */
    async begin(tool: ToolInfo, args?: unknown, options: CheckOptions = {}): Promise<Ticket> {
        const decided = await this.decideCall(tool, args, options.session, options.run, options.callId ?? null);
        if (decided.kind === 'ticket') return this.admit(decided.ticket);
        const { request, reason, ticket, mayRemember } = decided;
        if (mayRemember && this.remembered(ticket.session, ticket.classification.capability)) {
            return this.admit({ ...ticket, decision: 'approved', approvedOn: 'remembered' });
        }
        const pendingId = options.callId || ticket.id;
        const existing = this.pending.get(pendingId);
        if (existing !== undefined) {
            if (existing.callSha256 === ticket.callSha256) {
                existing.passes += 1;
                throw new ApprovalPending(existing); // the same call again: one request, not two
            }
            this.pending.delete(pendingId);
            // A person was asked about another call under this id.
            this.session(ticket.session).meter.answered(false, this.clock());
            throw this.stop(
                'call_changed',
                ticket.classification,
                budgetRules.REASONS.call_changed,
                ticket.arguments,
                'the arguments changed while the run waited for approval',
            );
        }
        this.mayAsk(ticket.session, ticket);
        const issuedAt = Math.floor(Date.now() / 1000);
        const pending = new PendingApproval({
            id: pendingId,
            request,
            reason,
            tool: tool.name,
            session: ticket.session,
            run: ticket.run,
            mayRemember,
            created: this.clock(),
            issuedAt,
            seal: this.seal(pendingId, ticket.callSha256, issuedAt),
        });
        const now = this.clock();
        for (const [key, item] of this.pending) {
            if (now - item.created > PENDING_SECONDS) this.pending.delete(key);
        }
        this.pending.set(pendingId, pending);
        throw new ApprovalPending(pending);
    }

    /**
     * The digest that the person saw, and why none can be trusted (one of the two is empty).
     *
     * Two proofs count. The first is the pending approval that this process
     * kept from an earlier pass over the call. The second is the seal in the
     * answer: it shows that this Guard requested approval of that digest.
     * A pending approval that was made in this same pass proves nothing: no
     * person has seen it yet.
     */
    private approvedDigest(answer: unknown, pendingId: string, stored: PendingApproval | undefined, requireDigest = false): [string, string] {
        if (
            requireDigest &&
            answer !== false &&
            !(isRecord(answer) && typeof answer.id === 'string' && typeof answer.call_sha256 === 'string')
        ) {
            return ['', 'the answer does not name the call that it approves; resume with approve(<the interrupt value>)'];
        }
        if (stored !== undefined && stored.passes >= 1) {
            if (isRecord(answer)) {
                // An answer that names a call must name the call that waits here. Otherwise the
                // approval of an earlier request under this id would release a later, different call.
                const namedId = answer.id;
                const namedDigest = answer.call_sha256;
                if (
                    (namedId !== undefined && namedId !== null && namedId !== pendingId) ||
                    (namedDigest !== undefined && namedDigest !== null && namedDigest !== stored.callSha256)
                ) {
                    return ['', 'the answer names another call than the one that waits'];
                }
                const { seal, issued_at: issuedAt } = answer;
                if (seal !== undefined && seal !== null) {
                    // An answer that carries a seal must carry a seal of this Guard for this call.
                    let valid = false;
                    if (typeof seal === 'string' && typeof issuedAt === 'number' && Number.isInteger(issuedAt)) {
                        const expected = Buffer.from(this.seal(pendingId, stored.callSha256, issuedAt), 'utf8');
                        const given = Buffer.from(seal, 'utf8');
                        valid = given.length === expected.length && timingSafeEqual(given, expected);
                    }
                    if (!valid) return ['', 'the answer does not carry a seal of this Guard'];
                }
            }
            return [stored.callSha256, ''];
        }
        if (isRecord(answer)) {
            const { call_sha256: digest, seal, issued_at: issuedAt, id: sealedId } = answer;
            if (
                typeof digest === 'string' &&
                typeof seal === 'string' &&
                typeof issuedAt === 'number' &&
                Number.isInteger(issuedAt) &&
                typeof sealedId === 'string' &&
                sealedId === pendingId
            ) {
                const expected = Buffer.from(this.seal(sealedId, digest, issuedAt), 'utf8');
                const given = Buffer.from(seal, 'utf8');
                if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
                    return ['', 'the answer does not carry a seal of this Guard'];
                }
                if (Date.now() / 1000 - issuedAt > PENDING_SECONDS) return ['', 'the approval request is too old'];
                return [digest, ''];
            }
        }
        return ['', 'the Guard cannot tell which call the person approved; resume with approve(<the interrupt value>) of @lumoauth/agent/guard'];
    }

    /**
     * Finish a paused approval with the person's answer and the call as it is NOW.
     *
     * `answer` is the value that the framework resumed with: `true`, `false`,
     * or the object of `approve()` / `deny()`. `args` are the arguments that
     * the framework is about to run. Their digest must equal the digest that
     * the person saw; a call that changed while the run was paused is refused
     * (`ApprovedCallChanged`). A bare `true` works while the process that
     * asked is still running. After a restart only the object of `approve()`
     * works, because it carries the seal.
     *
     * The whole decision runs again first, so a lock, a suspended agent, a
     * hard rule or the budget still stops the call after an approval. The
     * answer counts also when the call needs no approval any more: a person
     * who was asked and did not approve stops the call, whatever was granted
     * meanwhile.
     */
    async resolve(
        answer: unknown,
        tool: ToolInfo,
        args: unknown,
        /**
         * `requireDigest: true` accepts an approval only as the object of `approve()`, which names
         * the call by id and digest. Use it where the framework does not tie an answer to one tool call id.
         * `returned: true` states that the framework came back to this call, for an adapter that has the
         * answer before it calls `begin` again.
         */
        options: CheckOptions & { channel?: string; requireDigest?: boolean; returned?: boolean } = {},
    ): Promise<Ticket> {
        const pendingId = options.callId || (isRecord(answer) ? String(answer.id || '') : '');
        // Taken out here, before the first await: of two answers for one request only the first has it.
        const stored = this.pending.get(pendingId);
        this.pending.delete(pendingId);
        if (stored !== undefined && options.returned === true) stored.passes += 1;
        const decided: Decided = await this.decideCall(tool, args, options.session || stored?.session, options.run || stored?.run, pendingId);
        // Also when the call needs no approval any more, the answer is read: a refusal stays a refusal.
        const { ticket } = decided;
        const mayRemember = decided.kind === 'ask' && decided.mayRemember;
        const cls = ticket.classification;
        // From here to the mark of the seal nothing awaits, so one answer releases one call.
        let [expected, problem] = this.approvedDigest(answer, pendingId, stored, options.requireDigest === true);
        if (expected && expected === ticket.callSha256) {
            const inProcess = stored !== undefined && stored.passes >= 1;
            let seal: unknown = isRecord(answer) ? answer.seal : undefined;
            // A bare yes or no: the seal of the request that waited here is marked,
            // so that a stored copy of the request cannot be answered again later.
            if (typeof seal !== 'string' && inProcess) seal = stored.seal;
            if (typeof seal === 'string' && seal) {
                // In this process and (with a stored enrollment) after a restart.
                const used = this.claimSeal(seal, !inProcess);
                if (used) [expected, problem] = ['', used];
            }
        }
        if (!expected || expected !== ticket.callSha256) {
            this.session(ticket.session).meter.answered(false, this.clock());
            throw this.stop(
                'call_changed',
                cls,
                budgetRules.REASONS.call_changed,
                ticket.arguments,
                problem || 'the arguments changed while the run waited for approval',
            );
        }
        let approved: unknown = answer;
        let remember = false;
        if (isRecord(answer)) {
            approved = answer.approved;
            remember = Boolean(answer.remember);
        }
        const status = approved === true ? APPROVED : approved === false ? REFUSED : EXPIRED;
        const given: ApprovalAnswer = { status, detail: '', channel: options.channel ?? 'interrupt', remember };
        // The call was decided again above. A rule that the person was not shown stops it.
        const asked = stored && { request: stored.request, again: () => Promise.resolve(decided) };
        return this.admit(await this.answered(ticket, given, mayRemember, asked));
    }

    // ── After the call ─────────────────────────────────────────────────────

    /** Throw `ApprovedCallChanged` unless `args` are the arguments of the ticket. */
    verify(ticket: Ticket, args: unknown): void {
        let same: boolean;
        try {
            same = callSha256(ticket.tool, args === null || args === undefined ? {} : args) === ticket.callSha256;
        } catch {
            same = false;
        }
        if (!same) throw this.stop('call_changed', ticket.classification, budgetRules.REASONS.call_changed, ticket.arguments);
    }

    /** True when `args` are the arguments of the ticket. Records nothing and throws nothing. */
    sameCall(ticket: Ticket, args: unknown): boolean {
        try {
            return callSha256(ticket.tool, args === null || args === undefined ? {} : args) === ticket.callSha256;
        } catch {
            return false;
        }
    }

    /**
     * Give back the budget step of a ticket whose call did not run, and record `not_run`.
     *
     * For an adapter whose framework stopped the call after the Guard let
     * it through (a guardrail, the framework's own permission step, a pause
     * that was given up). Each ticket is released at most once. The marks
     * for untrusted content and private data stay.
     */
    release(ticket: Ticket): void {
        if (this.released.has(ticket.id)) return;
        this.released.add(ticket.id);
        while (this.released.size > RUNS_KEPT) {
            const oldest = this.released.values().next();
            if (oldest.done) break;
            this.released.delete(oldest.value);
        }
        const state = this.runs.get(ticket.run);
        if (state !== undefined && state.steps > 0) state.steps -= 1;
        this.queueReceipt(ticket.classification, ticket.decision, ticket.arguments, {
            outcome: 'not_run',
            traceparent: ticket.traceparent,
            actionId: ticket.actionId,
            taskId: ticket.taskId,
        });
    }

    /** Record that the call of a ticket ran: taint marks and, when receipts are on, the receipt. */
    finish(ticket: Ticket, details: { outcome?: 'succeeded' | 'failed'; durationMs?: number | null; errorCode?: string | null } = {}): void {
        this.mark(ticket);
        let durationMs = details.durationMs ?? null;
        if (durationMs === null && ticket.started) durationMs = Math.trunc(Math.max(this.clock() - ticket.started, 0) * 1000);
        this.queueReceipt(ticket.classification, ticket.decision, ticket.arguments, {
            outcome: details.outcome ?? 'succeeded',
            durationMs,
            errorCode: details.errorCode ?? null,
            traceparent: ticket.traceparent,
            actionId: ticket.actionId,
            taskId: ticket.taskId,
        });
    }

    /** Check, run `fn(ticket.arguments)` and finish. Throws `GuardError` for a stop. */
    async call<R>(tool: ToolInfo, fn: (args: Record<string, unknown>) => R | Promise<R>, args?: unknown, options: CheckOptions = {}): Promise<R> {
        const ticket = await this.check(tool, args, options);
        let result: R;
        try {
            result = await fn(ticket.arguments);
        } catch (error) {
            this.finish(ticket, { outcome: 'failed', errorCode: errorCode(error) });
            throw error;
        }
        this.finish(ticket);
        return result;
    }

    // ── Receipts and usage (both opt-in) ───────────────────────────────────

    /** @internal Whether the Guard reports decided calls to LumoAuth. */
    get receiptsOn(): boolean {
        return this.settings.receipts && this.backend !== null;
    }

    /** @internal Queue the report of one decided call. Sends nothing unless `receipts` is on. */
    queueReceipt(
        cls: Classification,
        decision: string,
        args: unknown,
        details: Omit<hooks.OutcomeDetails, 'decision' | 'args'> = {},
    ): void {
        const receipt = hooks.reportOutcome(this, cls, { ...details, decision, args });
        if (receipt === null) return;
        this.receipts.push(receipt);
        this.trimReceipts();
        const due = this.receipts.length >= FLUSH_AT || this.clock() - this.lastFlush >= FLUSH_SECONDS;
        if (due) void this.flush().catch(() => undefined);
    }

    private trimReceipts(): void {
        while (this.receipts.length > MAX_RECEIPTS) {
            this.receipts.shift();
            this.receiptsDropped += 1;
        }
    }

    /** @internal How many receipts wait to be sent. */
    pendingReceipts(): number {
        return this.receipts.length;
    }

    /** Send the queued receipts now. Returns how many LumoAuth recorded. */
    async flush(): Promise<number> {
        if (!this.settings.receipts || this.backend === null) {
            this.receipts = [];
            return 0;
        }
        const batch = this.receipts;
        this.receipts = [];
        this.lastFlush = this.clock();
        if (batch.length === 0) return 0;
        try {
            return await this.backend.sendReceipts(batch);
        } catch (error) {
            if (error instanceof BackendUnavailable) {
                // Keep them for the next flush.
                this.receipts = [...batch, ...this.receipts];
                this.trimReceipts();
            }
            return 0;
        }
    }

    /** Send a model token count, only when `reportUsage` is on. Returns whether it was sent. */
    async reportUsage(tokens: number): Promise<boolean> {
        if (!this.settings.reportUsage || this.backend === null || !Number.isInteger(tokens) || tokens <= 0) return false;
        try {
            await this.backend.sendUsage(tokens);
        } catch {
            return false;
        }
        return true;
    }

    /** Send what is queued. The Guard also does this when the process has nothing else left to do. */
    async close(): Promise<void> {
        try {
            await this.flush();
        } catch {
            // Nothing more can be done at the end.
        }
    }

    // ── Status ─────────────────────────────────────────────────────────────

    /** What the Guard has right now. Makes one snapshot request when the snapshot is old. */
    async status(): Promise<GuardStatus> {
        const [view, snapshot] = this.setUp ? await this.view() : [null, null];
        const limits: RunLimits = budgetRules.limitsFromPolicy(snapshot?.budgetPolicy);
        return {
            setUp: this.setUp,
            locked: this.locked(),
            agentId: snapshot ? (snapshot.agentId ?? '') : null,
            agentStatus: snapshot ? snapshot.status : null,
            capabilities: snapshot ? [...snapshot.capabilities] : [],
            snapshotAgeSeconds: view ? Math.round(view.ageSeconds * 10) / 10 : null,
            snapshotProblem: this.snapshotProblem || null,
            preset: this.settings.preset,
            approvals: this.settings.approvals,
            approvalChannel: this.channels.describe(),
            blockUngranted: [...this.settings.blockUngranted],
            refreshSeconds: this.settings.refreshSeconds,
            offlineGraceSeconds: this.settings.offlineGraceSeconds,
            receipts: this.settings.receipts,
            reportUsage: this.settings.reportUsage,
            budget: { maxSteps: limits.maxSteps, timeoutSeconds: limits.timeoutSeconds, readable: limits.readable },
            receiptsDropped: this.receiptsDropped,
            issues: [...this.settings.issues],
        };
    }

    /** Why the Guard is not set up, when it is not. */
    get notSetUpReason(): string {
        return this.setUp ? '' : this.notSetUpDetail;
    }

    /** The portal page that lists this agent's audit entries, when it is known. */
    auditUrl(): string | null {
        return this.backend !== null ? this.backend.auditUrl() : null;
    }
}

/** A short code for a failed call: the name of the error class, never its message. */
export function errorCode(error: unknown): string {
    const name = error instanceof Error ? error.name || error.constructor?.name : '';
    return (typeof name === 'string' && name ? name : 'Error').slice(0, 64);
}

/** Where the enrollment of an agent is stored, or null for an agent with another credential. */
export function storedPaths(agent: GuardAgent, home: string | undefined): EnrollmentPaths | null {
    const record = agent.enrollment;
    if (typeof record !== 'object' || record === null || typeof record.base_url !== 'string') return null;
    const paths = enrollmentPaths(
        {
            baseUrl: record.base_url,
            orgId: typeof record.org_id === 'string' ? record.org_id : null,
            customDomain: typeof record.custom_domain === 'string' ? record.custom_domain : null,
        },
        { profile: typeof record.profile === 'string' ? record.profile : undefined, home },
    );
    if (!existsSync(paths.json)) {
        // The lock file is next to the enrollment. A Guard that looks in another
        // directory would never see the lock, so it does not start.
        throw new LumoAuthConfigError(
            `LumoAuth Guard cannot find the stored enrollment of this agent at ${paths.json}. ` +
                'Give the Guard the same `home` that you gave to the agent.',
        );
    }
    return paths;
}

/**
 * The key of the pending-approval seal: from the agent's key file, so it outlives a restart.
 *
 * Without a stored enrollment the key is random for this process, and an
 * approval that was requested before a restart cannot be used.
 */
function makeSealKey(stored: EnrollmentPaths | null): Buffer {
    if (stored !== null) {
        try {
            return createHmac('sha256', readFileSync(stored.key)).update('lumoauth-guard/pending-approval/v1', 'utf8').digest();
        } catch {
            // No readable key file: a key for this process only.
        }
    }
    return randomBytes(32);
}
