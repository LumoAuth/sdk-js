/**
 * LumoAuth Guard for the OpenAI Agents SDK for JavaScript (`@openai/agents`).
 *
 * ```ts
 * import { Agent, run } from '@openai/agents';
 * import { guardTools } from '@lumoauth/agent/guard/openai-agents';
 *
 * const agent = new Agent({ name: 'Support', tools: guardTools([getWeather, sendEmail, deleteCustomer]) });
 * const result = await run(agent, 'Check the weather in Oslo.');
 * ```
 *
 * `guardTools` takes the function tools that you give to an agent as `tools`
 * and returns function tools of the same shape. In each tool only `invoke`
 * is replaced, the one function that the SDK calls to run a function tool.
 * The Guard checks the call first. The tool's own `invoke` then gets a JSON
 * text made from the Guard's private copy of the arguments, never the text
 * that the SDK holds.
 *
 * A call that must not run returns `error.forModel()` as the output of the
 * tool, and the run goes on. The adapter throws nothing for a stop: the SDK
 * ends the whole run when `invoke` of a function tool throws.
 *
 * **Approvals.** By default the Guard asks through its own channels and the
 * tool call waits. With `interrupts: true` the SDK's own pause is used: the
 * run returns with `result.interruptions`. Show `interruptValue(item)` to
 * the person, answer with `approve(state, item)` or `reject(state, item)` of
 * this module, and run the state again. At resume the Guard checks the call
 * again and compares the arguments that are about to run with the arguments
 * that the person saw. A stored state whose arguments were changed does not
 * run. `state.approve(item)` alone does not release a call that the Guard
 * paused, and neither does `alwaysApprove`: the Guard takes an answer only
 * for the one call that the answer names.
 *
 * **MCP servers.** The tools of `mcpServers: [...]` never pass the tool
 * list. `guardMcpServer(guard, server)` makes the Guard check every tool
 * call of such a server.
 *
 * **Sessions and runs.** One `run()` is one Guard run: the budget of the
 * agent counts inside it. The SDK gives a tool no conversation id, so name
 * the session with the `session` option or with `guard.run(fn, { session })`.
 *
 * **Tool calls that this adapter does not check**
 *
 * - Hosted tools (web search, file search, code interpreter, image
 *   generation, hosted MCP, hosted shell). They run at OpenAI.
 * - The local shell tool, the computer tool and the apply-patch tool. Your
 *   code runs them, but not through `invoke`. Write such a tool as a
 *   function tool to have it checked.
 * - Handoffs. A handoff starts another agent and runs no tool.
 *   `guardTools` throws a `TypeError` for every object of these three kinds,
 *   so no tool is left unchecked without notice.
 * - The tools of an MCP server that was not given to `guardMcpServer`.
 * - A tool that was not in the list that you gave to `guardTools`, and the
 *   tools of another agent (a handoff target, or the agent behind
 *   `agent.asTool()`), unless those tools are wrapped too.
 *
 * This adapter was not tested with a realtime session
 * (`@openai/agents/realtime`).
 *
 * **Arguments.** The Guard checks the arguments as the model sent them. The
 * schema of the tool runs after the check, inside `invoke`. A schema that
 * changes a value, for example `z.string().trim()`, changes it after the
 * check, in the same way as code inside the tool. The tool's own
 * `needsApproval` function also gets the arguments as the model sent them:
 * the SDK keeps the parser of a tool under the `invoke` that it made.
 *
 * **Time limits.** The wait for an approval counts against `timeoutMs` of
 * the tool. When the time is over before a person answers, the tool does not
 * start.
 *
 * **Agents as tools.** A tool made with `agent.asTool()` is a function tool
 * and can be wrapped. Wrap the tools of the inner agent instead where you
 * can. The SDK calls an agent tool again each time its inner run was paused,
 * and the Guard checks each of these calls. A run that paused inside a
 * wrapped agent tool cannot be restored from a stored state.
 *
 * **Outcomes.** The outcome of a call is recorded as failed when the tool
 * threw and the SDK put its default error text in place of the result.
 *
 * **Support level: experimental.** This adapter works and has a test suite
 * against the real framework (`guard-tests/`). Its interface can change in
 * a minor version, and it has no reference application. The supported
 * adapter is the one for the Vercel AI SDK (`@lumoauth/agent/guard/ai-sdk`).
 *
 * This module imports nothing from `@openai/agents`. It was written for and
 * tested with `@openai/agents` 0.25.0.
 *
 * @packageDocumentation
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ToolInfo, ToolLabel } from '../core/classify';
import { ApprovalPending, GuardError, errorFor } from '../errors';
import { MARK } from '../plain';
import {
    Guard,
    approve as approveValue,
    deny as denyValue,
    type ApprovalInterrupt,
    type ApprovalResume,
    type CheckOptions,
    type PendingApproval,
    type Ticket,
} from '../runtime';
import { shared } from '../shared-state';

// ── Structural types: what this adapter reads of the SDK's objects ──────────

/** The run context that the SDK gives to a tool, as far as this adapter reads it. */
export interface RunContextLike {
    /** The context object that you passed to `run()`. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    context?: any;
}

/** One item of `result.interruptions`, as far as this adapter reads it. */
export interface InterruptionLike {
    rawItem?: unknown;
    name?: string;
}

/** A `RunState` of the SDK, as far as this adapter uses it. */
export interface RunStateLike {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    approve(item: any, options?: any): void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reject(item: any, options?: any): void;
}

/** A local MCP server object of the SDK, as far as this adapter uses it. */
export interface McpServerLike {
    readonly name: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listTools(...args: any[]): Promise<any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    callTool(toolName: string, args: any, ...rest: any[]): Promise<any>;
}

export interface GuardToolsOptions {
    /** The `Guard`. Default: the Guard of the stored enrollment. */
    guard?: Guard;
    /** By tool name, what you state about a tool. A label wins over what the Guard reads from the name. */
    labels?: Readonly<Record<string, ToolLabel>>;
    /**
     * The conversation that a call belongs to, from the run context of the
     * call, for example `(runContext) => runContext.context.threadId`.
     * Default: the session of `guard.run`, else the run.
     */
    session?: (runContext: RunContextLike) => string | undefined;
    /**
     * Pause the run with the SDK's tool approval when the Guard asks a
     * person, in place of an approval that the Guard collects itself.
     *
     * The run then returns with `result.interruptions`. Answer each item
     * with `approve(state, item)` or `reject(state, item)` of this module and
     * call `run(agent, state)` again. When another process resumes the run,
     * store `interruptValue(item)` next to the state and pass it as
     * `request`.
     */
    interrupts?: boolean;
}

export interface GuardMcpServerOptions {
    /** By tool name on the server, what you state about a tool. */
    labels?: Readonly<Record<string, ToolLabel>>;
    /** The conversation that a call belongs to. See `GuardToolsOptions.session`. */
    session?: (runContext: RunContextLike) => string | undefined;
}

export interface AnswerOptions {
    /** The `Guard` that wrapped the tools. Default: the Guard of the stored enrollment. */
    guard?: Guard;
    /**
     * The value of `interruptValue(item)` that you stored with the state.
     * Needed when the process that resumes the run is not the process that
     * paused it. It carries the Guard's seal of the call that the person saw.
     */
    request?: unknown;
}

type Invoke = (runContext: unknown, input: string, details?: unknown) => Promise<unknown>;
type NeedsApproval = (runContext: unknown, input: unknown, callId?: string) => Promise<boolean>;

interface FunctionToolShape {
    type: 'function';
    name: string;
    description?: unknown;
    invoke: Invoke;
    needsApproval?: unknown;
    parameters?: unknown;
}

/** A call that the SDK paused because the Guard asks a person. */
interface Paused {
    pending: PendingApproval;
    info: ToolInfo;
    arguments: unknown;
    session: string;
    run: string;
}

const MAX_KEPT = 1000;
/** The start of the text that the SDK gives to the model when a function tool threw and has no error function of its own. */
const SDK_DEFAULT_TOOL_ERROR = 'An error occurred while running the tool.';
/** The SDK marks the `invoke` of a function tool that it made from the tool of an MCP server. */
const MCP_TOOL_SOURCE = Symbol.for('openai.agents.core.mcpToolSource');
const NO_ANSWER =
    'This call needs approval, and the Guard has no answer of a person for it. ' +
    'Answer with approve(state, item) of @lumoauth/agent/guard/openai-agents, and pass request ' +
    '(the stored value of interruptValue) when another process paused the run. ' +
    'state.approve(item) and alwaysApprove do not tell the Guard which call the person saw.';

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

    get(key: string): V | undefined {
        return this.entries.get(key);
    }

    take(key: string): V | undefined {
        const value = this.entries.get(key);
        this.entries.delete(key);
        return value;
    }
}

interface Registry {
    register(target: object, held: string): void;
}

/** What the adapter keeps for one Guard. */
class State {
    /** The run context of one `run()` and the Guard run that stands for it. */
    private readonly runs = new WeakMap<object, string>();
    private readonly ended: Registry | null;
    /** By run: the session that a resumed run took over from the paused call. */
    readonly sessions = new Bounded<string>();
    /** By run and call id: the result of the check in `needsApproval`, for `invoke` of the same pass. */
    readonly decided: Bounded<Ticket | GuardError>;
    /** By call id: the call that waits for a person. */
    readonly paused = new Bounded<Paused>();
    /** By call id: the answer that `approve()` of this module recorded. */
    readonly answers = new Bounded<ApprovalResume>();
    /** By tool name: the tool as it was described to the Guard. */
    readonly infos = new Map<string, ToolInfo>();

    constructor(guard: Guard) {
        this.decided = new Bounded<Ticket | GuardError>((entry) => {
            // The call of this ticket never reached `invoke`: its budget step goes back.
            if (!(entry instanceof GuardError)) guard.release(entry as Ticket);
        });
        const Finalization = (globalThis as { FinalizationRegistry?: new (done: (held: string) => void) => Registry }).FinalizationRegistry;
        // When the SDK drops the context of a run, the Guard drops the counters of that run.
        this.ended = typeof Finalization === 'function' ? new Finalization((run) => guard.endRun(run)) : null;
    }

    /**
     * The Guard run of one `run()`. The SDK gives a tool no run id. Every
     * tool call of one `run()` gets the same run context object, and so does
     * the resume of a paused run in the same process.
     */
    run(runContext: unknown): string | undefined {
        if (typeof runContext !== 'object' || runContext === null) return undefined;
        let key = this.runs.get(runContext);
        if (key === undefined) {
            key = `openai-agents-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
            this.runs.set(runContext, key);
            this.ended?.register(runContext, key);
        }
        return key;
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

function defaultGuard(): Guard {
    const state = shared();
    if (state.defaultGuard === null || state.defaultGuard === undefined) state.defaultGuard = new Guard();
    return state.defaultGuard as Guard;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorName(error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    return (name || 'Error').slice(0, 64);
}

/** The arguments of a call as an object. Anything else is returned as it is, and the Guard stops that call. */
function parse(input: unknown): unknown {
    if (input === undefined || input === null || input === '') return {};
    if (typeof input !== 'string') return input;
    try {
        return JSON.parse(input);
    } catch {
        return input;
    }
}

function callIdOf(details: unknown): string | undefined {
    const toolCall = isRecord(details) ? details.toolCall : undefined;
    const callId = isRecord(toolCall) ? toolCall.callId : undefined;
    return typeof callId === 'string' && callId ? callId : undefined;
}

function signalOf(details: unknown): AbortSignal | undefined {
    const signal = isRecord(details) ? details.signal : undefined;
    return typeof signal === 'object' && signal !== null && 'aborted' in signal ? (signal as AbortSignal) : undefined;
}

function sessionOf(
    state: State,
    option: ((runContext: RunContextLike) => string | undefined) | undefined,
    runContext: unknown,
    run: string | undefined,
): string | undefined {
    if (option !== undefined && isRecord(runContext)) {
        const value = option(runContext as RunContextLike);
        if (value) return String(value);
    }
    return run !== undefined ? state.sessions.get(run) : undefined;
}

function checkOptions(session: string | undefined, run: string | undefined, callId: string | undefined): CheckOptions {
    return { ...(session ? { session } : {}), ...(run ? { run } : {}), ...(callId ? { callId } : {}) };
}

function describe(value: unknown): string {
    if (isRecord(value) && typeof value.type === 'string') return `a tool of the type "${value.type}"`;
    if (typeof value === 'object' && value !== null) return `an object of the class ${value.constructor?.name ?? 'Object'}`;
    return `a value of the type ${typeof value}`;
}

/** Why `guardTools` cannot check this object. */
function refuse(value: unknown): never {
    const name = isRecord(value) && typeof value.name === 'string' ? ` ${value.name}` : '';
    if (isRecord(value) && value.type === 'hosted_tool') {
        throw new TypeError(
            `LumoAuth Guard cannot check the hosted tool${name}: it runs at OpenAI, not in your process. ` +
                'Leave it out of guardTools(...) and add it to the agent yourself.',
        );
    }
    if (isRecord(value) && (value.type === 'shell' || value.type === 'computer' || value.type === 'apply_patch')) {
        throw new TypeError(
            `LumoAuth Guard cannot check the ${String(value.type)} tool${name}: the SDK does not run it as a function tool. ` +
                'Leave it out of guardTools(...) and add it to the agent yourself, or write it as a function tool.',
        );
    }
    if (typeof value === 'object' && value !== null && typeof (value as McpServerLike).callTool === 'function') {
        throw new TypeError(
            'LumoAuth Guard cannot wrap an MCP server as a tool. Call guardMcpServer(guard, server) and give the server to the agent as mcpServers.',
        );
    }
    if (typeof value === 'object' && value !== null && ('onInvokeHandoff' in value || 'handoffs' in value)) {
        throw new TypeError(
            'LumoAuth Guard cannot check a handoff or an agent: a handoff runs no tool. ' +
                'Leave it out of guardTools(...), and wrap the tools of the other agent.',
        );
    }
    throw new TypeError(
        `LumoAuth Guard cannot check ${describe(value)}: guardTools takes the function tools of the OpenAI Agents SDK (tool({...})).`,
    );
}

function isFunctionTool(value: unknown): value is FunctionToolShape {
    return isRecord(value) && value.type === 'function' && typeof value.name === 'string' && typeof value.invoke === 'function';
}

// ── Function tools ──────────────────────────────────────────────────────────

/**
 * Wrap the function tools of the OpenAI Agents SDK so that the Guard checks every call.
 *
 * ```ts
 * const tools = guardTools([getWeather, sendEmail], {
 *     labels: { send_email: { risk: 'external' } },
 * });
 * const agent = new Agent({ name: 'Support', tools });
 * ```
 *
 * The Guard reads the `name` and the `description` of each tool.
 *
 * @throws TypeError at once for an object that is not a function tool (a
 *   hosted tool, the shell, computer and apply-patch tools, a handoff, an MCP
 *   server), and for a function tool that the SDK made from the tool of an
 *   MCP server: guard that server with `guardMcpServer`.
 */
export function guardTools<T extends readonly unknown[]>(tools: T, options: GuardToolsOptions = {}): T {
    if (!Array.isArray(tools)) throw new TypeError('pass the list of tools that you give to the agent: [tool, ...]');
    if (options.session !== undefined && typeof options.session !== 'function') {
        throw new TypeError('session must be a function that takes the run context and returns an id');
    }
    const guard = options.guard ?? defaultGuard();
    const state = stateOf(guard);
    const interrupts = options.interrupts === true;
    return tools.map((tool) => {
        if (!isFunctionTool(tool)) refuse(tool);
        const original = tool as FunctionToolShape;
        if ((original.invoke as unknown as Record<symbol, unknown>)[MARK] === true) return original;
        if (Object.getOwnPropertyDescriptor(original.invoke, MCP_TOOL_SOURCE) !== undefined) {
            throw new TypeError(
                `LumoAuth Guard does not wrap ${original.name} here: the SDK made this tool from an MCP server. ` +
                    'Call guardMcpServer(guard, server) for that server; it checks every tool call of the server.',
            );
        }
        const label =
            options.labels && Object.prototype.hasOwnProperty.call(options.labels, original.name) ? options.labels[original.name] : undefined;
        const info = guard.describeTool({
            name: original.name,
            description: typeof original.description === 'string' ? original.description : '',
            label,
            parameters: original.parameters,
        });
        state.infos.set(original.name, info);
        return wrapFunctionTool(guard, state, original, info, interrupts, options.session);
    }) as unknown as T;
}

function wrapFunctionTool(
    guard: Guard,
    state: State,
    original: FunctionToolShape,
    info: ToolInfo,
    interrupts: boolean,
    session: ((runContext: RunContextLike) => string | undefined) | undefined,
): FunctionToolShape {
    const ownPolicy = original.needsApproval;

    /** The ticket of a call that the SDK is about to run. Throws a `GuardError`. */
    const admit = async (runContext: unknown, args: unknown, callId: string | undefined): Promise<Ticket> => {
        const run = state.run(runContext);
        const decided = run !== undefined && callId !== undefined ? state.decided.take(`${run}\n${callId}`) : undefined;
        if (decided instanceof GuardError) throw decided;
        if (decided !== undefined) {
            // Checked in needsApproval. The SDK hands the arguments over again now.
            const ticket = decided as Ticket;
            if (!guard.sameCall(ticket, args)) {
                guard.release(ticket);
                guard.verify(ticket, args);
            }
            return ticket;
        }
        if (!interrupts) return guard.check(info, args, checkOptions(sessionOf(state, session, runContext, run), run, callId));
        const paused = callId !== undefined ? state.paused.take(callId) : undefined;
        const answer = callId !== undefined ? state.answers.take(callId) : undefined;
        if (paused !== undefined && run !== undefined && session === undefined && state.sessions.get(run) === undefined) {
            state.sessions.set(run, paused.session);
        }
        const options = checkOptions(sessionOf(state, session, runContext, run), run, callId);
        if (answer !== undefined) {
            // The Guard takes the answer only for the call that the person was shown: the same digest.
            // The answer is the object of approve(), which names the call by id and digest. It is read
            // also when the call needs no approval any more.
            return guard.resolve(answer, info, args, { ...options, requireDigest: true, returned: true });
        }
        try {
            return await guard.begin(info, args, options);
        } catch (error) {
            if (!(error instanceof ApprovalPending)) throw error;
            const pending = (error as ApprovalPending<PendingApproval>).pending;
            // The SDK runs the call, and the Guard has no answer of a person for it.
            try {
                const ticket = await guard.resolve(undefined, info, args, options);
                guard.release(ticket);
            } catch (settled) {
                if (!(settled instanceof GuardError)) throw settled;
            }
            throw errorFor('approval_unavailable', NO_ANSWER, {
                tool: info.name,
                capability: pending.request.capability,
                risk: pending.request.risk,
            });
        }
    };

    const invoke = async function guardedInvoke(this: unknown, runContext: unknown, input: string, details?: unknown): Promise<unknown> {
        const callId = callIdOf(details);
        const args = parse(input);
        let ticket: Ticket;
        try {
            ticket = await admit(runContext, args, callId);
        } catch (error) {
            if (!(error instanceof GuardError)) throw error;
            return (error as GuardError).forModel();
        }
        const signal = signalOf(details);
        if (signal?.aborted) {
            // The SDK gave up this call while the Guard waited for a person: the tool does not start now.
            guard.release(ticket);
            throw signal.reason ?? new Error('The tool call was cancelled.');
        }
        let output: unknown;
        try {
            // Only the private copy of the arguments runs, never the text that the SDK holds.
            output = await guard.inside(ticket, () => original.invoke.call(original, runContext, JSON.stringify(ticket.arguments), details));
        } catch (error) {
            guard.finish(ticket, { outcome: 'failed', errorCode: errorName(error) });
            throw error;
        }
        if (typeof output === 'string' && output.startsWith(SDK_DEFAULT_TOOL_ERROR)) guard.finish(ticket, { outcome: 'failed', errorCode: 'ToolError' });
        else guard.finish(ticket);
        return output;
    };
    Object.defineProperty(invoke, MARK, { value: true });

    const needsApproval: NeedsApproval = async (runContext, input, callId) => {
        const own = async (): Promise<boolean> =>
            typeof ownPolicy === 'function' ? Boolean(await (ownPolicy as NeedsApproval).call(original, runContext, input, callId)) : ownPolicy === true;
        const id = typeof callId === 'string' && callId ? callId : undefined;
        const run = state.run(runContext);
        const key = run !== undefined && id !== undefined ? `${run}\n${id}` : undefined;
        let ticket: Ticket;
        try {
            ticket = await guard.begin(info, input, checkOptions(sessionOf(state, session, runContext, run), run, id));
        } catch (error) {
            if (error instanceof ApprovalPending) {
                const pending = (error as ApprovalPending<PendingApproval>).pending;
                if (id === undefined) {
                    // Without the id of the call no answer can be bound to it: invoke checks the call, and it cannot pause.
                    return false;
                }
                state.paused.set(id, { pending, info, arguments: structuredClone(input), session: pending.session, run: pending.run });
                return true;
            }
            if (!(error instanceof GuardError)) throw error;
            // invoke gives the refusal to the model. The run does not pause for a call that must not run.
            if (key !== undefined) state.decided.set(key, error as GuardError);
            return false;
        }
        let pause: boolean;
        try {
            pause = await own();
        } catch (error) {
            guard.release(ticket);
            throw error;
        }
        if (pause || key === undefined) {
            // The tool's own rule pauses the run, or the call has no id: the Guard checks the call again in invoke.
            guard.release(ticket);
            return pause;
        }
        state.decided.set(key, ticket);
        return false;
    };

    // A copy with the same prototype and the same members; only `invoke` differs, and `needsApproval` with interrupts.
    const descriptors = Object.getOwnPropertyDescriptors(original) as Record<string | symbol, PropertyDescriptor>;
    descriptors.invoke = { value: invoke, writable: true, enumerable: true, configurable: true };
    if (interrupts) descriptors.needsApproval = { value: needsApproval, writable: true, enumerable: true, configurable: true };
    return Object.create(Object.getPrototypeOf(original), descriptors) as FunctionToolShape;
}

// ── Paused runs (interrupts: true) ──────────────────────────────────────────

function callIdOfItem(item: unknown): string | undefined {
    const raw = isRecord(item) ? item.rawItem : undefined;
    const callId = isRecord(raw) ? raw.callId : undefined;
    return typeof callId === 'string' && callId ? callId : undefined;
}

/**
 * What the Guard asks for one item of `result.interruptions`.
 *
 * Returns an object with `title` and `description` (the text to show to the
 * person, built by the Guard from the tool name and the arguments), `tool`,
 * `capability`, `risk`, and the digest and the seal of the call. It holds no
 * argument values beyond that text, so it can be stored next to the state.
 * Returns `undefined` when the Guard did not pause this call (the tool's own
 * `needsApproval` did), and in a process that did not pause the run.
 */
export function interruptValue(item: InterruptionLike, options: { guard?: Guard } = {}): ApprovalInterrupt | undefined {
    const callId = callIdOfItem(item);
    if (callId === undefined) return undefined;
    return stateOf(options.guard ?? defaultGuard()).paused.get(callId)?.pending.asInterrupt();
}

/**
 * Approve one interruption on a `RunState`, and tell the Guard which call the person saw.
 *
 * ```ts
 * for (const item of result.interruptions) approve(result.state, item);
 * const next = await run(agent, result.state);
 * ```
 *
 * A call that the Guard paused runs only after this function. In a process
 * that did not pause the run, pass `request`: the value of
 * `interruptValue(item)` that you stored with the state. `remember: true`
 * keeps the answer for the session, where the Guard allows that.
 */
export function approve(state: RunStateLike, item: InterruptionLike, options: AnswerOptions & { remember?: boolean } = {}): void {
    const guard = options.guard ?? defaultGuard();
    const callId = callIdOfItem(item);
    const value = options.request ?? interruptValue(item, { guard });
    if (callId !== undefined && value !== undefined && value !== null) {
        stateOf(guard).answers.set(callId, approveValue(value, { remember: options.remember === true }));
    }
    state.approve(item);
}

/**
 * Reject one interruption on a `RunState`, and tell the Guard that a person refused.
 *
 * `state.reject(item)` alone never reaches the tool, so the Guard gets no
 * notice of it. This function rejects the item at once with the Guard's
 * refusal text for the model, or with `message`. The promise ends when the
 * Guard has recorded the refusal, which counts for the approval limits of
 * the session.
 */
export async function reject(state: RunStateLike, item: InterruptionLike, options: AnswerOptions & { message?: string } = {}): Promise<void> {
    const guard = options.guard ?? defaultGuard();
    const adapter = stateOf(guard);
    const callId = callIdOfItem(item);
    const paused = callId !== undefined ? adapter.paused.take(callId) : undefined;
    if (callId !== undefined) adapter.answers.take(callId);
    const raw = isRecord(item) ? item.rawItem : undefined;
    const name = isRecord(raw) && typeof raw.name === 'string' ? raw.name : typeof item?.name === 'string' ? item.name : undefined;
    const value = paused !== undefined ? paused.pending.asInterrupt() : options.request;
    const info = paused !== undefined ? paused.info : name !== undefined ? adapter.infos.get(name) : undefined;
    const known = callId !== undefined && info !== undefined && value !== undefined && value !== null;
    // The SDK gets the refusal first and in this same step, so a caller that does not wait still has it.
    const text = options.message ?? (known ? errorFor('approval_refused', 'A person refused this call.', { tool: info.name }).forModel() : undefined);
    if (text === undefined) state.reject(item);
    else state.reject(item, { message: text });
    if (!known) return;
    const args = paused !== undefined ? paused.arguments : parse(isRecord(raw) ? raw.arguments : undefined);
    try {
        await guard.resolve(denyValue(value), info, args, {
            callId,
            ...(paused !== undefined ? { session: paused.session, run: paused.run } : {}),
            channel: 'openai-agents',
        });
    } catch (error) {
        if (!(error instanceof GuardError)) throw error;
    }
}

// ── MCP servers attached with mcpServers: [...] ─────────────────────────────

interface Inside {
    server: object;
    name: string;
    ticket: Ticket;
}

/** The guarded call that is running now: `callTool` of the SDK's servers calls `callToolResult` of the same object. */
const INSIDE = new AsyncLocalStorage<Inside>();

function refusalResult(text: string): { content: Array<{ type: 'text'; text: string }>; isError: true } {
    return { content: [{ type: 'text', text }], isError: true };
}

/** The content list of a refusal, marked as an MCP error in the way the SDK marks its own lists. */
function refusalContent(text: string): unknown {
    const content = [{ type: 'text', text }];
    Object.defineProperty(content, 'isError', { value: true, enumerable: false, configurable: true });
    return content;
}

/**
 * Make the Guard check every tool call of a local MCP server object. Returns the same object.
 *
 * ```ts
 * const server = guardMcpServer(guard, new MCPServerStdio({ name: 'files', fullCommand: '...' }));
 * const agent = new Agent({ name: 'Support', mcpServers: [server] });
 * ```
 *
 * The SDK turns the tools of `mcpServers: [...]` into function tools on each
 * turn, so they never pass `guardTools`. Every such call ends in
 * `server.callTool(name, args)` or `server.callToolResult(name, args)`. This
 * function replaces both on the server object: the Guard checks the call
 * first, and the server gets the Guard's private copy of the arguments. A
 * stopped call returns an MCP error result with the refusal text, which the
 * SDK gives to the model.
 *
 * The check is on the object, so every agent that uses it is covered.
 * Approvals go through the Guard's own channels; the SDK's pause is not used
 * here. `labels` maps a tool name on the server to its label.
 *
 * @throws TypeError when the object has no `callTool` and `listTools`, or
 *   when its methods cannot be replaced.
 */
export function guardMcpServer<T extends McpServerLike>(guard: Guard, server: T, options: GuardMcpServerOptions = {}): T {
    if (!(guard instanceof Guard) && typeof (guard as Guard | undefined)?.check !== 'function') {
        throw new TypeError('guardMcpServer takes the Guard first: guardMcpServer(guard, server)');
    }
    if (typeof server !== 'object' || server === null || typeof server.callTool !== 'function' || typeof server.listTools !== 'function') {
        throw new TypeError('guardMcpServer takes an MCP server object of the OpenAI Agents SDK (it needs callTool and listTools)');
    }
    if (options.session !== undefined && typeof options.session !== 'function') {
        throw new TypeError('session must be a function that takes the run context and returns an id');
    }
    const target = server as unknown as Record<string | symbol, unknown>;
    if (target[MARK] === true) return server;
    const state = stateOf(guard);
    const labels = options.labels;
    const innerCall = server.callTool;
    const innerList = server.listTools;
    const innerResult = typeof target.callToolResult === 'function' ? (target.callToolResult as McpServerLike['callTool']) : undefined;
    const innerResolver = typeof target.toolMetaResolver === 'function' ? (target.toolMetaResolver as (context: unknown) => unknown) : undefined;
    /** The tool definitions that the server listed, by name. */
    const listed = new Map<string, Record<string, unknown>>();
    /** The run context of a call, by the arguments object that the SDK hands to the meta resolver and then to callTool. */
    const contexts = new WeakMap<object, unknown>();

    const infoFor = (toolName: string): ToolInfo => {
        const definition = listed.get(toolName);
        const label = labels && Object.prototype.hasOwnProperty.call(labels, toolName) ? labels[toolName] : undefined;
        return guard.describeTool({
            name: toolName,
            description: typeof definition?.description === 'string' ? definition.description : '',
            annotations: isRecord(definition?.annotations) ? definition.annotations : null,
            label,
            server: String(server.name),
            parameters: definition?.inputSchema,
        });
    };

    const listTools = async function guardedListTools(this: unknown, ...args: unknown[]): Promise<unknown> {
        const tools = await innerList.apply(server, args);
        if (Array.isArray(tools)) {
            for (const definition of tools) {
                if (isRecord(definition) && typeof definition.name === 'string') listed.set(definition.name, definition);
            }
        }
        return tools;
    };

    const toolMetaResolver = function guardedToolMetaResolver(this: unknown, context: unknown): unknown {
        // The SDK calls this with the run context right before callTool, with the same arguments object.
        if (isRecord(context) && typeof context.arguments === 'object' && context.arguments !== null) {
            contexts.set(context.arguments, context.runContext);
        }
        return innerResolver !== undefined ? innerResolver.call(server, context) : undefined;
    };

    /** One guarded call of `inner`, which is `callTool` or `callToolResult` of the server. */
    const guarded = async (
        inner: McpServerLike['callTool'],
        refusal: (text: string) => unknown,
        failed: (result: unknown) => boolean,
        toolName: string,
        args: unknown,
        rest: unknown[],
    ): Promise<unknown> => {
        const given = args === null || args === undefined ? {} : args;
        const outer = INSIDE.getStore();
        if (outer !== undefined && outer.server === server && outer.name === toolName && guard.sameCall(outer.ticket, given)) {
            // callTool of this server calls callToolResult for the same call: it is checked already.
            return inner.call(server, toolName, args, ...rest);
        }
        const runContext = typeof args === 'object' && args !== null ? contexts.get(args) : undefined;
        const run = state.run(runContext);
        let ticket: Ticket;
        try {
            ticket = await guard.check(infoFor(toolName), given, checkOptions(sessionOf(state, options.session, runContext, run), run, undefined));
        } catch (error) {
            if (!(error instanceof GuardError)) throw error;
            return refusal((error as GuardError).forModel());
        }
        let result: unknown;
        try {
            result = await guard.inside(ticket, () =>
                INSIDE.run({ server, name: toolName, ticket }, () => inner.call(server, toolName, ticket.arguments, ...rest)),
            );
        } catch (error) {
            guard.finish(ticket, { outcome: 'failed', errorCode: errorName(error) });
            throw error;
        }
        if (failed(result)) guard.finish(ticket, { outcome: 'failed', errorCode: 'McpToolError' });
        else guard.finish(ticket);
        return result;
    };

    const isError = (result: unknown): boolean => typeof result === 'object' && result !== null && (result as { isError?: unknown }).isError === true;
    const callTool = function guardedCallTool(this: unknown, toolName: string, args: unknown, ...rest: unknown[]): Promise<unknown> {
        return guarded(innerCall, refusalContent, isError, toolName, args, rest);
    };
    const callToolResult = function guardedCallToolResult(this: unknown, toolName: string, args: unknown, ...rest: unknown[]): Promise<unknown> {
        return guarded(innerResult as McpServerLike['callTool'], refusalResult, isError, toolName, args, rest);
    };

    const replace = (name: string, value: unknown): void => {
        try {
            Object.defineProperty(target, name, { value, writable: true, enumerable: false, configurable: true });
        } catch {
            // Checked below.
        }
        if (target[name] !== value) {
            throw new TypeError(`LumoAuth Guard cannot guard this MCP server: its member ${name} cannot be replaced.`);
        }
    };
    // First the two functions that run a tool: a server that keeps one of them unguarded is refused.
    replace('callTool', callTool);
    if (innerResult !== undefined) replace('callToolResult', callToolResult);
    replace('listTools', listTools);
    replace('toolMetaResolver', toolMetaResolver);
    Object.defineProperty(target, MARK, { value: true, enumerable: false, configurable: true });
    return server;
}

export type { ApprovalInterrupt, Guard } from '../runtime';
