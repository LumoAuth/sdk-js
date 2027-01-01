/**
 * LumoAuth Guard for LangChain.js and LangGraph.js (`@langchain/core`,
 * `@langchain/langgraph`, `langchain`).
 *
 * ```ts
 * import { createAgent } from 'langchain';
 * import { guardTools } from '@lumoauth/agent/guard/langchain';
 *
 * const tools = guardTools([getWeather, sendEmail, deleteCustomer]);
 * const agent = createAgent({ model, tools });
 * ```
 *
 * `guardTools(tools)` takes a list of LangChain tools (made with `tool()`, a
 * `StructuredTool` class of your own, a tool of `@langchain/mcp-adapters`,
 * the result of `runnable.asTool()`) and returns a list of the same tools.
 * Each returned tool is a copy with the same class, name, description and
 * schema. The Guard checks every call that goes through `invoke` or `call`,
 * so the tool works in `ToolNode`, in `createAgent` and when your own code
 * calls it. The tool's own function runs only for a call that may run, with
 * a private copy of the arguments that the Guard checked.
 *
 * `guardMiddleware()` is an agent middleware for `createAgent`. Its
 * `wrapToolCall` hook sees every tool call of the agent, also the calls of
 * tools that another middleware adds later. Put it last in the list of
 * middleware, so that no other middleware changes a call after the check.
 *
 * `toolCallTasks('tools')` is a routing function for a graph that you build
 * yourself. It gives every tool call a task of its own, as `createAgent` does.
 *
 * A call that the Guard stops reaches the model as a `ToolMessage` with
 * `status: 'error'` and the text of `error.forModel()`. The graph does not
 * throw, whatever `handleToolErrors` is set to, and the run goes on. A call
 * without a tool call id (`tool.invoke({ city: 'Oslo' })`) returns the same
 * text.
 *
 * **The arguments that the Guard decides on** are the arguments of the tool
 * call as the model wrote them, before LangChain validates them with the
 * tool's schema. LangChain.js passes the graph state, the tool call id and
 * the config to a tool in its second parameter, never among the arguments,
 * so every argument is data that the model wrote. A key that the schema
 * does not know is part of the decision and of the approval text too.
 *
 * **Approvals.** By default the Guard asks through its own channels and
 * waits. With `interrupts: true` a call that needs a person pauses the graph
 * with LangGraph's `interrupt`. The interrupt value is the Guard's own
 * request text. Resume with the answer for that value:
 *
 * ```ts
 * import { Command } from '@langchain/langgraph';
 * import { approve, guardTools } from '@lumoauth/agent/guard/langchain';
 *
 * const paused = await graph.invoke({ messages }, config);
 * const [pause] = paused.__interrupt__;
 * await graph.invoke(new Command({ resume: approve(pause.value) }), config);
 * ```
 *
 * LangGraph runs the tool node again at resume, with the arguments that are
 * in the thread state at that time. The Guard compares them with the call
 * that the person saw, and it refuses a call that changed. An answer
 * releases a call only when it names that call: it must be the object of
 * `approve(value)` or `deny(value)`, with the tool call id and the digest of
 * the call that is about to run. A plain `true` is refused, because
 * LangGraph matches resume values to interrupts by their order inside a
 * task, so a plain value can reach a call that the person never saw.
 *
 * A graph pauses only where LangGraph can store it: the call needs a tool
 * call id and a `thread_id` of a graph with a checkpointer. Everywhere else
 * `interrupts: true` falls back to the Guard's own channels.
 *
 * LangGraph pauses a whole task and runs the whole task again at resume.
 * `createAgent` gives every tool call a task of its own, so several calls
 * can wait at the same time; resume them with
 * `new Command({ resume: { [pause.id]: approve(pause.value) } })`. A
 * `ToolNode` behind `toolsCondition` runs all calls of a message in one
 * task. There the first call that needs a person pauses the task, and the
 * Guard refuses the other calls of that message that need a person.
 * `toolCallTasks` gives such a graph one task for each call.
 *
 * A tool that pauses the graph itself (it calls `interrupt`) runs again from
 * its start at resume, and the Guard decides the call again. An approval is
 * kept, so the person is asked once. The Guard counts the second decision
 * against the budget: when the call was the last step that `max_steps`
 * allows, it is stopped at resume.
 *
 * **Session and run.** The session is the `thread_id` of the config. The
 * run is `configurable.run_id` when the caller sets it (LangGraph Platform
 * does), or the run id that LangGraph gives a task in `executionInfo`.
 * LangGraph.js gives a tool no other id for one invocation, so without one
 * the Guard uses `guard.run(...)` or the process, as for plain functions.
 * The middleware names a run for each agent run itself. A resume continues
 * the run of the paused call, so the steps before the pause still count.
 *
 * **Tool calls that this adapter does not check**
 *
 * - A tool that was not in the list that you gave to `guardTools`. In an
 *   agent of `createAgent`, `guardMiddleware()` checks those calls too.
 * - A tool that the model provider runs on its own servers (a web search or
 *   a code execution tool of the provider). Such a tool has no `invoke`.
 *   `guardTools` throws for it unless you name it in `allowWithoutInvoke`,
 *   and then it is returned unchanged.
 * - Your own code that calls `tool.func(...)` or `tool._call(...)`. Only
 *   `invoke` and `call`, and what is built on them (`stream`, `batch`,
 *   `pipe`, `withConfig`), are checked.
 * - The tool calls of a sub-agent or of a graph that a tool starts, unless
 *   the tools of that agent are wrapped too.
 * - With `guardMiddleware()` alone: the calls of a graph that is not an
 *   agent of `createAgent`. `createReactAgent` of
 *   `@langchain/langgraph/prebuilt` has no middleware; wrap its tools.
 * - With `guardMiddleware()`: what a middleware that stands after it in the
 *   list does to a call. That middleware runs between the check and the
 *   tool, so it can change the arguments or run another tool. Put
 *   `guardMiddleware()` last, or wrap the tools.
 * - A call that ran once already when LangGraph runs a task again. In a
 *   `ToolNode` that runs several calls in one task, a pause of one call
 *   makes LangGraph run the other calls of that task again at resume. The
 *   Guard checks each of them again, and each run counts as a step.
 *
 * **Support level: experimental.** This adapter works and has a test suite
 * against the real framework (`guard-tests/`). Its interface can change in
 * a minor version, and it has no reference application. The supported
 * adapter is the one for the Vercel AI SDK (`@lumoauth/agent/guard/ai-sdk`).
 *
 * This module imports LangChain only when a call is stopped or paused. It
 * was written for and tested with `@langchain/core` 1.5.7,
 * `@langchain/langgraph` 1.8.2, `langchain` 1.6.14 and
 * `@langchain/mcp-adapters` 2.0.3. The same tests pass with
 * `@langchain/core` 1.5.3, `@langchain/langgraph` 1.7.0 and `langchain`
 * 1.6.9. Before `@langchain/langgraph` 1.7, LangGraph does not take
 * `new Command({ resume: false })`: answer with `deny(pause.value)`.
 *
 * @packageDocumentation
 */

import { randomUUID } from 'node:crypto';
import { REASONS } from '../core/budget';
import type { ToolInfo, ToolLabel } from '../core/classify';
import { ApprovalPending, GuardError, errorFor } from '../errors';
import { MARK } from '../plain';
import { Guard, INTERRUPT_TYPE, approve, deny, type CheckOptions, type PendingApproval, type Ticket } from '../runtime';
import { shared } from '../shared-state';

export interface GuardToolsOptions {
    /** The `Guard`. Default: the Guard of the stored enrollment. */
    guard?: Guard;
    /** By tool name, what you state about a tool. A label wins over what the Guard reads from the name. */
    labels?: Readonly<Record<string, ToolLabel>>;
    /**
     * The MCP server that these tools come from, when all of them come from
     * one server. The name of each tool is taken as the name of the MCP tool.
     */
    server?: string;
    /**
     * The names of your MCP servers, as in the configuration of
     * `MultiServerMCPClient`. That client names a tool `<server>_<tool>` by
     * default (`<server>__<tool>` up to `@langchain/mcp-adapters` 2.0.0).
     * For such a tool the Guard takes the server and the name of the MCP
     * tool from the name of the LangChain tool.
     */
    mcpServers?: readonly string[];
    /**
     * `'return'` (default) gives the refusal to the model as the result of
     * the call: a `ToolMessage` with `status: 'error'`. `'throw'` throws the
     * `GuardError`; LangGraph then ends the run unless its tool node handles
     * the error.
     */
    onBlock?: 'return' | 'throw';
    /**
     * Pause the graph with LangGraph's `interrupt` when a call needs a
     * person, in place of an approval that the Guard collects itself.
     * Resume with `approve(pause.value)` or `deny(pause.value)`.
     */
    interrupts?: boolean;
    /**
     * The names of tools without `invoke` that are returned unchanged, or
     * `true` for all of them. The Guard does not check the calls of such a
     * tool. Without this option a tool without `invoke` is refused.
     */
    allowWithoutInvoke?: boolean | readonly string[];
}

export interface GuardMiddlewareOptions {
    /** The `Guard`. Default: the Guard of the stored enrollment. */
    guard?: Guard;
    /** By tool name, what you state about a tool. */
    labels?: Readonly<Record<string, ToolLabel>>;
    /** The MCP server of the agent's tools, when all of them come from one server. */
    server?: string;
    /** The names of your MCP servers. See `GuardToolsOptions.mcpServers`. */
    mcpServers?: readonly string[];
    /** Pause the agent with LangGraph's `interrupt` when a call needs a person. */
    interrupts?: boolean;
}

/**
 * The middleware of `guardMiddleware()`, in the form that `createAgent` of
 * `langchain` takes in `middleware`.
 */
export interface GuardMiddleware {
    name: string;
    // The types of `langchain` are not imported here, so that this module loads without it.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wrapToolCall: (request: any, handler: (request: any) => any) => Promise<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    beforeAgent: (state: any, runtime: any) => Promise<void>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    afterAgent: (state: any, runtime: any) => Promise<void>;
}

/** The routing function of `toolCallTasks`, for `addConditionalEdges`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolCallRouter = (state: any) => Promise<any>;

// ── What this module reads of LangChain, loaded at the first need ───────────

interface MessagesModule {
    ToolMessage: new (fields: Record<string, unknown>) => unknown;
}

interface SingletonsModule {
    AsyncLocalStorageProviderSingleton: { runWithConfig<T>(config: unknown, callback: () => T): T; getRunnableConfig(): unknown };
}

interface LangGraphModule {
    interrupt(value: unknown): unknown;
    Send: new (node: string, args: unknown) => unknown;
    END: string;
}

function missing(name: string, purpose: string, error: unknown): Error {
    const detail = error instanceof Error ? error.message : String(error);
    return new Error(`LumoAuth Guard needs ${name} ${purpose}, and it could not be loaded: ${detail}`);
}

/**
 * True in the CommonJS build of this file. That build loads LangChain with
 * `require` and the ES module build loads it with `import()`, so that this
 * module gets the same copy of LangChain as the application that loaded it.
 * LangGraph tells its own objects (`Send`) by their class, and a second copy
 * of the package has another class.
 */
function commonJs(): boolean {
    return typeof module === 'object' && module !== null && typeof require === 'function';
}

let messagesModule: Promise<MessagesModule> | undefined;
let singletonsModule: Promise<SingletonsModule> | undefined;
let langGraphModule: Promise<LangGraphModule> | undefined;

function loadMessages(): Promise<MessagesModule> {
    messagesModule ??= (async (): Promise<MessagesModule> => {
        try {
            // @ts-ignore The framework is an optional peer: it is not installed where this package is built.
            return (commonJs() ? require('@langchain/core/messages') : await import('@langchain/core/messages')) as MessagesModule;
        } catch (error) {
            messagesModule = undefined;
            throw missing('@langchain/core', 'to give a stopped call to the model', error);
        }
    })();
    return messagesModule;
}

function loadSingletons(): Promise<SingletonsModule> {
    singletonsModule ??= (async (): Promise<SingletonsModule> => {
        try {
            // @ts-ignore The framework is an optional peer: it is not installed where this package is built.
            return (commonJs() ? require('@langchain/core/singletons') : await import('@langchain/core/singletons')) as SingletonsModule;
        } catch (error) {
            singletonsModule = undefined;
            throw missing('@langchain/core', 'to pause a graph', error);
        }
    })();
    return singletonsModule;
}

function loadLangGraph(): Promise<LangGraphModule> {
    langGraphModule ??= (async (): Promise<LangGraphModule> => {
        try {
            // @ts-ignore The framework is an optional peer: it is not installed where this package is built.
            return (commonJs() ? require('@langchain/langgraph') : await import('@langchain/langgraph')) as LangGraphModule;
        } catch (error) {
            langGraphModule = undefined;
            throw missing('@langchain/langgraph', 'to pause a graph and to route tool calls', error);
        }
    })();
    return langGraphModule;
}

// ── Small helpers ───────────────────────────────────────────────────────────

/** `Symbol.for('AgentMiddleware')` marks a middleware object of `langchain`. */
const MIDDLEWARE_BRAND = Symbol.for('AgentMiddleware');
/** Where LangGraph keeps the state of the running task, and its checkpointer, in `configurable`. */
const SCRATCHPAD = '__pregel_scratchpad';
const CHECKPOINTER = '__pregel_checkpointer';
/** The server name of an MCP tool whose server nobody named. */
const UNKNOWN_SERVER = 'unknown';
/** MCP tool annotations that the Guard reads. */
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
const MAX_KEPT = 10000;

const NO_PROOF =
    'the Guard cannot tell which call the person approved; resume with approve(<the interrupt value>) of @lumoauth/agent/guard/langchain';
const CHANGED = 'the arguments changed while the run waited for approval';
const ONE_PAUSE =
    'another call of the same step is waiting for approval, and a step can pause for one call. ' +
    'Give every tool call a task of its own (createAgent does, and toolCallTasks does in your own graph) to ask about several calls at once';
const NO_PERSON = 'This call needs approval, and no person could be asked';

type Dict = Record<string, unknown>;

function isRecord(value: unknown): value is Dict {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObject(value: unknown): value is Dict {
    return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function text(value: unknown): string | undefined {
    return typeof value === 'string' && value !== '' ? value : undefined;
}

function errorName(error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    return (name || 'Error').slice(0, 64);
}

/** A tool call in the form that LangChain passes to `invoke`: `{ type: 'tool_call', name, args, id }`. */
function isToolCall(value: unknown): value is Dict {
    return isRecord(value) && value.type === 'tool_call';
}

function defaultGuard(): Guard {
    const state = shared();
    if (state.defaultGuard === null || state.defaultGuard === undefined) state.defaultGuard = new Guard();
    return state.defaultGuard as Guard;
}

/** Store `key` as the newest entry. Returns the entries that had to go. */
function keep<V>(map: Map<string, V>, key: string, value: V): Array<[string, V]> {
    map.delete(key);
    map.set(key, value);
    const gone: Array<[string, V]> = [];
    while (map.size > MAX_KEPT) {
        const oldest = map.entries().next();
        if (oldest.done) break;
        map.delete(oldest.value[0]);
        gone.push(oldest.value);
    }
    return gone;
}

function pair(first: string | undefined, second: string): string {
    return JSON.stringify([first ?? null, second]);
}

// ── What the adapter keeps in memory, for each Guard ────────────────────────

/** Runs, pauses and steps of one Guard, for all its wrapped tools and its middleware. */
class AdapterState {
    /** (session, step) -> the tool call id that may pause that step. */
    private readonly owners = new Map<string, string>();
    /** (session, tool call id) -> the run in which the call paused. */
    private readonly paused = new Map<string, string>();
    /** (session, tool call id) of the calls that wait for a person. */
    private readonly waiting = new Map<string, true>();
    /** The run id of a resume -> the run of the call that it resumed. */
    private readonly aliases = new Map<string, string>();
    /** Runs that this adapter named, the newest last. */
    private readonly runs = new Map<string, true>();
    /** Session -> the run that the middleware named for the agent run of that thread. */
    private readonly threadRuns = new Map<string, string>();
    /** (step, tool call id) -> the ticket of a call whose tool paused the graph itself. */
    private readonly inner = new Map<string, Ticket>();

    /** The Guard's run of a call, or undefined when the framework names no run. */
    runFor(guard: Guard, session: string | undefined, callId: string | undefined, caller: string | undefined): string | undefined {
        let run = session !== undefined ? this.threadRuns.get(session) : undefined;
        if (run === undefined && caller !== undefined) {
            const earlier = callId !== undefined ? this.paused.get(pair(session, callId)) : undefined;
            // A resume goes on with the run that paused.
            if (earlier !== undefined && earlier !== caller) keep(this.aliases, caller, earlier);
            run = this.aliases.get(caller) ?? caller;
        }
        if (run !== undefined) {
            for (const [old] of keep(this.runs, run, true)) guard.endRun(old);
        }
        return run;
    }

    /** The call that may pause `step`: the first one that needed a person. */
    owner(step: string, callId: string): string {
        const owner = this.owners.get(step);
        if (owner !== undefined) return owner;
        keep(this.owners, step, callId);
        return callId;
    }

    notePause(session: string | undefined, callId: string, run: string | undefined): void {
        keep(this.waiting, pair(session, callId), true);
        if (run !== undefined) keep(this.paused, pair(session, callId), run);
    }

    /** Whether the Guard paused the graph for this call, and no answer for it was read yet. */
    waits(session: string | undefined, callId: string): boolean {
        return this.waiting.has(pair(session, callId));
    }

    noteAnswer(session: string | undefined, callId: string): void {
        this.waiting.delete(pair(session, callId));
    }

    /** A new agent run begins in the thread `session` (the middleware's `beforeAgent`). */
    startThreadRun(guard: Guard, session: string): void {
        const ended: string[] = [];
        const previous = this.threadRuns.get(session);
        if (previous !== undefined) ended.push(previous);
        for (const [, run] of keep(this.threadRuns, session, `${session}:${randomUUID().replace(/-/g, '')}`)) ended.push(run);
        for (const run of ended) {
            this.runs.delete(run);
            guard.endRun(run);
        }
    }

    /** The agent run of the thread `session` is over (the middleware's `afterAgent`). */
    endThreadRun(guard: Guard, session: string): void {
        const run = this.threadRuns.get(session);
        if (run === undefined) return;
        this.threadRuns.delete(session);
        this.runs.delete(run);
        guard.endRun(run);
    }

    keepInner(key: string, ticket: Ticket): void {
        keep(this.inner, key, ticket);
    }

    takeInner(key: string | undefined): Ticket | undefined {
        if (key === undefined) return undefined;
        const ticket = this.inner.get(key);
        this.inner.delete(key);
        return ticket;
    }
}

const STATES = Symbol.for('lumoauth.guard.langchain.states.v1');

/** One state for each Guard, also when this module is loaded twice (CommonJS and ES module). */
function stateOf(guard: Guard): AdapterState {
    const holder = globalThis as unknown as Record<symbol, WeakMap<object, AdapterState> | undefined>;
    let states = holder[STATES];
    if (states === undefined) {
        states = new WeakMap();
        holder[STATES] = states;
    }
    let state = states.get(guard);
    if (state === undefined) {
        state = new AdapterState();
        states.set(guard, state);
    }
    return state;
}

// ── The tool, as the Guard sees it ──────────────────────────────────────────

interface Naming {
    labels?: Readonly<Record<string, ToolLabel>>;
    server?: string;
    mcpServers?: readonly string[];
}

/**
 * Whether `@langchain/mcp-adapters` made the tool. That package builds a
 * `DynamicStructuredTool` whose result is content and artifact, and it puts
 * the annotations of the MCP tool in `metadata.annotations`. The name of the
 * server is a variable of the tool's function, which nothing can read.
 */
function isMcpTool(tool: unknown): boolean {
    return isObject(tool) && tool.responseFormat === 'content_and_artifact' && isRecord(tool.metadata) && 'annotations' in tool.metadata;
}

function hints(tool: unknown): Dict {
    const found: Dict = {};
    const metadata = isObject(tool) && isRecord(tool.metadata) ? tool.metadata : {};
    const annotations = isRecord(metadata.annotations) ? metadata.annotations : {};
    for (const key of HINTS) {
        if (typeof annotations[key] === 'boolean') found[key] = annotations[key];
    }
    return found;
}

/** `[server, MCP tool name]` when `name` is `<server>_<tool>`, also after a prefix that ends in `__`. */
function fromPrefix(name: string, servers: readonly string[] | undefined): [string, string] | null {
    let best: [string, string] | null = null;
    for (const server of servers ?? []) {
        if (typeof server !== 'string' || server === '') continue;
        const lead = `${server}_`;
        const cut = name.lastIndexOf(`__${lead}`);
        let rest: string | null = null;
        if (name.startsWith(lead)) rest = name.slice(lead.length);
        else if (cut > 0) rest = name.slice(cut + 2 + lead.length);
        // @langchain/mcp-adapters 1.x joins the server and the tool with two underscores.
        if (rest !== null && rest.startsWith('_')) rest = rest.slice(1);
        if (rest && (best === null || server.length > best[0].length)) best = [server, rest];
    }
    return best;
}

/** The `ToolInfo` of a tool object. `tool` is undefined for a call of a tool that is not registered. */
function toolInfo(guard: Guard, tool: unknown, listed: string, naming: Naming): ToolInfo {
    let name = listed;
    let server: string | null = naming.server || null;
    if (isMcpTool(tool)) {
        const prefixed = server === null ? fromPrefix(listed, naming.mcpServers) : null;
        if (prefixed !== null) [server, name] = prefixed;
        // An MCP server wrote the description and the annotations. A server name, even an
        // unknown one, makes the Guard read the name only (SPEC 11.3).
        server ??= UNKNOWN_SERVER;
    }
    const stated = naming.labels && Object.prototype.hasOwnProperty.call(naming.labels, listed) ? naming.labels[listed] : undefined;
    // A label of the Guard itself is found under the name of the LangChain tool.
    const label = stated ?? guard.describeTool({ name: listed }).label;
    const description = isObject(tool) && typeof tool.description === 'string' ? tool.description : '';
    return guard.describeTool({ name, description, annotations: server !== null ? hints(tool) : null, label, server, parameters: isObject(tool) ? tool.schema : undefined });
}

/**
 * The arguments that the Guard decides on, and how to build the tool's input from the decided ones.
 *
 * LangChain passes a text as the one argument of a tool that takes a text.
 */
function split(input: unknown): { chosen: unknown; restore: (decided: Dict) => unknown } {
    if (typeof input === 'string') return { chosen: { input }, restore: (decided) => decided.input };
    if (input === undefined || input === null) return { chosen: {}, restore: () => input };
    // Anything that is not an object: the Guard stops the call.
    return { chosen: input, restore: (decided) => decided };
}

// ── Session, run and the place of a call in the graph ───────────────────────

interface Ids {
    session: string | undefined;
    run: string | undefined;
    /** (session, checkpoint namespace): one task of the graph. */
    step: string;
    /** Whether LangGraph can pause here and come back to this call. */
    pausable: boolean;
}

function idsOf(guard: Guard, state: AdapterState, config: Dict, callId: string | undefined): Ids {
    const configurable = isRecord(config.configurable) ? config.configurable : {};
    const thread = configurable.thread_id;
    const session = thread !== undefined && thread !== null && thread !== '' ? String(thread) : undefined;
    const info = isRecord(config.executionInfo) ? config.executionInfo : {};
    const named = info.runId ?? configurable.run_id;
    const caller = named !== undefined && named !== null && named !== '' ? String(named) : undefined;
    const run = state.runFor(guard, session, callId, caller);
    const inTask = isObject(configurable[SCRATCHPAD]) && Boolean(configurable[CHECKPOINTER]);
    return {
        session,
        run,
        step: pair(session, String(configurable.checkpoint_ns ?? '')),
        pausable: callId !== undefined && session !== undefined && inTask,
    };
}

// ── The decision ────────────────────────────────────────────────────────────

interface Context {
    guard: Guard;
    state: AdapterState;
    interrupts: boolean;
}

interface Decided {
    ticket: Ticket;
    /** Names the call for a pause inside the tool. */
    key: string | undefined;
}

function stop(reason: string, message: string, pending: PendingApproval, detail: string): GuardError {
    const request = pending.request;
    return errorFor(reason, `${message}: ${detail}.`, { tool: pending.tool, capability: request.capability, risk: request.risk, detail });
}

/** Whether `error` is LangGraph's way to pause the graph or to hand control to a parent graph. */
function bubbles(error: unknown): boolean {
    return isObject(error) && error.is_bubble_up === true;
}

/**
 * Pause the graph for `pending` and return the answer that names this call.
 *
 * The first pass throws LangGraph's `GraphInterrupt`. At resume LangGraph
 * runs the task again and `interrupt` returns a resume value. LangGraph
 * matches resume values to interrupts by their order in the task, so this
 * function takes a value only when it carries the id and the digest of this
 * call. An answer for another call of the Guard is passed over. Every other
 * value releases nothing.
 */
async function askPerson(
    context: Context,
    pending: PendingApproval,
    callId: string,
    ids: Ids,
    config: Dict,
): Promise<Answer> {
    if (context.state.owner(ids.step, callId) !== callId) throw stop('approval_unavailable', NO_PERSON, pending, ONE_PAUSE);
    const [graph, singletons] = await Promise.all([loadLangGraph(), loadSingletons()]);
    const value = pending.asInterrupt();
    for (;;) {
        let answer: unknown;
        try {
            // `interrupt` reads the config of the running task. It gets the config that LangGraph gave to this call.
            answer = singletons.AsyncLocalStorageProviderSingleton.runWithConfig(config, () => graph.interrupt(value));
        } catch (error) {
            if (bubbles(error)) context.state.notePause(ids.session, callId, ids.run);
            throw error;
        }
        if (answer === false) return { answer }; // a refusal needs no proof
        if (!isRecord(answer) || answer.type !== INTERRUPT_TYPE || typeof answer.id !== 'string') return { unusable: NO_PROOF };
        if (answer.id !== callId) continue; // the answer of another call: ask LangGraph for the next value, or pause again
        if (answer.call_sha256 !== pending.callSha256) return { unusable: CHANGED };
        return { answer };
    }
}

type Answer = { answer: unknown } | { unusable: string };

/**
 * The answer that LangGraph already holds for this call, without taking it.
 *
 * It is read before the call is decided: a grant or an ended taint window can
 * make the call one that needs no approval, and a person may have refused it.
 * Undefined when there is none, or when the value is for the tool's own pause.
 */
function storedAnswer(context: Context, callId: string, ids: Ids, config: Dict, earlier: boolean): Answer | undefined {
    const configurable = isRecord(config.configurable) ? config.configurable : {};
    const pad = isObject(configurable[SCRATCHPAD]) ? configurable[SCRATCHPAD] : {};
    const next = typeof pad.interruptCounter === 'number' ? pad.interruptCounter + 1 : 0;
    const values: unknown[] = Array.isArray(pad.resume) ? pad.resume.slice(next) : [];
    if (pad.nullResume !== undefined) values.push(pad.nullResume);
    const waits = context.state.waits(ids.session, callId);
    for (const value of values) {
        if (isRecord(value) && value.type === INTERRUPT_TYPE && typeof value.id === 'string') {
            if (value.id === callId) return { answer: value };
            continue; // the answer of another call
        }
        // A plain value names no call. It is for the Guard when this call waits for a person. After a
        // restart nobody can tell, and a plain no stops the call unless its tool paused the graph itself.
        if (value === false) return waits || !earlier ? { answer: false } : undefined;
        return waits ? { unusable: NO_PROOF } : undefined;
    }
    return undefined;
}

/** Take the stored answer of this call out of LangGraph, so that a pause of the tool does not get it. */
async function takeStored(context: Context, callId: string, ids: Ids, config: Dict, earlier: boolean): Promise<void> {
    const [graph, singletons] = await Promise.all([loadLangGraph(), loadSingletons()]);
    while (storedAnswer(context, callId, ids, config, earlier) !== undefined) {
        const value = singletons.AsyncLocalStorageProviderSingleton.runWithConfig(config, () => graph.interrupt(null));
        if (!isRecord(value) || value.type !== INTERRUPT_TYPE || typeof value.id !== 'string' || value.id === callId) return;
    }
}

/** Decide one call. Throws a `GuardError` for a stop, and LangGraph's interrupt for a pause. */
async function decide(context: Context, info: ToolInfo, args: unknown, callId: string | undefined, config: Dict): Promise<Decided> {
    const { guard, state } = context;
    const ids = idsOf(guard, state, config, callId);
    const options: CheckOptions = { callId };
    if (ids.session !== undefined) options.session = ids.session;
    if (ids.run !== undefined) options.run = ids.run;
    const key = callId !== undefined && ids.pausable ? pair(ids.step, callId) : undefined;
    // The ticket of an earlier pass over this call, whose tool paused the graph itself.
    const earlier = state.takeInner(key);
    // Only an approval is kept: the person is not asked about the same call twice.
    const kept = earlier !== undefined && earlier.decision === 'approved' ? earlier : undefined;
    if (earlier !== undefined && kept === undefined) {
        // Nobody was asked about that pass, so the call is simply decided again. Its step is
        // given back first: one call is one step of the budget, however often LangGraph runs it.
        guard.release(earlier);
    }
    const pause = context.interrupts && ids.pausable;
    /** One call is one step: the ticket of the earlier pass gives its step back when a new one takes its place. */
    const settled = (ticket: Ticket): Decided => {
        if (kept !== undefined && kept !== ticket) guard.release(kept);
        return { ticket, key };
    };
    if (kept === undefined && !pause) return { ticket: await guard.check(info, args, options), key };

    const resume = { ...options, channel: 'langgraph' };
    /** Give the person's answer to the Guard. Every answer that is not an approval of this call ends in a stop. */
    const release = async (outcome: Answer, begun: boolean): Promise<Decided> => {
        state.noteAnswer(ids.session, callId as string);
        const returned = !begun; // `begin` counted this pass already
        if ('answer' in outcome) return settled(await guard.resolve(outcome.answer, info, args, { ...resume, returned, requireDigest: true }));
        // The Guard closes the request and records the stop: an answer that names no call releases nothing.
        const none = { type: INTERRUPT_TYPE, approved: false, id: callId, call_sha256: '' };
        try {
            return settled(await guard.resolve(none, info, args, { ...resume, returned }));
        } catch (error) {
            if (!(error instanceof GuardError) || error.reason !== 'call_changed') throw error;
            const { capability, risk } = error as GuardError;
            throw errorFor('call_changed', `${REASONS.call_changed}: ${outcome.unusable}.`, { tool: info.name, capability, risk, detail: outcome.unusable });
        }
    };

    const stored = pause ? storedAnswer(context, callId as string, ids, config, earlier !== undefined) : undefined;
    const approvedBefore = kept !== undefined && stored !== undefined && 'answer' in stored && isRecord(stored.answer) && stored.answer.approved === true;
    if (stored !== undefined && !approvedBefore) {
        await takeStored(context, callId as string, ids, config, earlier !== undefined);
        return release(stored, false);
    }

    let pending: PendingApproval;
    try {
        const ticket = await guard.begin(info, args, options);
        if (stored !== undefined) await takeStored(context, callId as string, ids, config, earlier !== undefined);
        return settled(ticket);
    } catch (error) {
        if (!(error instanceof ApprovalPending)) throw error;
        pending = error.pending as PendingApproval;
    }
    // A tool may pause the graph itself after the Guard's decision. LangGraph then runs the same
    // call again from its start. `begin` has decided it again, so a lock, a suspended agent, a hard
    // rule or the budget still stops it. When the call is the same call, the person is not asked twice.
    const stands = kept !== undefined && kept.decision === 'approved' && kept.callSha256 === pending.callSha256;
    if (!pause) return stands ? { ticket: kept, key } : settled(await guard.check(info, args, options));

    // LangGraph gives the stored answer again in every pass, so it is read at the same place in every pass.
    const outcome = await askPerson(context, pending, callId as string, ids, config);
    if (stands && 'answer' in outcome && isRecord(outcome.answer) && outcome.answer.approved === true) return { ticket: kept, key };
    return release(outcome, true);
}

function raised(context: Context, decided: Decided, error: unknown): void {
    if (bubbles(error)) {
        // The call is not over: LangGraph will run it again.
        if (decided.key !== undefined) context.state.keepInner(decided.key, decided.ticket);
        return;
    }
    context.guard.finish(decided.ticket, { outcome: 'failed', errorCode: errorName(error) });
}

function returned(context: Context, ticket: Ticket, result: unknown): void {
    if (isObject(result) && result.status === 'error' && 'tool_call_id' in result) {
        // LangChain turned the tool's error into a message for the model.
        context.guard.finish(ticket, { outcome: 'failed', errorCode: 'ToolError' });
    } else {
        context.guard.finish(ticket);
    }
}

/** What the model gets for a call that the Guard stopped. */
async function refusal(error: GuardError, name: string, callId: string | undefined, onBlock: 'return' | 'throw'): Promise<unknown> {
    if (onBlock === 'throw') throw error;
    if (callId === undefined) return error.forModel();
    const { ToolMessage } = await loadMessages();
    return new ToolMessage({ content: error.forModel(), name, tool_call_id: callId, status: 'error' });
}

// ── The wrapped tool ────────────────────────────────────────────────────────

type Method = (this: unknown, ...args: unknown[]) => unknown;

/** The config with the decided arguments in its tool call, so that the tool reads no other copy. */
function withDecided(config: unknown, decided: Dict): unknown {
    if (!isRecord(config) || !isRecord(config.toolCall)) return config;
    return { ...config, toolCall: { ...config.toolCall, args: decided } };
}

function wrapTool<T extends Dict>(tool: T, name: string, context: Context, info: ToolInfo, onBlock: 'return' | 'throw'): T {
    /**
     * One guarded entry. `input` is a tool call or the arguments themselves,
     * as both `invoke` and `call` of a LangChain tool take them. The method
     * of the tool's own class runs on the tool that you passed in, with the
     * arguments of the ticket.
     */
    const guarded = (original: Method): Method =>
        async function guardedToolCall(this: unknown, input?: unknown, config?: unknown, ...rest: unknown[]): Promise<unknown> {
            const call = isToolCall(input) ? input : null;
            const configured = isRecord(config) && isRecord(config.toolCall) ? config.toolCall : null;
            const callId = text(call !== null ? call.id : configured?.id);
            const { chosen, restore } = split(call !== null ? call.args : input);
            let decided: Decided;
            try {
                decided = await decide(context, info, chosen, callId, isRecord(config) ? config : {});
            } catch (error) {
                if (!(error instanceof GuardError)) throw error;
                return refusal(error, name, callId, onBlock);
            }
            const args = decided.ticket.arguments;
            let result: unknown;
            try {
                // Only the private copy of the arguments runs, never the object that LangGraph holds.
                result = await context.guard.inside(decided.ticket, () =>
                    original.call(tool, call !== null ? { ...call, args } : restore(args), withDecided(config, args), ...rest),
                );
            } catch (error) {
                raised(context, decided, error);
                throw error;
            }
            returned(context, decided.ticket, result);
            return result;
        };

    // A copy with the same class and the same members. `invoke` and `call` of every
    // LangChain tool lead to the tool's function; both ask the Guard first.
    const copy = Object.create(Object.getPrototypeOf(tool), Object.getOwnPropertyDescriptors(tool)) as Dict;
    for (const method of ['invoke', 'call']) {
        const original = tool[method];
        if (typeof original !== 'function') continue;
        Object.defineProperty(copy, method, { value: guarded(original as Method), writable: true, enumerable: false, configurable: true });
    }
    Object.defineProperty(copy, MARK, { value: true });
    return copy as T;
}

/**
 * Wrap LangChain tools so that the Guard checks every call.
 *
 * ```ts
 * const tools = guardTools([getWeather, sendEmail], {
 *     labels: { send_email: { risk: 'external' } },
 * });
 * ```
 *
 * The Guard reads the name of a tool, and its description when the tool is
 * not an MCP tool. For the tools of `MultiServerMCPClient`, give the names
 * of your servers in `mcpServers`.
 *
 * @throws TypeError at once for an entry that is not a LangChain tool, and
 *   for a tool without `invoke` that `allowWithoutInvoke` does not name: the
 *   Guard cannot check its calls.
 */
export function guardTools<T extends readonly unknown[]>(tools: T, options: GuardToolsOptions = {}): T {
    if (!Array.isArray(tools)) {
        throw new TypeError('pass the list of tools that you give to createAgent or to ToolNode. For a toolkit, pass toolkit.getTools().');
    }
    const onBlock = options.onBlock ?? 'return';
    if (onBlock !== 'return' && onBlock !== 'throw') throw new TypeError('onBlock must be "return" or "throw"');
    const allowed = options.allowWithoutInvoke;
    const guard = options.guard ?? defaultGuard();
    const context: Context = { guard, state: stateOf(guard), interrupts: options.interrupts === true };
    const wrapped = tools.map((tool: unknown) => {
        if (isObject(tool) && (tool as Record<symbol, unknown>)[MARK] === true) return tool;
        const name = isObject(tool) ? text(tool.name) : undefined;
        if (!isObject(tool) || name === undefined) {
            throw new TypeError(
                'LumoAuth Guard wraps LangChain tools: objects with a name and an invoke function. ' +
                    'For a toolkit, pass toolkit.getTools(). For a plain function, use guard.tool(name, fn).',
            );
        }
        if (typeof tool.invoke !== 'function') {
            const named = allowed === true || (Array.isArray(allowed) && allowed.includes(name));
            if (!named) {
                throw new TypeError(
                    `LumoAuth Guard cannot check the tool ${name}: it has no invoke function, so LangChain does not run it. ` +
                        'Name it in allowWithoutInvoke to pass it on unchanged.',
                );
            }
            return tool;
        }
        // A label that cannot be read fails here, not at the first call.
        return wrapTool(tool, name, context, toolInfo(guard, tool, name, options), onBlock);
    });
    return wrapped as unknown as T;
}

// ── The middleware ──────────────────────────────────────────────────────────

/**
 * The `configurable` values of the running task: the thread, and what LangGraph needs to pause.
 *
 * A current `langchain` puts them in the runtime of a hook. An older one
 * (1.1 was checked) does not: there they are read where LangChain keeps the
 * config of the running task.
 */
async function configurableOf(runtime: unknown): Promise<Dict> {
    if (isRecord(runtime) && isRecord(runtime.configurable)) return runtime.configurable;
    try {
        const config = (await loadSingletons()).AsyncLocalStorageProviderSingleton.getRunnableConfig();
        if (isRecord(config) && isRecord(config.configurable)) return config.configurable;
    } catch {
        // Without the values the Guard asks on its own channels, and the run is the run of the process.
    }
    return {};
}

async function threadOf(runtime: unknown): Promise<string | undefined> {
    const thread = (await configurableOf(runtime)).thread_id;
    return thread !== undefined && thread !== null && thread !== '' ? String(thread) : undefined;
}

/**
 * An agent middleware for `createAgent` of `langchain` that checks every
 * tool call of the agent.
 *
 * ```ts
 * import { createAgent } from 'langchain';
 * import { guardMiddleware } from '@lumoauth/agent/guard/langchain';
 *
 * const agent = createAgent({ model, tools, middleware: [guardMiddleware()] });
 * ```
 *
 * A tool that `guardTools` wrapped is checked by its own wrapper, once. The
 * middleware also names the Guard's run: one agent run, with its resumes, is
 * one run for the budget. Put it last in `middleware`.
 */
export function guardMiddleware(options: GuardMiddlewareOptions = {}): GuardMiddleware {
    const guard = options.guard ?? defaultGuard();
    const state = stateOf(guard);
    const context: Context = { guard, state, interrupts: options.interrupts === true };
    const middleware: GuardMiddleware = {
        name: 'LumoAuthGuard',
        // One agent run, with its resumes, is one run of the Guard. LangGraph does not run
        // `beforeAgent` again when it resumes a paused agent.
        async beforeAgent(_state: unknown, runtime: unknown): Promise<void> {
            const session = await threadOf(runtime);
            if (session !== undefined) state.startThreadRun(guard, session);
        },
        async afterAgent(_state: unknown, runtime: unknown): Promise<void> {
            const session = await threadOf(runtime);
            if (session !== undefined) state.endThreadRun(guard, session);
        },
        async wrapToolCall(request: unknown, handler: (request: unknown) => unknown): Promise<unknown> {
            const asked = isRecord(request) ? request : {};
            const tool = asked.tool;
            // `guardTools` wrapped this tool: it is checked there.
            if (isObject(tool) && (tool as Record<symbol, unknown>)[MARK] === true) return handler(request);
            const call = isRecord(asked.toolCall) ? asked.toolCall : {};
            const name = typeof call.name === 'string' ? call.name : '';
            const callId = text(call.id);
            let decided: Decided;
            try {
                const info = toolInfo(guard, tool, name, options);
                decided = await decide(context, info, call.args, callId, { configurable: await configurableOf(asked.runtime) });
            } catch (error) {
                if (!(error instanceof GuardError)) throw error;
                return refusal(error, name, callId ?? '', 'return');
            }
            let result: unknown;
            try {
                result = await guard.inside(decided.ticket, () => handler({ ...asked, toolCall: { ...call, args: decided.ticket.arguments } }));
            } catch (error) {
                raised(context, decided, error);
                throw error;
            }
            returned(context, decided.ticket, result);
            return result;
        },
    };
    Object.defineProperty(middleware, MIDDLEWARE_BRAND, { value: true, enumerable: true });
    Object.defineProperty(middleware, MARK, { value: true });
    return middleware;
}

// ── One task for each tool call ─────────────────────────────────────────────

/**
 * A routing function that sends every tool call of the last message to
 * `node` as a task of its own. Use it in place of `toolsCondition` in a
 * graph that you build yourself:
 *
 * ```ts
 * builder.addConditionalEdges('agent', toolCallTasks('tools'), ['tools', END]);
 * ```
 *
 * LangGraph runs a whole task again after a pause. With one task for each
 * call, a pause of one call does not run the other calls of the message a
 * second time, and every call that needs a person can wait at the same time.
 *
 * The state of the graph must be an object that holds the messages under
 * `messagesKey` (default `messages`), and `node` must be a `ToolNode`.
 */
export function toolCallTasks(node = 'tools', options: { messagesKey?: string } = {}): ToolCallRouter {
    const messagesKey = options.messagesKey ?? 'messages';
    return async function route(state: unknown): Promise<unknown> {
        if (!isRecord(state)) throw new TypeError(`toolCallTasks needs a graph state that is an object with the messages under "${messagesKey}"`);
        const graph = await loadLangGraph();
        const messages = state[messagesKey];
        const last: unknown = Array.isArray(messages) ? messages[messages.length - 1] : undefined;
        const calls: unknown = isObject(last) ? last.tool_calls : undefined;
        if (!Array.isArray(calls) || calls.length === 0) return graph.END;
        return calls.map((call) => new graph.Send(node, { ...state, lg_tool_call: call }));
    };
}

export { approve, deny };
export type { ApprovalInterrupt, ApprovalResume } from '../runtime';
