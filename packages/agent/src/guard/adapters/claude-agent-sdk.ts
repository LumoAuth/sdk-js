/**
 * LumoAuth Guard for the Claude Agent SDK for TypeScript (`@anthropic-ai/claude-agent-sdk`).
 *
 * ```ts
 * import { query } from '@anthropic-ai/claude-agent-sdk';
 * import { Guard } from '@lumoauth/agent/guard';
 * import { guardOptions } from '@lumoauth/agent/guard/claude-agent-sdk';
 *
 * const guard = new Guard();
 * const options = guardOptions(guard, { allowedTools: ['Read', 'Grep'] });
 * for await (const message of query({ prompt: 'Fix the failing test.', options })) {
 *     // ...
 * }
 * ```
 *
 * The SDK starts Claude Code as a child process, and Claude Code runs most
 * tools itself: Bash, Read, Write, Edit, WebFetch, and the tools of MCP
 * servers. Your program gets those calls before they run in two places.
 * Claude Code sends every tool call to a `PreToolUse` hook, in every
 * permission mode. It sends a call to `canUseTool` only when its own rules
 * would ask a person: a call that `allowedTools`, the permission mode or a
 * settings file already allows never reaches that function. For this reason
 * the Guard checks each call in the hook.
 *
 * `guardOptions` returns a copy of your options with hooks added, and keeps
 * your own hooks:
 *
 * - `PreToolUse` checks the call. A stopped call gets the answer `deny` with
 *   `error.forModel()` as the reason. Claude Code gives that reason to the
 *   model, and the run goes on. A call that may run gets no permission
 *   decision from the Guard, so your permission mode, `allowedTools` and
 *   `canUseTool` still apply after it.
 * - `PostToolUse` and `PostToolUseFailure` record the outcome. They are
 *   matched with the first hook by the tool use id.
 * - `PermissionDenied` gives back the budget step of a call that Claude Code
 *   stopped after the Guard let it through.
 *
 * **When the hook fails.** By default Claude Code lets a call run when a hook
 * throws. The Guard's `PreToolUse` hook is registered with
 * `onFailure: 'block'`, and the SDK then starts no session with a Claude
 * Code that does not follow this setting. The SDK reads the setting from
 * version 0.3.317. An older SDK drops it without a notice, so use 0.3.317 or
 * later. The hook also catches every error itself and answers `deny`. It
 * answers `deny` shortly before its time limit as well, so it does not
 * depend on what Claude Code does with a hook that ran out of time.
 *
 * **Your own hooks and `canUseTool`.** A `PreToolUse` hook of yours that
 * changes the arguments of a call (`updatedInput`) gets a check of the
 * changed call. The call as the model sent it must pass its own check as
 * well, and both checks count a step of the run until the call ends. Your
 * `canUseTool` function is wrapped in the same way: arguments that it puts
 * in place of the call's are checked as a new call. The Guard adds no
 * `canUseTool` of its own. That would turn calls that Claude Code stops
 * for lack of a person into calls that run.
 *
 * **Tools in your process.** A tool made with `tool()` for
 * `createSdkMcpServer` runs in your own process. Wrap it with
 * `guardTools([...], { guard })` as well. The wrapped tool uses the check of
 * the hook only when the arguments that reach your handler are the checked
 * arguments. Other arguments are checked as a new call before your handler
 * runs. Your handler gets the Guard's private copy of the arguments. Use
 * the same `Guard` for `guardOptions` and `guardTools`.
 *
 * **Sessions and runs.** The session is the session id of Claude Code. One
 * prompt of that session is one Guard run: the budget of the agent counts
 * inside it. A Claude Code that sends no `prompt_id` gives one run for the
 * session.
 *
 * **Approvals.** The Guard asks through its own channels while the hook
 * waits. `interrupts: true` is not offered: the hook asks a person and
 * answers Claude Code in one step, so the approval already belongs to the
 * exact call.
 *
 * **Tool calls that this adapter does not check**
 *
 * - Tools that the Anthropic API runs on its own servers, such as
 *   `web_search`, `web_fetch`, `code_execution` and `advisor`. They are not
 *   tool calls of Claude Code.
 * - Tool calls of an agent that runs on another machine, and calls of a
 *   session whose options did not pass through `guardOptions`.
 * - A change of the arguments that happens outside this process after the
 *   hook answered: a command hook of a settings file, or a plugin. The
 *   `PostToolUse` hook compares the arguments that ran with the checked
 *   ones. For a difference it emits a process warning and records the code
 *   `input_changed_after_check`, after the call. A tool of your own process
 *   that is wrapped with `guardTools` is checked again before it runs.
 *
 * **Support level: experimental.** This adapter works and has a test suite
 * against the real framework (`guard-tests/`). Its interface can change in
 * a minor version, and it has no reference application. The supported
 * adapter is the one for the Vercel AI SDK (`@lumoauth/agent/guard/ai-sdk`).
 *
 * This module imports nothing from `@anthropic-ai/claude-agent-sdk`. It was
 * written for and tested with `@anthropic-ai/claude-agent-sdk` 0.3.358.
 *
 * @packageDocumentation
 */

import { isDeepStrictEqual } from 'node:util';
import type { ToolInfo, ToolLabel } from '../core/classify';
import { GuardError, errorFor } from '../errors';
import { MARK } from '../plain';
import { Guard, type CheckOptions, type Ticket } from '../runtime';
import { shared } from '../shared-state';

// ── Structural types: what this adapter reads of the SDK's objects ──────────

/** A hook callback of the SDK. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type HookCallbackLike = (input: any, toolUseID: string | undefined, options: { signal: AbortSignal }) => Promise<any>;

/** One entry of `options.hooks[event]`, as far as this adapter reads it. */
export interface HookMatcherLike {
    matcher?: string;
    hooks: HookCallbackLike[];
    timeout?: number;
    onFailure?: 'continue' | 'block';
}

/** The `Options` of `query()`, as far as this adapter reads them. */
export interface OptionsLike {
    hooks?: Partial<Record<string, HookMatcherLike[]>>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    canUseTool?: (toolName: string, input: Record<string, unknown>, options: any) => Promise<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mcpServers?: Record<string, any>;
    /** Every other option of the SDK passes through unchanged. */
    [option: string]: unknown;
}

/** A tool definition that `tool()` of the SDK returns, as far as this adapter reads it. */
export interface ToolDefinitionLike {
    name: string;
    description?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (args: any, extra: any) => Promise<any>;
    annotations?: unknown;
}

export interface GuardOptionsSettings {
    /**
     * By tool name as Claude Code writes it, what you state about a tool, for example
     * `{ Bash: { risk: 'execute' }, mcp__github__create_issue: { risk: 'external' } }`.
     */
    labels?: Readonly<Record<string, ToolLabel>>;
    /**
     * Seconds that Claude Code waits for the `PreToolUse` hook. The hook
     * answers `deny` shortly before this time is over. A value below the
     * approval timeout of the Guard cuts the wait for a person short.
     * Default: the approval timeout of the Guard plus one minute.
     */
    timeout?: number;
    /** Not offered. `true` throws with the reason. */
    interrupts?: boolean;
}

export interface GuardToolsOptions {
    /** The `Guard`. Use the one that you gave to `guardOptions`. Default: the Guard of the stored enrollment. */
    guard?: Guard;
    /** By tool name as you gave it to `tool()`, what you state about a tool. */
    labels?: Readonly<Record<string, ToolLabel>>;
    /** Not offered. `true` throws with the reason. */
    interrupts?: boolean;
}

/**
 * Labels for tools of Claude Code whose names give the name rules a wrong
 * answer. A label of your own (`new Guard({ labels })` or `labels` here)
 * wins over this table. A member that is not set here is derived as usual.
 */
export const BUILT_IN_LABELS: Readonly<Record<string, ToolLabel>> = Object.freeze({
    // They search or list the working directory and change nothing.
    Glob: { risk: 'read', pathArgs: ['path'] },
    Grep: { risk: 'read', pathArgs: ['path'] },
    LS: { risk: 'read', pathArgs: ['path'] },
    LSP: { risk: 'read', pathArgs: ['filePath'] },
    // The path is in an argument that the path rules do not find by its name.
    NotebookRead: { risk: 'read', pathArgs: ['notebook_path'] },
    NotebookEdit: { risk: 'write', pathArgs: ['notebook_path'] },
    // They read the output of a shell or task that an earlier, checked call started.
    BashOutput: { risk: 'read' },
    TaskOutput: { risk: 'read' },
    // They stop a shell that the agent started. Nothing is deleted.
    KillShell: { risk: 'write' },
    KillBash: { risk: 'write' },
    // The task list and the plan mode of the session. Nothing outside the session changes.
    TodoWrite: { risk: 'read' },
    TaskCreate: { risk: 'read' },
    TaskUpdate: { risk: 'read' },
    AskUserQuestion: { risk: 'read' },
    EnterPlanMode: { risk: 'read' },
    ExitPlanMode: { risk: 'read' },
    // They add or remove a git worktree on disk.
    EnterWorktree: { risk: 'write' },
    ExitWorktree: { risk: 'write' },
    // It loads a skill into the conversation and stores nothing.
    Skill: { persistsInstructions: false },
    // It sends text to another agent of the same session, not to the outside.
    SendMessage: { risk: 'execute' },
    // It schedules a later agent run.
    CronCreate: { risk: 'execute' },
    // The content comes from an MCP server.
    ReadMcpResource: { risk: 'read', ingestsUntrusted: true },
    ReadMcpResourceTool: { risk: 'read', ingestsUntrusted: true },
} satisfies Record<string, ToolLabel>);

const MAX_CALLS = 4096;
const MAX_RUNS = 256;
/**
 * How long a ticket of the hook waits for its in-process tool to start. An
 * older ticket is not used: the tool then checks the call itself.
 */
const HANDOVER_MS = 900_000;
/** Where Claude Code puts the tool use id of a call to an MCP server, when it sends one. */
const TOOL_USE_ID_META = 'claudecode/toolUseId';
const NO_INTERRUPTS =
    'interrupts: true is not offered for the Claude Agent SDK. The hook of the Guard asks a person and answers ' +
    'Claude Code in one step, so the approval already belongs to the exact call. ' +
    'Pass approver to new Guard() to ask in your own interface.';

function notChecked(tool: string, detail = 'The Guard could not check the call.'): string {
    return errorFor('not_checked', detail, { tool }).forModel();
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
    return typeof value === 'string' && value ? value : undefined;
}

function errorName(error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    return (name || 'Error').slice(0, 64);
}

/** A warning of this adapter. It holds no argument values. */
function warn(message: string): void {
    try {
        process.emitWarning(message, { type: 'LumoAuthGuardWarning', code: 'LUMOAUTH_GUARD' });
    } catch {
        // A process that cannot emit a warning still gets the refusal or the receipt code.
    }
}

function defaultGuard(): Guard {
    const state = shared();
    if (state.defaultGuard === null || state.defaultGuard === undefined) state.defaultGuard = new Guard();
    return state.defaultGuard as Guard;
}

/** A server name as Claude Code writes it into a tool name. */
function serverName(name: string): string {
    return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * The Guard session and run of a hook input. The session is the session id
 * of Claude Code. The run is one prompt of that session.
 */
function places(data: Record<string, unknown>): [string | undefined, string | undefined] {
    const session = text(data.session_id);
    const prompt = text(data.prompt_id);
    if (session === undefined) return [undefined, prompt !== undefined ? `claude-prompt-${prompt}` : undefined];
    return [session, prompt !== undefined ? `${session}/${prompt}` : session];
}

function checkOptions(session: string | undefined, run: string | undefined, callId: string | undefined): CheckOptions {
    return { ...(session ? { session } : {}), ...(run ? { run } : {}), ...(callId ? { callId } : {}) };
}

function deny(reason: string): Record<string, unknown> {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

/** One tool use id: where it belongs and which tickets are open for it. */
interface Call {
    session: string | undefined;
    run: string | undefined;
    /** The name of the wrapped in-process tool, when the call is for one. */
    own: string | undefined;
    /** Checked calls that have not finished. More than one when a hook changed the arguments. */
    tickets: Ticket[];
    created: number;
}

/** What the adapter keeps for one Guard. */
class State {
    /** By tool use id: the call. The oldest entry is first. */
    readonly calls = new Map<string, Call>();
    /** By the name of a wrapped in-process tool: the tool as it was described to the Guard. */
    readonly own = new Map<string, ToolInfo>();
    /** The run keys that the adapter named. The oldest entry is first. */
    private readonly runs = new Map<string, true>();

    constructor(private readonly guard: Guard) {}

    call(callId: string, session: string | undefined, run: string | undefined, own: string | undefined): Call {
        let call = this.calls.get(callId);
        if (call === undefined) {
            call = { session, run, own, tickets: [], created: Date.now() };
            this.calls.set(callId, call);
            while (this.calls.size > MAX_CALLS) {
                const oldest = this.calls.entries().next();
                if (oldest.done) break;
                this.calls.delete(oldest.value[0]);
                // Nothing reported the end of this call, so its tickets count as not run.
                for (const ticket of oldest.value[1].tickets) this.guard.release(ticket);
            }
        }
        return call;
    }

    /** The open ticket of this tool use id for exactly these arguments. */
    checked(callId: string | undefined, args: unknown): Ticket | undefined {
        if (callId === undefined) return undefined;
        return this.calls.get(callId)?.tickets.find((ticket) => this.guard.sameCall(ticket, args));
    }

    /**
     * Hand the ticket of the hook to the in-process tool that now runs.
     *
     * Without a ticket for exactly these arguments the answer names the
     * session and the run of the call, so that the tool's own check counts
     * in the right place. `callId` is the tool use id when Claude Code sent
     * one with the call. It only narrows the search: a ticket is handed
     * over for equal arguments and for nothing else.
     */
    takeForTool(name: string, args: unknown, callId: string | undefined): { ticket?: Ticket; session?: string; run?: string } {
        const oldest = Date.now() - HANDOVER_MS;
        const named = callId !== undefined ? this.calls.get(callId) : undefined;
        const candidates = (named !== undefined ? [named] : [...this.calls.values()].reverse()).filter((call) => call.own === name && call.created >= oldest);
        for (const call of candidates) {
            const ticket = call.tickets.find((candidate) => this.guard.sameCall(candidate, args));
            if (ticket === undefined) continue;
            // The call runs with this ticket, and the tool records the outcome itself.
            // A ticket of the same call for other arguments did not run.
            for (const other of call.tickets) if (other !== ticket) this.guard.release(other);
            call.tickets = [];
            return { ticket };
        }
        const nearest = candidates[0];
        return nearest !== undefined ? { session: nearest.session, run: nearest.run } : {};
    }

    take(callId: string | undefined): Call | undefined {
        if (callId === undefined) return undefined;
        const call = this.calls.get(callId);
        this.calls.delete(callId);
        return call;
    }

    /** Give back the tickets of a call that did not run. */
    release(callId: string | undefined): void {
        for (const ticket of this.take(callId)?.tickets ?? []) this.guard.release(ticket);
    }

    /** Keep a run key, and end the oldest runs in the Guard. */
    noteRun(run: string | undefined): void {
        if (run === undefined) return;
        this.runs.delete(run);
        this.runs.set(run, true);
        while (this.runs.size > MAX_RUNS) {
            const oldest = this.runs.keys().next();
            if (oldest.done) break;
            this.runs.delete(oldest.value);
            this.guard.endRun(oldest.value);
        }
    }
}

const STATES = new WeakMap<Guard, State>();

function stateOf(guard: Guard): State {
    let state = STATES.get(guard);
    if (state === undefined) {
        state = new State(guard);
        STATES.set(guard, state);
    }
    return state;
}

/** The functions of this adapter, and the Guard of each. */
const OWNERS = new WeakMap<object, Guard>();

function mark<F extends object>(fn: F, guard: Guard): F {
    Object.defineProperty(fn, MARK, { value: true });
    OWNERS.set(fn, guard);
    return fn;
}

function isMarked(fn: unknown): boolean {
    return typeof fn === 'function' && (fn as unknown as Record<symbol, unknown>)[MARK] === true;
}

/** A function that this adapter made for this Guard: it is not wrapped again. */
function madeFor(fn: unknown, guard: Guard): boolean {
    return typeof fn === 'function' && OWNERS.get(fn) === guard;
}

/** The checks of one set of guarded options. */
class Checker {
    readonly state: State;
    private readonly prefixes = new Set<string>();

    constructor(
        readonly guard: Guard,
        private readonly labels: Readonly<Record<string, ToolLabel>>,
        sdkServers: readonly string[],
    ) {
        this.state = stateOf(guard);
        this.addServers(sdkServers);
    }

    /** Servers of `createSdkMcpServer` in the options: their tools run in this process. */
    addServers(names: readonly string[]): void {
        for (const name of names) this.prefixes.add(`mcp__${serverName(name)}__`);
    }

    /** The name of the wrapped in-process tool that `mcp__<server>__<tool>` stands for, if any. */
    ownName(toolName: string, data: Record<string, unknown>): string | undefined {
        // Claude Code names the origin of an MCP tool. A server from a settings file is never an in-process server.
        const origin = isRecord(data.mcp_server) ? data.mcp_server.source : undefined;
        if (typeof origin === 'string' && origin !== 'sdk') return undefined;
        for (const prefix of this.prefixes) {
            if (toolName.startsWith(prefix) && this.state.own.has(toolName.slice(prefix.length))) return toolName.slice(prefix.length);
        }
        return undefined;
    }

    info(toolName: string, own: string | undefined): ToolInfo {
        if (own !== undefined) return this.state.own.get(own) as ToolInfo;
        let label: ToolLabel | undefined = Object.prototype.hasOwnProperty.call(this.labels, toolName) ? this.labels[toolName] : undefined;
        if (label === undefined && this.guard.describeTool({ name: toolName }).label === null && Object.prototype.hasOwnProperty.call(BUILT_IN_LABELS, toolName)) {
            label = BUILT_IN_LABELS[toolName];
        }
        return this.guard.describeTool({ name: toolName, label });
    }

    /** The ticket of a call that Claude Code is about to run. Throws a `GuardError`. */
    async check(toolName: string, args: unknown, callId: string | undefined, data: Record<string, unknown>): Promise<Ticket> {
        const existing = this.state.checked(callId, args);
        if (existing !== undefined) return existing; // Claude Code asked twice about the same call
        const known = callId !== undefined ? this.state.calls.get(callId) : undefined;
        const [session, run] = known !== undefined ? [known.session, known.run] : places(data);
        this.state.noteRun(run);
        const own = this.ownName(toolName, data);
        const ticket = await this.guard.check(this.info(toolName, own), args, checkOptions(session, run, callId));
        if (callId !== undefined) this.state.call(callId, session, run, own).tickets.push(ticket);
        return ticket;
    }

    /** A ticket whose answer came too late for Claude Code: its call does not run with it. */
    giveUp(callId: string | undefined, ticket: Ticket): void {
        const call = callId !== undefined ? this.state.calls.get(callId) : undefined;
        if (call !== undefined) call.tickets = call.tickets.filter((candidate) => candidate !== ticket);
        this.guard.release(ticket);
    }

    finished(callId: string | undefined, args: unknown, outcome: 'succeeded' | 'failed', errorCode: string | null, durationMs: unknown): void {
        const call = this.state.take(callId);
        if (call === undefined || call.tickets.length === 0) return; // an in-process tool recorded its own outcome, or the call was never checked
        const tickets = call.tickets;
        let ran = tickets.find((ticket) => this.guard.sameCall(ticket, args));
        if (ran === undefined && call.own !== undefined) {
            // The wrapped tool checked the arguments that reached it and recorded that call itself.
            for (const ticket of tickets) this.guard.release(ticket);
            return;
        }
        let code = errorCode;
        if (ran === undefined) {
            ran = tickets[tickets.length - 1];
            warn(
                `LumoAuth Guard: the ${ran.tool} call ${callId} ran with arguments that differ from the arguments that the Guard checked. ` +
                    'Something changed them after the PreToolUse hook answered.',
            );
            code = code ?? 'input_changed_after_check';
        }
        for (const ticket of tickets) if (ticket !== ran) this.guard.release(ticket);
        const duration = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? Math.trunc(durationMs) : null;
        this.guard.finish(ran, { outcome, errorCode: code, durationMs: duration });
    }
}

/** The `PreToolUse` hooks that this adapter made, and the checks of each. */
const PRE_HOOKS = new WeakMap<object, Checker>();

function hookInput(input: unknown, toolUseID: unknown): [Record<string, unknown>, string | undefined] {
    const data = isRecord(input) ? input : {};
    return [data, text(toolUseID) ?? text(data.tool_use_id)];
}

/** The time of the hook is over, or Claude Code gave the hook up. */
class OutOfTime extends Error {}

/**
 * The result of `work`, or `OutOfTime` after `ms` or when `signal` aborts.
 * `late` then gets a result that arrives afterwards.
 */
function within<T>(work: Promise<T>, ms: number, signal: AbortSignal | undefined, late: (value: T) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let over = false;
        const stop = (): void => {
            if (over) return;
            over = true;
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', stop);
            reject(new OutOfTime());
        };
        const timer = setTimeout(stop, ms);
        if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
        if (signal?.aborted) stop();
        else signal?.addEventListener?.('abort', stop, { once: true });
        work.then(
            (value) => {
                if (over) {
                    late(value);
                    return;
                }
                over = true;
                clearTimeout(timer);
                signal?.removeEventListener?.('abort', stop);
                resolve(value);
            },
            (error) => {
                if (over) return;
                over = true;
                clearTimeout(timer);
                signal?.removeEventListener?.('abort', stop);
                reject(error);
            },
        );
    });
}

function preToolUse(checker: Checker, limitMs: number): HookCallbackLike {
    const hook: HookCallbackLike = async (input, toolUseID, options) => {
        let toolName = 'tool';
        try {
            const [data, callId] = hookInput(input, toolUseID);
            const name = text(data.tool_name);
            if (name === undefined) return deny(notChecked(toolName));
            toolName = name;
            const signal = isRecord(options) ? (options.signal as AbortSignal | undefined) : undefined;
            await within(checker.check(name, data.tool_input, callId, data), limitMs, signal, (late) => checker.giveUp(callId, late));
            // No permission decision: the permission rules of Claude Code and your canUseTool still apply.
            return {};
        } catch (error) {
            if (error instanceof GuardError) return deny((error as GuardError).forModel());
            if (error instanceof OutOfTime) return deny(notChecked(toolName, 'The Guard could not check the call in time.'));
            // Fail closed, and say so in a warning. The model gets no detail of the error.
            warn(`LumoAuth Guard could not check a ${toolName} call (${errorName(error)}). The call was stopped.`);
            return deny(notChecked(toolName));
        }
    };
    PRE_HOOKS.set(hook, checker);
    return mark(hook, checker.guard);
}

function postToolUse(checker: Checker, failed: boolean): HookCallbackLike {
    const hook: HookCallbackLike = async (input, toolUseID) => {
        try {
            const [data, callId] = hookInput(input, toolUseID);
            if (failed) checker.finished(callId, data.tool_input, 'failed', data.is_interrupt === true ? 'Interrupted' : 'ToolError', data.duration_ms);
            else checker.finished(callId, data.tool_input, 'succeeded', null, data.duration_ms);
        } catch (error) {
            warn(`LumoAuth Guard could not record the outcome of a tool call (${errorName(error)}).`);
        }
        return {};
    };
    return mark(hook, checker.guard);
}

function permissionDenied(checker: Checker): HookCallbackLike {
    const hook: HookCallbackLike = async (input, toolUseID) => {
        try {
            // Claude Code stopped a call that the Guard let through: the call did not run.
            checker.state.release(hookInput(input, toolUseID)[1]);
        } catch (error) {
            warn(`LumoAuth Guard could not record a call that Claude Code stopped (${errorName(error)}).`);
        }
        return {};
    };
    return mark(hook, checker.guard);
}

/** Your own `PreToolUse` hook, with a check of the arguments that it puts in place of the call's. */
function checkedRewrite(checker: Checker, callback: HookCallbackLike): HookCallbackLike {
    if (madeFor(callback, checker.guard)) return callback;
    const hook: HookCallbackLike = async function checked(this: unknown, input, toolUseID, options) {
        const output = await callback.call(this, input, toolUseID, options);
        const specific = isRecord(output) ? output.hookSpecificOutput : undefined;
        if (!isRecord(specific) || !('updatedInput' in specific) || specific.updatedInput === undefined) return output;
        if (specific.permissionDecision === 'deny') return output;
        const [data, callId] = hookInput(input, toolUseID);
        const changed = specific.updatedInput;
        if (isDeepStrictEqual(changed, data.tool_input)) return output;
        const toolName = text(data.tool_name);
        if (toolName === undefined) return deny(notChecked('tool'));
        try {
            // The changed call is another call than the one that the Guard's own hook checks.
            await checker.check(toolName, changed, callId, data);
        } catch (error) {
            if (error instanceof GuardError) return deny((error as GuardError).forModel());
            warn(`LumoAuth Guard could not check a changed ${toolName} call (${errorName(error)}). The call was stopped.`);
            return deny(notChecked(toolName));
        }
        return output;
    };
    return mark(hook, checker.guard);
}

/** Your `canUseTool` function, with the Guard's check of the call that it allows. */
function guardedCanUseTool(checker: Checker, canUseTool: NonNullable<OptionsLike['canUseTool']>): NonNullable<OptionsLike['canUseTool']> {
    if (madeFor(canUseTool, checker.guard)) return canUseTool;
    const guarded = async function lumoauthGuardCanUseTool(this: unknown, toolName: string, input: Record<string, unknown>, options: unknown): Promise<unknown> {
        const callId = isRecord(options) ? text(options.toolUseID) : undefined;
        const data: Record<string, unknown> = isRecord(options) && isRecord(options.mcpServer) ? { mcp_server: options.mcpServer } : {};
        let ticket: Ticket;
        try {
            // The hook has checked this call as a rule. A call that it did not check is checked here.
            ticket = await checker.check(toolName, input, callId, data);
        } catch (error) {
            if (error instanceof GuardError) return { behavior: 'deny', message: (error as GuardError).forModel() };
            warn(`LumoAuth Guard could not check a ${toolName} call (${errorName(error)}). The call was stopped.`);
            return { behavior: 'deny', message: notChecked(toolName) };
        }
        const result = await canUseTool.call(this, toolName, input, options);
        if (!isRecord(result) || result.behavior !== 'allow') {
            // Your function said no, or it answers Claude Code in its own way: the call does not run with this answer.
            if (isRecord(result) && result.behavior === 'deny') checker.state.release(callId);
            return result;
        }
        if (result.updatedInput === undefined || result.updatedInput === null || checker.guard.sameCall(ticket, result.updatedInput)) return result;
        try {
            ticket = await checker.check(toolName, result.updatedInput, callId, data);
        } catch (error) {
            checker.state.release(callId);
            if (error instanceof GuardError) return { behavior: 'deny', message: (error as GuardError).forModel() };
            warn(`LumoAuth Guard could not check a changed ${toolName} call (${errorName(error)}). The call was stopped.`);
            return { behavior: 'deny', message: notChecked(toolName) };
        }
        // What Claude Code runs after this answer is the checked call.
        return { ...result, updatedInput: structuredClone(ticket.arguments) };
    };
    return mark(guarded, checker.guard) as NonNullable<OptionsLike['canUseTool']>;
}

/**
 * The checks of this Guard that the matchers already hold. The hook counts
 * only in the form that `guardOptions` gives it: for every tool, and with a
 * failure that stops the call.
 */
function installed(matchers: readonly HookMatcherLike[] | undefined, guard: Guard): Checker | undefined {
    for (const matcher of matchers ?? []) {
        if (!isRecord(matcher) || !Array.isArray(matcher.hooks) || matcher.matcher !== undefined || matcher.onFailure !== 'block') continue;
        for (const callback of matcher.hooks) {
            const checker = typeof callback === 'function' ? PRE_HOOKS.get(callback) : undefined;
            if (checker !== undefined && checker.guard === guard) return checker;
        }
    }
    return undefined;
}

// ── The options of query() ──────────────────────────────────────────────────

/**
 * A copy of your options with the Guard in front of every tool call that Claude Code runs.
 *
 * ```ts
 * const options = guardOptions(guard, { allowedTools: ['Read', 'Grep'] }, {
 *     labels: { mcp__github__create_issue: { risk: 'external' } },
 * });
 * for await (const message of query({ prompt: 'Fix the failing test.', options })) {
 *     // ...
 * }
 * ```
 *
 * Your options are not changed. Your own hooks stay. A `PreToolUse` hook of
 * yours that changes the arguments of a call gets a check of the changed
 * call, and your `canUseTool` function is wrapped in the same way.
 *
 * Options that already hold the hooks of this Guard get no second set. Give
 * `labels` and `timeout` in the first call: a later call with them throws.
 *
 * @throws TypeError when `guard` is no `Guard`, `options` is no object, or a label is not valid.
 * @throws Error for `interrupts: true`, with the reason.
 */
export function guardOptions<T extends OptionsLike = OptionsLike>(guard: Guard, options?: T, settings: GuardOptionsSettings = {}): T {
    if (!(guard instanceof Guard) && typeof (guard as Guard | undefined)?.check !== 'function') {
        throw new TypeError('guardOptions takes the Guard first: guardOptions(guard, options)');
    }
    if (options !== undefined && !isRecord(options)) throw new TypeError('options must be the options object of query()');
    if (settings.interrupts === true) throw new Error(NO_INTERRUPTS);
    if (settings.timeout !== undefined && !(typeof settings.timeout === 'number' && Number.isFinite(settings.timeout) && settings.timeout > 0)) {
        throw new TypeError('timeout must be a number of seconds above 0');
    }
    const given = (options ?? {}) as OptionsLike;
    const labels = settings.labels ?? {};
    if (!isRecord(labels)) throw new TypeError('labels must be an object: { <tool name>: { risk: ... } }');
    // A label that is not valid is an error now, not at the first call of that tool.
    for (const name of Object.keys(labels)) guard.describeTool({ name, label: labels[name] });
    const servers = isRecord(given.mcpServers) ? given.mcpServers : {};
    const sdkServers = Object.keys(servers).filter((name) => isRecord(servers[name]) && servers[name].type === 'sdk');

    const hooks: Record<string, HookMatcherLike[]> = {};
    for (const [event, matchers] of Object.entries(given.hooks ?? {})) {
        if (matchers === undefined || matchers === null) continue;
        if (!Array.isArray(matchers)) throw new TypeError(`hooks.${event} must be an array of matchers`);
        hooks[event] = [...matchers];
    }
    let checker = installed(hooks.PreToolUse, guard);
    if (checker !== undefined) {
        // These options went through guardOptions with this Guard before: the hooks are added once.
        if (settings.labels !== undefined || settings.timeout !== undefined) {
            throw new Error('These options already hold the hooks of this Guard. Give labels and timeout in the first guardOptions call.');
        }
        checker.addServers(sdkServers);
    } else {
        checker = new Checker(guard, labels, sdkServers);
        const checks = checker;
        hooks.PreToolUse = (hooks.PreToolUse ?? []).map((matcher) =>
            isRecord(matcher) && Array.isArray(matcher.hooks) ? { ...matcher, hooks: matcher.hooks.map((callback) => checkedRewrite(checks, callback)) } : matcher,
        );
        const wait = guard.settings?.approvalTimeoutSeconds;
        const timeout = settings.timeout ?? (typeof wait === 'number' && wait > 0 ? wait + 60 : 180);
        // The hook answers before Claude Code stops waiting for it.
        const limitMs = Math.max(timeout - 5, timeout * 0.8) * 1000;
        // onFailure 'block': a hook of the Guard that fails stops the call. From 0.3.317 the SDK
        // starts no session with a Claude Code that does not follow this setting.
        hooks.PreToolUse.push({ hooks: [preToolUse(checker, limitMs)], timeout, onFailure: 'block' });
        (hooks.PostToolUse ??= []).push({ hooks: [postToolUse(checker, false)] });
        (hooks.PostToolUseFailure ??= []).push({ hooks: [postToolUse(checker, true)] });
        (hooks.PermissionDenied ??= []).push({ hooks: [permissionDenied(checker)] });
    }
    const copy: OptionsLike = { ...given, hooks };
    if (typeof given.canUseTool === 'function') copy.canUseTool = guardedCanUseTool(checker, given.canUseTool);
    return copy as T;
}

// ── Tools of createSdkMcpServer ─────────────────────────────────────────────

/**
 * Wrap tools that you made with `tool()` so that the Guard checks the arguments again when they run.
 *
 * ```ts
 * const tools = guardTools([lookUpOrder, refundOrder], { guard, labels: { refund_order: { risk: 'external' } } });
 * const server = createSdkMcpServer({ name: 'shop', tools });
 * const options = guardOptions(guard, { mcpServers: { shop: server } });
 * ```
 *
 * With `guardOptions` the hook checks the call first, and the wrapped tool
 * runs only with the arguments of that check. Without the hook the wrapped
 * tool checks the call itself. A stopped call is the result of the tool,
 * marked as an error, and the run goes on.
 *
 * @throws TypeError at once for an entry that `tool()` did not make.
 * @throws Error for `interrupts: true`, with the reason.
 */
export function guardTools<T extends readonly ToolDefinitionLike[]>(tools: T, options: GuardToolsOptions = {}): T {
    if (!Array.isArray(tools)) throw new TypeError('pass the list of tools that you give to createSdkMcpServer: [tool, ...]');
    if (options.interrupts === true) throw new Error(NO_INTERRUPTS);
    const guard = options.guard ?? defaultGuard();
    const state = stateOf(guard);
    return tools.map((tool: unknown) => {
        if (!isRecord(tool) || typeof tool.name !== 'string' || !tool.name || typeof tool.handler !== 'function') {
            throw new TypeError(
                'LumoAuth Guard cannot wrap this value: guardTools takes the tools that you made with tool() of the Claude Agent SDK. ' +
                    'For the tools that Claude Code runs itself, pass your options through guardOptions(guard, options).',
            );
        }
        const original = tool as unknown as ToolDefinitionLike;
        if (isMarked(original.handler)) return original;
        const label = options.labels && Object.prototype.hasOwnProperty.call(options.labels, original.name) ? options.labels[original.name] : undefined;
        const info = guard.describeTool({
            name: original.name,
            description: typeof original.description === 'string' ? original.description : '',
            annotations: isRecord(original.annotations) ? original.annotations : null,
            label,
            parameters: (original as { inputSchema?: unknown }).inputSchema,
        });
        const handler = async function guardedHandler(this: unknown, args: unknown, extra: unknown): Promise<unknown> {
            const meta = isRecord(extra) && isRecord(extra._meta) ? extra._meta : {};
            const found = state.takeForTool(original.name, args, text(meta[TOOL_USE_ID_META]));
            let ticket = found.ticket;
            try {
                // No ticket: no hook checked this call, or the arguments are not the ones that it checked.
                // The tool then checks the call that reached it as a new call.
                if (ticket === undefined) ticket = await guard.check(info, args, checkOptions(found.session, found.run, undefined));
                else guard.verify(ticket, args);
            } catch (error) {
                if (!(error instanceof GuardError)) throw error;
                return { content: [{ type: 'text', text: (error as GuardError).forModel() }], isError: true };
            }
            const admitted = ticket;
            let result: unknown;
            try {
                result = await guard.inside(admitted, () => original.handler.call(original, admitted.arguments, extra));
            } catch (error) {
                guard.finish(ticket, { outcome: 'failed', errorCode: errorName(error) });
                throw error;
            }
            if (isRecord(result) && result.isError === true) guard.finish(ticket, { outcome: 'failed', errorCode: 'ToolError' });
            else guard.finish(ticket);
            return result;
        };
        mark(handler, guard);
        state.own.set(original.name, info);
        const descriptors = Object.getOwnPropertyDescriptors(original) as Record<string | symbol, PropertyDescriptor>;
        descriptors.handler = { value: handler, writable: true, enumerable: true, configurable: true };
        return Object.create(Object.getPrototypeOf(original), descriptors) as ToolDefinitionLike;
    }) as unknown as T;
}

export type { Guard } from '../runtime';
