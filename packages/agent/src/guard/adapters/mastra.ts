/**
 * LumoAuth Guard for Mastra (`@mastra/core`).
 *
 * ```ts
 * import { Agent } from '@mastra/core/agent';
 * import { guardTools } from '@lumoauth/agent/guard/mastra';
 *
 * const agent = new Agent({ id: 'support', name: 'Support', instructions, model, tools: guardTools({ getWeather, sendEmail, deleteCustomer }) });
 * ```
 *
 * `guardTools` takes the object that you give to an agent as `tools`, and
 * returns an object of the same shape. In each tool only `execute` is
 * replaced: the Guard checks the call first, and the tool's own `execute` runs
 * only for a call that may run, with a private copy of the input that the
 * Guard checked. The id, the description, the schemas and every other member
 * stay as they were. A wrapped tool is also checked when a workflow step, an
 * HTTP route of Mastra or your own code calls `execute`.
 *
 * `guardHooks` returns the `hooks` of an agent. Mastra calls these hooks for
 * every tool that the agent runs, also for tools that `guardTools` never got:
 *
 * ```ts
 * import { guardHooks } from '@lumoauth/agent/guard/mastra';
 *
 * const agent = new Agent({ id: 'support', name: 'Support', instructions, model, tools, hooks: guardHooks({ tools }) });
 * ```
 *
 * A call that must not run throws inside the tool call. Mastra reports the
 * error to the model as a failed tool call, and the run goes on. Mastra gives
 * the model the `message` of the error, so the error that is thrown has
 * `error.forModel()` as its message. It is still a `GuardError` with the
 * reason, the tool and the capability. Mastra changes the error before your
 * code reads it in a `tool-error` part of the stream. For a tool of
 * `guardTools` the `GuardError` is `error.cause`. For a call that
 * `guardHooks` stopped, Mastra copies the error: read `error.name`,
 * `error.reason` and `error.code`.
 *
 * **Approvals.** By default the Guard asks through its own channels and
 * waits. With `guardHooks({ interrupts: true })` a call that needs a person
 * suspends the run of Mastra, as a tool does with `suspend()`. The suspend
 * payload is the Guard's own request. Resume with the answer for that payload
 * and with the id of the tool call:
 *
 * ```ts
 * import { approve } from '@lumoauth/agent/guard/mastra';
 *
 * const paused = await agent.generate(prompt);                 // paused.finishReason === 'suspended'
 * const { toolCallId, suspendPayload } = paused.suspendPayload;
 * await agent.resumeGenerate(approve(suspendPayload), { runId: paused.runId, toolCallId });
 * ```
 *
 * At resume Mastra reads the arguments of the call from the stored snapshot
 * of the run. The Guard decides the call again and compares it with the call
 * of the request: a call that changed does not run. An answer releases a call
 * only when it is the object of `approve(payload)` or `deny(payload)` and
 * names the id and the digest of the call that is about to run. `true`,
 * `{ approved: true }` (what `approveToolCall` sends) and every other value
 * release nothing. The reasons are in the source of Mastra: a resume without
 * `toolCallId` gives the same answer to every suspended call of the step, and
 * Mastra takes `resumeData` from the arguments that the model wrote before it
 * takes the answer of the application. So this adapter reads an answer only
 * in a pass that Mastra marks as the resume of a suspension of this adapter.
 * In every other pass a call that needs a person is asked through the
 * Guard's own channels. The same holds for a tool with a `resumeSchema` and
 * for a sub-agent or a workflow: such a call does not suspend the run.
 *
 * `guardTools` has no `interrupts` option. On the first pass Mastra gives a
 * tool the arguments after it validated them (with the defaults of the
 * schema), and at resume the arguments as they are stored. A wrapped tool
 * cannot compare the two. The hooks get the stored form both times. For the
 * same reason the Guard can ask a person twice about a tool of `guardTools`
 * that suspends the run itself: once before the tool, and once at its resume.
 *
 * **Resume data from the model.** Mastra removes a member `resumeData` from
 * the arguments of the model and gives it to the tool as resume data. When no
 * suspension asked for that data, the Guard decides it together with the
 * arguments, so a person sees it in the request.
 *
 * **Session and run.** The session is the thread of Mastra's memory
 * (`threadId`). The run is the `runId` of the agent run, which a resume
 * keeps. Mastra gives a hook no run id, so with `guardHooks` state the run
 * with the `run` option, or mark it with `guard.run(...)`; otherwise the
 * process is one run.
 *
 * **Tool calls that this adapter does not check**
 *
 * With `guardTools`:
 *
 * - A tool that was not in the object that you gave to `guardTools`: the
 *   tools of Mastra's memory and workspace, the sub-agents and workflows
 *   that an agent calls as tools, `toolsets` and `clientTools` of one
 *   request, and tools that a processor adds. `guardHooks` checks these.
 * - A tool without `execute`. Mastra does not run such a tool: your client
 *   runs it, or the model provider does. `guardTools` throws for such a
 *   tool unless you name it in `allowWithoutExecute`.
 * - The functions `requireApproval` and `beforeApproval` and the callbacks
 *   `onInputStart`, `onInputDelta` and `onInputAvailable` of a tool. Mastra
 *   calls them with the model's input before `execute`.
 *
 * With `guardHooks`:
 *
 * - A tool that runs outside an agent: in a workflow step, through an HTTP
 *   route of Mastra, through Mastra's MCP server or in your own code. Wrap
 *   such a tool with `guardTools`.
 * - A tool that the model provider runs on its own servers, and a tool
 *   without `execute`.
 * - The tool calls inside a sub-agent. The hook checks the one call that
 *   starts the sub-agent. Give the sub-agent its own hooks. Its calls then
 *   belong to the session of the outer agent. When you call these hooks from
 *   hooks of your own, call `beforeToolCall` before your first `await`.
 * - Without the `tools` option the hook has only the name of a tool. It
 *   cannot tell that a tool comes from an MCP server, so give `tools`, or
 *   wrap MCP tools with `guardTools`.
 *
 * **Support level: experimental.** This adapter works and has a test suite
 * against the real framework (`guard-tests/`). Its interface can change in
 * a minor version, and it has no reference application. The supported
 * adapter is the one for the Vercel AI SDK (`@lumoauth/agent/guard/ai-sdk`).
 *
 * This module imports nothing from `@mastra/core`. It was written for and
 * tested with `@mastra/core` 1.91.0, with the agent loop of `generate` and
 * `stream`. The durable agent was not tested.
 *
 * @packageDocumentation
 */

import type { ToolInfo, ToolLabel } from '../core/classify';
import { ApprovalPending, GuardError, errorFor } from '../errors';
import { MARK } from '../plain';
import { Guard, INTERRUPT_TYPE, approve, deny, type CheckOptions, type PendingApproval, type Ticket } from '../runtime';
import { shared, type OuterCall } from '../shared-state';

/** What Mastra gives to a tool or to a hook about one call, as far as this adapter reads it. */
export interface ToolCall {
    /** The name that the model used for the tool. */
    toolName: string;
    /** Mastra's id of the tool call. */
    toolCallId?: string;
    /** The thread of Mastra's memory. */
    threadId?: string;
    /** The resource (the user) of Mastra's memory. */
    resourceId?: string;
    /** The id of the agent run or of the workflow run. A hook gets none. */
    runId?: string;
    /** The request context of the run. */
    requestContext?: unknown;
}

interface CommonOptions {
    /** The `Guard`. Default: the Guard of the stored enrollment. */
    guard?: Guard;
    /** By tool name, what you state about a tool. A label wins over what the Guard reads from the name. */
    labels?: Readonly<Record<string, ToolLabel>>;
    /** The MCP server that the tools come from, for tools that do not name one. Tools of `@mastra/mcp` name their server themselves. */
    server?: string;
    /**
     * `'throw'` (default) throws the stop of a call that must not run;
     * Mastra reports it to the model as a failed tool call. `'return'`
     * returns `error.forModel()` as the result of the tool.
     */
    onBlock?: 'throw' | 'return';
    /** The conversation that a call belongs to. Default: the thread of Mastra's memory. */
    session?: (call: ToolCall) => string | undefined;
    /** The run that a call belongs to. Default: the `runId` that Mastra gives to the tool. */
    run?: (call: ToolCall) => string | undefined;
}

export interface GuardToolsOptions extends CommonOptions {
    /**
     * The names of tools without `execute` that are returned unchanged, or
     * `true` for all of them. The Guard does not check the calls of such a
     * tool. Without this option a tool without `execute` is refused.
     */
    allowWithoutExecute?: boolean | readonly string[];
}

export interface GuardHooksOptions extends CommonOptions {
    /**
     * The tools of the agent, as you give them to the agent. The Guard
     * reads the description, the MCP annotations and the MCP server of a
     * tool from this object. Without it the hook has only the name of a
     * tool, and the facts that `guardTools` recorded for that name.
     */
    tools?: Readonly<Record<string, unknown>>;
    /**
     * Suspend the run of Mastra for a person, in place of an approval that
     * the Guard collects itself. Resume with `approve(payload)` or
     * `deny(payload)` and the `toolCallId`. The Mastra instance needs a
     * storage provider, as for every suspended run.
     */
    interrupts?: boolean;
}

/** What Mastra gives to a hook. */
export interface HookCall {
    toolName: string;
    input: unknown;
    context: unknown;
    metadata?: Record<string, unknown>;
    output?: unknown;
    error?: unknown;
}

/** The `hooks` of a Mastra agent. */
export interface GuardHooks {
    beforeToolCall(call: HookCall): Promise<void | { proceed: false; output: unknown }>;
    afterToolCall(call: HookCall): void;
}

type Execute = (input: unknown, context?: unknown, ...rest: unknown[]) => unknown;
type Suspend = (payload: unknown, options?: unknown) => unknown;

/** What the adapter needs from the context of one call. */
interface Facts {
    call: ToolCall;
    /** The object that holds `suspend`, `resumeData` and `suspendPayload`. */
    holder: Record<string, unknown> | undefined;
    /** The list of messages that Mastra made for this call. */
    messages: object | undefined;
}

interface State {
    /** By tool name: the facts that `guardTools` stated to this Guard. */
    infos: Map<string, ToolInfo>;
    /** The names of tools with a `resumeSchema`, as `guardTools` saw them. */
    ownResume: Set<string>;
    /**
     * The calls that a hook decided and that are running now: by the list of
     * messages that Mastra made for the call, then by tool call id. Mastra
     * gives the same list to the hook and to the tool. A tool call id alone
     * would not do: two runs can use the same id.
     */
    decided: WeakMap<object, Map<string, ToolInfo>>;
    /** The tickets of calls whose tool suspended the run itself. */
    inner: Bounded<Ticket>;
}

interface Open {
    ticket: Ticket;
    info: ToolInfo;
    key: string | undefined;
    toolCallId: string | undefined;
    messages: object | undefined;
    watch: { suspended: boolean };
}

const MAX_KEPT = 1000;
const PAUSED = Symbol('paused');
/** MCP tool annotations that the Guard reads. */
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
/** The tools that Mastra makes of sub-agents and workflows. Mastra changes their arguments at resume. */
const DELEGATES = /^(agent|workflow)-/;

const CHANGED = 'The call is not the call that was approved';
const NO_PROOF =
    'the Guard cannot tell which call the person approved; resume with approve(<the suspend payload>) of @lumoauth/agent/guard/mastra and the toolCallId';

const STATES = new WeakMap<object, State>();

function defaultGuard(): Guard {
    const state = shared();
    if (state.defaultGuard === null || state.defaultGuard === undefined) state.defaultGuard = new Guard();
    return state.defaultGuard as Guard;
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

/** A map that keeps the newest entries only. */
class Bounded<V> {
    private readonly entries = new Map<string, V>();

    constructor(private readonly dropped?: (value: V) => void) {}

    set(key: string, value: V): void {
        const before = this.entries.get(key);
        if (before !== undefined && before !== value) this.dropped?.(before);
        this.entries.delete(key);
        this.entries.set(key, value);
        if (this.entries.size > MAX_KEPT) {
            const oldest = this.entries.entries().next();
            if (!oldest.done) {
                this.entries.delete(oldest.value[0]);
                this.dropped?.(oldest.value[1]);
            }
        }
    }

    take(key: string): V | undefined {
        const value = this.entries.get(key);
        this.entries.delete(key);
        return value;
    }
}

function stateOf(guard: Guard): State {
    let state = STATES.get(guard);
    if (state === undefined) {
        state = {
            infos: new Map(),
            ownResume: new Set(),
            decided: new WeakMap(),
            // A kept ticket that no later pass used: its budget step goes back.
            inner: new Bounded<Ticket>((ticket) => guard.release(ticket)),
        };
        STATES.set(guard, state);
    }
    return state;
}

function onBlockOf(options: CommonOptions): 'throw' | 'return' {
    const value = options.onBlock ?? 'throw';
    if (value !== 'throw' && value !== 'return') throw new TypeError('onBlock must be "throw" or "return"');
    return value;
}

// ── The tool, as the Guard sees it ──────────────────────────────────────────

/** The `ToolInfo` of a Mastra tool. `tool` is undefined when the adapter has only the name. */
function toolInfo(guard: Guard, name: string, tool: unknown, label: ToolLabel | undefined, server: string | undefined): ToolInfo {
    const source = isRecord(tool) ? tool : {};
    // `@mastra/mcp` states the server of a tool in `mcpMetadata` and names the tool `<server>_<tool>`.
    const metadata = isRecord(source.mcpMetadata) ? source.mcpMetadata : {};
    const ownServer = text(metadata.serverName);
    const from = server ?? ownServer;
    let listed = name;
    if (ownServer !== undefined && name.startsWith(`${ownServer}_`) && name.length > ownServer.length + 1) {
        listed = name.slice(ownServer.length + 1);
    }
    const annotations: Record<string, unknown> = {};
    const stated = isRecord(source.mcp) && isRecord(source.mcp.annotations) ? source.mcp.annotations : {};
    for (const hint of HINTS) {
        if (typeof stated[hint] === 'boolean') annotations[hint] = stated[hint];
    }
    // A label is stated for the name that the model uses.
    const named = label ?? guard.describeTool({ name }).label ?? undefined;
    return guard.describeTool({
        name: listed,
        description: typeof source.description === 'string' ? source.description : '',
        annotations,
        label: named,
        server: from ?? null,
        parameters: source.inputSchema,
    });
}

function labelFor(labels: Readonly<Record<string, ToolLabel>> | undefined, name: string): ToolLabel | undefined {
    return labels && Object.prototype.hasOwnProperty.call(labels, name) ? labels[name] : undefined;
}

// ── The call, as Mastra describes it ────────────────────────────────────────

/** The thread of the messages of the run. Mastra gives a hook no thread id of its own. */
function threadOfMessages(source: Record<string, unknown>): string | undefined {
    if (typeof source.getMessages !== 'function') return undefined;
    try {
        const messages = (source.getMessages as () => unknown)();
        if (!Array.isArray(messages)) return undefined;
        for (const message of messages) {
            const thread = isRecord(message) ? text(message.threadId) : undefined;
            if (thread !== undefined) return thread;
        }
    } catch {
        // No messages: the call has no thread.
    }
    return undefined;
}

/**
 * Read the context of one call. A tool of an agent gets `context.agent`
 * with the ids, a hook gets the same members on the context itself, and a
 * tool of a workflow step gets `context.workflow`.
 */
function readFacts(toolName: string, context: unknown): Facts {
    const outer = isRecord(context) ? context : undefined;
    const agent = outer !== undefined && isRecord(outer.agent) ? outer.agent : undefined;
    const workflow = outer !== undefined && isRecord(outer.workflow) ? outer.workflow : undefined;
    const holder = agent ?? outer;
    const call: ToolCall = { toolName };
    const messages = Array.isArray(holder?.messages) ? (holder?.messages as object) : undefined;
    if (outer !== undefined) {
        const toolCallId = text(agent?.toolCallId) ?? text(outer.toolCallId);
        const threadId = text(agent?.threadId) ?? text(outer.threadId) ?? threadOfMessages(agent ?? outer);
        const resourceId = text(agent?.resourceId) ?? text(outer.resourceId);
        const runId = text(agent?.runId) ?? text(outer.runId) ?? text(workflow?.runId);
        if (toolCallId !== undefined) call.toolCallId = toolCallId;
        if (threadId !== undefined) call.threadId = threadId;
        if (resourceId !== undefined) call.resourceId = resourceId;
        if (runId !== undefined) call.runId = runId;
        if (outer.requestContext !== undefined) call.requestContext = outer.requestContext;
    }
    return { call, holder, messages };
}

function checkOptions(options: CommonOptions, call: ToolCall): CheckOptions {
    const session = (options.session ? options.session(call) : undefined) ?? call.threadId;
    const run = (options.run ? options.run(call) : undefined) ?? call.runId;
    return { ...(call.toolCallId ? { callId: call.toolCallId } : {}), ...(session ? { session } : {}), ...(run ? { run } : {}) };
}

/** Note when the tool itself suspends the run: such a call is not over. */
function watchSuspend(holder: Record<string, unknown> | undefined): { suspended: boolean } {
    const watch = { suspended: false };
    const suspend = holder?.suspend;
    if (holder === undefined || typeof suspend !== 'function') return watch;
    try {
        holder.suspend = function watched(this: unknown, ...args: unknown[]): unknown {
            watch.suspended = true;
            return (suspend as (...values: unknown[]) => unknown).apply(this, args);
        };
    } catch {
        // A context that cannot be changed: the call is recorded as finished.
    }
    return watch;
}

/**
 * The input that the Guard decides.
 *
 * Mastra removes a member `resumeData` from the arguments of the model and
 * gives it to the tool as resume data. When Mastra does not mark the pass as
 * the resume of a suspension (it gives no `suspendPayload`), that data was
 * not asked for by a suspension. It is then a part of what the model sent,
 * so the Guard decides it with the arguments, and a person sees it.
 */
function decidedInput(input: unknown, holder: Record<string, unknown> | undefined): { input: unknown; member: string | undefined } {
    const stray = holder?.resumeData;
    if (stray === undefined || stray === null || !isRecord(input)) return { input, member: undefined };
    if (holder?.suspendPayload !== undefined && holder.suspendPayload !== null) return { input, member: undefined };
    const member = Object.prototype.hasOwnProperty.call(input, 'resumeData') ? 'resumeData (from the model)' : 'resumeData';
    return { input: { ...input, [member]: stray }, member };
}

/** The arguments for the tool: the decided arguments without the resume data, which goes back to its place. */
function toolArguments(ticket: Ticket, member: string | undefined, holder: Record<string, unknown> | undefined): Record<string, unknown> {
    if (member === undefined) return ticket.arguments;
    const { [member]: stray, ...rest } = ticket.arguments;
    try {
        if (holder !== undefined) holder.resumeData = stray;
    } catch {
        // A context that cannot be changed keeps the value that was decided.
    }
    return rest;
}

/**
 * Mastra checks every resume of such a tool against the tool's own schema
 * (`#validateToolResumeData` of the agent), so it would refuse the answer of
 * the Guard and the run could not be resumed.
 */
function hasResumeSchema(tool: unknown): boolean {
    return isRecord(tool) && tool.resumeSchema !== undefined && tool.resumeSchema !== null;
}

function isValidationError(value: unknown): boolean {
    return isRecord(value) && value.error === true && 'validationErrors' in value;
}

// ── The decision ────────────────────────────────────────────────────────────

/**
 * The error that is thrown for a stop. Mastra gives the model the `message`
 * of a thrown error, so the message is the Guard's text for the model. The
 * error is the `GuardError` in every other respect.
 */
function shown(error: GuardError): GuardError {
    const message = error.forModel();
    const copy = Object.create(error) as GuardError;
    Object.defineProperty(copy, 'message', { value: message, writable: true, configurable: true, enumerable: false });
    Object.defineProperty(copy, 'forModel', { value: () => message, writable: true, configurable: true, enumerable: false });
    // Mastra copies the enumerable members of an error into the `tool-error` part.
    for (const member of ['reason', 'code', 'tool', 'capability', 'risk', 'detail', 'decision'] as const) {
        Object.defineProperty(copy, member, { value: error[member], writable: false, configurable: true, enumerable: true });
    }
    return copy;
}

function isRefusal(answer: unknown): boolean {
    return answer === false || (isRecord(answer) && answer.approved === false);
}

/**
 * The ticket of one call, or `PAUSED` when the run of Mastra was suspended for a person.
 *
 * `pause` is true where the call may suspend the run (`guardHooks` with
 * `interrupts`). An answer is read only when Mastra hands back the suspend
 * payload of this adapter (`suspendPayload`), which it does only when it
 * resumes the suspended step of this tool call. `resumeData` alone proves
 * nothing: Mastra also takes it from the arguments that the model wrote.
 */
async function admit(
    guard: Guard,
    state: State,
    info: ToolInfo,
    input: unknown,
    facts: Facts,
    options: CheckOptions,
    pause: boolean,
): Promise<Ticket | typeof PAUSED> {
    const { call, holder } = facts;
    const key = call.toolCallId ? `${options.session ?? ''}\n${call.toolCallId}` : undefined;
    // The ticket of an earlier pass over this call, whose tool suspended the run itself.
    const earlier = key !== undefined ? state.inner.take(key) : undefined;
    // Only an approval is kept: the person is not asked about the same call twice. Every other
    // call is decided again, and the step of its earlier pass goes back first.
    const kept = earlier !== undefined && earlier.decision === 'approved' ? earlier : undefined;
    if (earlier !== undefined && kept === undefined) guard.release(earlier);
    const resumeData = holder?.resumeData;
    const suspend = holder?.suspend;
    const payload = holder?.suspendPayload;
    /** Mastra resumes a suspension of this adapter: the suspend payload is the request of the Guard. */
    const ours = resumeData !== undefined && resumeData !== null && isRecord(payload) && payload.type === INTERRUPT_TYPE;
    const resumed = pause && ours;
    const pausable =
        pause &&
        call.toolCallId !== undefined &&
        typeof suspend === 'function' &&
        (resumeData === undefined || resumeData === null) &&
        !DELEGATES.test(call.toolName);
    /** The tool must not get the answer or the request of the Guard as its own resume data. */
    const consume = (): void => {
        if (!ours || holder === undefined) return;
        delete holder.resumeData;
        delete holder.suspendPayload;
    };
    if (kept === undefined && !resumed && !pausable) {
        const ticket = await guard.check(info, input, options);
        consume();
        return ticket;
    }

    if (resumed) {
        // The answer is read before the call is decided: a grant or an ended taint window can make it a
        // call that needs no approval, and a person may have refused it.
        if (kept !== undefined) guard.release(kept);
        const callId = call.toolCallId ?? '';
        const resolving = { ...options, callId, channel: 'mastra', returned: true };
        let answer: unknown = resumeData;
        let proven = false;
        if (isRefusal(answer)) {
            answer = false; // a refusal needs no proof
            proven = true;
        } else if (isRecord(answer) && answer.type === INTERRUPT_TYPE && typeof answer.id === 'string') {
            // A resume without `toolCallId` gives one answer to every suspended call of the step.
            // An answer for another call releases nothing here: this call keeps waiting.
            if (answer.id !== callId && typeof suspend === 'function') {
                try {
                    const ticket = await guard.begin(info, input, options);
                    consume();
                    return ticket; // nobody answered this call, and it needs no approval any more
                } catch (error) {
                    if (!(error instanceof ApprovalPending)) throw error;
                    await (suspend as Suspend).call(holder, (error as ApprovalPending<PendingApproval>).pending.asInterrupt());
                    return PAUSED;
                }
            }
            // The runtime accepts an answer without a digest from the process that asked. This adapter
            // does not: the answer must be for the request that the person saw.
            proven = answer.id === callId && typeof answer.call_sha256 === 'string' && answer.call_sha256 !== '' && typeof answer.seal === 'string';
        }
        let approved: Ticket;
        if (proven) {
            approved = await guard.resolve(answer, info, input, resolving);
        } else {
            try {
                // An answer that names no digest: the runtime ends the request and records the stop.
                approved = await guard.resolve({ type: INTERRUPT_TYPE, id: callId, approved: false, call_sha256: '' }, info, input, resolving);
            } catch (error) {
                if (!(error instanceof GuardError) || error.reason !== 'call_changed') throw error;
                const { capability, risk } = error as GuardError;
                throw errorFor('call_changed', `${CHANGED}: ${NO_PROOF}.`, { tool: info.name, capability, risk, detail: NO_PROOF });
            }
        }
        consume();
        return approved;
    }

    let pending: PendingApproval;
    try {
        const ticket = await guard.begin(info, input, options);
        if (kept !== undefined) guard.release(kept);
        consume();
        return ticket;
    } catch (error) {
        if (!(error instanceof ApprovalPending)) {
            if (kept !== undefined) guard.release(kept);
            throw error;
        }
        pending = (error as ApprovalPending<PendingApproval>).pending;
    }

    // The tool suspended the run itself after the Guard let the call through, and Mastra
    // runs the call again. `begin` decided it again; the person is not asked twice.
    if (kept !== undefined && kept.decision === 'approved' && kept.callSha256 === pending.callSha256) return kept;
    if (kept !== undefined) guard.release(kept);
    if (pausable) {
        await (suspend as Suspend).call(holder, pending.asInterrupt());
        return PAUSED;
    }
    const asked = await guard.check(info, input, options);
    consume();
    return asked;
}

/** After the tool returned or threw: finish the ticket, or keep it when the tool suspended the run itself. */
function settle(guard: Guard, state: State, open: Open, failed: boolean, error: unknown, output: unknown): void {
    if (open.watch.suspended && open.key !== undefined) {
        state.inner.set(open.key, open.ticket);
        return;
    }
    if (failed) guard.finish(open.ticket, { outcome: 'failed', errorCode: errorName(error) });
    else if (isValidationError(output)) guard.finish(open.ticket, { outcome: 'failed', errorCode: 'ValidationError' });
    else guard.finish(open.ticket);
}

// ── The tools ───────────────────────────────────────────────────────────────

/**
 * Wrap the tools of a Mastra agent so that the Guard checks every call.
 *
 * ```ts
 * const tools = guardTools({ getWeather, sendEmail }, {
 *     labels: { sendEmail: { risk: 'external' } },
 * });
 * ```
 *
 * The Guard reads the key of a tool as its name, because the model calls the
 * tool by that key. A tool of `@mastra/mcp` (`await mcp.listTools()`) names
 * its MCP server itself.
 *
 * The Guard decides on the input that Mastra gives to `execute`: the
 * arguments of the model after Mastra validated them against the input
 * schema. A value without a JSON form (a `Date` from a schema that
 * converts) stops the call.
 *
 * @throws TypeError at once for a tool without `execute` that
 *   `allowWithoutExecute` does not name: the Guard cannot check its calls.
 * @throws TypeError for `interrupts`: only `guardHooks` can suspend a run for a person.
 */
export function guardTools<T extends Record<string, unknown>>(tools: T, options: GuardToolsOptions = {}): T {
    if (!isRecord(tools)) throw new TypeError('pass the tools object that you give to the agent: { name: tool }');
    if ((options as { interrupts?: unknown }).interrupts) {
        throw new TypeError(
            'guardTools of @lumoauth/agent/guard/mastra cannot suspend a run for approval. At resume Mastra gives a tool the stored arguments, ' +
                'and on the first pass the validated arguments, so a wrapped tool cannot compare the two calls. ' +
                'Use hooks: guardHooks({ interrupts: true }) on the agent.',
        );
    }
    const onBlock = onBlockOf(options);
    const allowed = options.allowWithoutExecute;
    const guard = options.guard ?? defaultGuard();
    const state = stateOf(guard);

    const result: Record<string, unknown> = {};
    for (const [name, tool] of Object.entries(tools)) {
        const execute = isRecord(tool) ? tool.execute : undefined;
        if (!isRecord(tool) || typeof execute !== 'function') {
            const named = allowed === true || (Array.isArray(allowed) && allowed.includes(name));
            if (!named) {
                throw new TypeError(
                    `LumoAuth Guard cannot check the tool ${name}: it has no execute function, so Mastra does not run it. ` +
                        'Name it in allowWithoutExecute to pass it on unchanged.',
                );
            }
            result[name] = tool;
            continue;
        }
        if ((execute as unknown as Record<symbol, unknown>)[MARK] === true) {
            result[name] = tool;
            continue;
        }
        const info = toolInfo(guard, name, tool, labelFor(options.labels, name), options.server);
        state.infos.set(name, info);
        if (hasResumeSchema(tool)) state.ownResume.add(name);
        else state.ownResume.delete(name);
        const original = execute as Execute;

        const guarded = async function guardedExecute(this: unknown, input: unknown, context?: unknown, ...rest: unknown[]): Promise<unknown> {
            const facts = readFacts(name, context);
            const toolCallId = facts.call.toolCallId;
            if (toolCallId !== undefined && facts.messages !== undefined && state.decided.get(facts.messages)?.get(toolCallId) === info) {
                // A hook of the same Guard decided this call with the same facts. It also records the outcome.
                return original.call(tool, input, context, ...rest);
            }
            const checked = checkOptions(options, facts.call);
            const decided = decidedInput(input, facts.holder);
            let ticket: Ticket;
            try {
                ticket = (await admit(guard, state, info, decided.input, facts, checked, false)) as Ticket;
            } catch (error) {
                if (!(error instanceof GuardError)) throw error;
                if (onBlock === 'return') return (error as GuardError).forModel();
                throw shown(error as GuardError);
            }
            const open: Open = {
                ticket,
                info,
                toolCallId,
                messages: facts.messages,
                key: toolCallId !== undefined ? `${checked.session ?? ''}\n${toolCallId}` : undefined,
                watch: watchSuspend(facts.holder),
            };
            let output: unknown;
            try {
                // Only the private copy of the input runs, never the object that Mastra holds.
                const args = toolArguments(ticket, decided.member, facts.holder);
                output = await guard.inside(ticket, () => original.call(tool, args, context, ...rest));
            } catch (error) {
                settle(guard, state, open, true, error, undefined);
                throw error;
            }
            settle(guard, state, open, false, undefined, output);
            return output;
        };
        Object.defineProperty(guarded, MARK, { value: true });

        // A copy with the same prototype and the same members; only `execute` differs.
        const copy = Object.create(Object.getPrototypeOf(tool), Object.getOwnPropertyDescriptors(tool)) as Record<string, unknown>;
        Object.defineProperty(copy, 'execute', { value: guarded, writable: true, enumerable: true, configurable: true });
        result[name] = copy;
    }
    return result as T;
}

// ── The hooks ───────────────────────────────────────────────────────────────

/**
 * The `hooks` of a Mastra agent that check every tool call of the agent.
 *
 * ```ts
 * const agent = new Agent({ id, name, instructions, model, tools, hooks: guardHooks({ tools }) });
 * // or for one request:
 * await agent.generate(prompt, { hooks: guardHooks({ tools }) });
 * ```
 *
 * Mastra calls `beforeToolCall` with the arguments of the model before it
 * validates them, and runs the tool with the same object. The hook writes
 * the arguments that the Guard decided back into that object, so the tool
 * runs with them. A tool that `guardTools` wrapped with the same Guard is
 * checked once.
 *
 * With `interrupts: true` a call that needs a person suspends the run.
 * Resume it with `approve(payload)` or `deny(payload)` and the `toolCallId`.
 * A call cannot suspend the run when it carries resume data of its own, when
 * it starts a sub-agent or a workflow, or when its tool has a `resumeSchema`.
 * Mastra checks every resume of such a tool against that schema, so it would
 * refuse the answer of the Guard. The Guard then asks through its own
 * channels. The hook reads the schema from the `tools` option, or from the
 * tools that `guardTools` wrapped with the same Guard.
 */
export function guardHooks(options: GuardHooksOptions = {}): GuardHooks {
    const onBlock = onBlockOf(options);
    const guard = options.guard ?? defaultGuard();
    const state = stateOf(guard);
    const pause = options.interrupts === true;
    const tools = isRecord(options.tools) ? options.tools : undefined;
    const infos = new Map<string, ToolInfo>();
    /** The calls between `beforeToolCall` and `afterToolCall`, by the context object of the call. */
    const running = new WeakMap<object, Open & { outer: OuterCall }>();

    const infoFor = (name: string): ToolInfo => {
        const tool = tools && Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : undefined;
        const label = labelFor(options.labels, name);
        const wrapped = isRecord(tool) && typeof tool.execute === 'function' && (tool.execute as unknown as Record<symbol, unknown>)[MARK] === true;
        if (label === undefined && options.server === undefined && (tool === undefined || wrapped)) {
            // The facts that guardTools stated for this name, when it wrapped a tool with this Guard.
            const stated = state.infos.get(name);
            if (stated !== undefined) return stated;
        }
        let info = infos.get(name);
        if (info === undefined) {
            info = toolInfo(guard, name, tool, label, options.server);
            infos.set(name, info);
        }
        return info;
    };

    const mayPause = (name: string): boolean => {
        if (!pause) return false;
        const tool = tools && Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : undefined;
        return tool === undefined ? !state.ownResume.has(name) : !hasResumeSchema(tool);
    };

    return {
        async beforeToolCall(hook: HookCall): Promise<void | { proceed: false; output: unknown }> {
            const name = typeof hook?.toolName === 'string' ? hook.toolName : '';
            const info = infoFor(name);
            const facts = readFacts(name, hook.context);
            const checked = checkOptions(options, facts.call);
            const decided = decidedInput(hook.input, facts.holder);
            // Mastra runs the tool in the scope of this function: a sub-agent then finds the session of this call.
            const outer = guard.enter();
            let ticket: Ticket | typeof PAUSED;
            try {
                ticket = await admit(guard, state, info, decided.input, facts, checked, mayPause(name));
            } catch (error) {
                outer.over = true;
                if (!(error instanceof GuardError)) throw error;
                if (onBlock === 'return') return { proceed: false, output: (error as GuardError).forModel() };
                throw shown(error as GuardError);
            }
            if (ticket === PAUSED) {
                outer.over = true;
                return { proceed: false, output: undefined };
            }
            outer.session = ticket.session;
            // Mastra runs the tool with the object that it gave to this hook. That object
            // now holds the arguments that were decided, and nothing else.
            const target = hook.input;
            if (isRecord(target)) {
                for (const member of Object.keys(target)) delete target[member];
                Object.assign(target, structuredClone(toolArguments(ticket, decided.member, facts.holder)));
            }
            const toolCallId = facts.call.toolCallId;
            const open: Open = {
                ticket,
                info,
                toolCallId,
                messages: facts.messages,
                key: toolCallId !== undefined ? `${checked.session ?? ''}\n${toolCallId}` : undefined,
                watch: watchSuspend(facts.holder),
            };
            if (isRecord(hook.context)) running.set(hook.context, { ...open, outer });
            else {
                // no context to find the call by afterwards
                outer.over = true;
                guard.finish(ticket);
            }
            if (toolCallId !== undefined && facts.messages !== undefined && isRecord(hook.context)) {
                // A tool that guardTools wrapped with this Guard does not check this call again.
                let calls = state.decided.get(facts.messages);
                if (calls === undefined) {
                    calls = new Map();
                    state.decided.set(facts.messages, calls);
                }
                calls.set(toolCallId, info);
            }
            return undefined;
        },

        afterToolCall(hook: HookCall): void {
            const context = hook?.context;
            if (!isRecord(context)) return;
            const open = running.get(context);
            if (open === undefined) return;
            running.delete(context);
            open.outer.over = true;
            if (open.toolCallId !== undefined && open.messages !== undefined) state.decided.get(open.messages)?.delete(open.toolCallId);
            const failed = isRecord(hook) && 'error' in hook && hook.error !== undefined;
            settle(guard, state, open, failed, hook.error, hook.output);
        },
    };
}

export { approve, deny };
export type { ApprovalInterrupt, ApprovalResume } from '../runtime';
