/**
 * LumoAuth Guard for the Vercel AI SDK (`ai`).
 *
 * ```ts
 * import { generateText } from 'ai';
 * import { guardTools } from '@lumoauth/agent/guard/ai-sdk';
 *
 * const tools = guardTools({ getWeather, sendEmail, deleteCustomer });
 * const result = await generateText({ model, tools, prompt });
 * ```
 *
 * `guardTools` takes the object that you give to `generateText` or
 * `streamText` as `tools`, and returns an object of the same shape. In each
 * tool only `execute` is replaced: the Guard checks the call first, and the
 * tool's own `execute` runs only for a call that may run, with a private copy
 * of the input that the Guard checked. The input schema, the description and
 * every other member stay as they were.
 *
 * A call that must not run throws its `GuardError` inside `execute`. The AI
 * SDK reports it to the model as a failed tool call (a `tool-error` part),
 * and the run goes on. The text that the model gets is `error.forModel()`.
 *
 * **Tool calls that this adapter does not check**
 *
 * - A tool without `execute`. The AI SDK does not run such a tool: your own
 *   code runs it, in the browser (`onToolCall`) or after `generateText`
 *   returned. `guardTools` throws for such a tool unless you name it in
 *   `allowWithoutExecute`, and then it is returned unchanged.
 * - A tool that the model provider runs on its own servers (for example a
 *   web search or a code execution tool of the provider). It has no
 *   `execute` either.
 * - A tool that was not in the object that you gave to `guardTools`, for
 *   example one that `prepareStep` adds later.
 * - The callbacks `onInputStart`, `onInputDelta` and `onInputAvailable` of a
 *   tool. The AI SDK calls them with the model's input before `execute`,
 *   also for a call that the Guard then blocks.
 * - The tool calls of a sub-agent, unless the tools of that sub-agent are
 *   wrapped too.
 *
 * **Support level: supported.** This is the adapter that LumoAuth maintains
 * first. Its reference application is the Next.js agent starter
 * (`npx create-lumo-agent`), and its test suite runs against the real `ai`
 * package in CI before every release (`guard-tests/ai-sdk`).
 *
 * This module imports nothing from `ai`. It was written for and tested with
 * `ai` 7.
 *
 * @packageDocumentation
 */

import type { ApprovalRequested } from '../approvals';
import type { ToolInfo, ToolLabel } from '../core/classify';
import { REASONS } from '../core/decide';
import { ApprovalPending, GuardError, errorFor } from '../errors';
import { MARK } from '../plain';
import { Guard, approve, deny, type ApprovalInterrupt, type CheckOptions, type Ticket } from '../runtime';
import { shared } from '../shared-state';

/** What the AI SDK gives to `execute` and to an approval function, as far as this adapter reads it. */
export interface ToolCallOptions {
    /** The AI SDK's id of the tool call. */
    toolCallId?: string;
    /** The messages of the request. */
    messages?: readonly unknown[];
    /** The context of the tool (`context` in `execute`, `toolContext` in an approval function). */
    context?: unknown;
}

/** Where the approval requests of paused runs are kept. See `interrupts`. */
export interface ApprovalStore {
    /** Keep the value for a tool call id. */
    put(toolCallId: string, value: ApprovalInterrupt): void | Promise<void>;
    /** Return the value of a tool call id and remove it, in one step. `undefined` when there is none. */
    take(toolCallId: string): unknown | Promise<unknown>;
}

/**
 * What the Guard decided about one tool call, for your own interface.
 *
 * - `allowed`: the call ran without a question.
 * - `waiting`: a person is asked, and the call waits for the answer.
 * - `approved`, `refused`, `expired`: the answer of the person.
 * - `blocked`: a rule stopped the call. It did not run.
 */
export interface ToolDecision {
    /** The name of the tool. */
    tool: string;
    /** The AI SDK's id of the tool call, when the SDK gave one. */
    toolCallId: string | null;
    status: 'allowed' | 'waiting' | 'approved' | 'refused' | 'expired' | 'blocked';
    /** The reason code, for example `granted`, `not_granted`, `hard_rule` or `approval_refused`. */
    reason: string;
    /** The reason as a sentence. For a call that did not run, it is the message of the `GuardError`. */
    message: string;
    /** The capability that the call needs. */
    capability: string;
    /** The risk tier of the tool. */
    risk: string;
    /** With `waiting`: the page in LumoAuth where the agent's owner answers. Null for every other status, and for a channel without a page. */
    approvalUrl: string | null;
    /** With `waiting`: where LumoAuth sent the request (`inbox`, `push`, `slack`, `discord`). */
    delivery: readonly string[];
}

export interface GuardToolsOptions {
    /** The `Guard`. Default: the Guard of the stored enrollment. */
    guard?: Guard;
    /**
     * Called with each decision of the Guard about a call of these tools, so
     * that your interface can show it: once for a call that ran or was
     * blocked, and twice for a call that asked a person (`waiting`, then the
     * answer). An error of this function changes nothing for the call.
     *
     * `waiting` is reported when the Guard asks the person itself. With
     * `interrupts` the AI SDK's `tool-approval-request` takes its place.
     */
    onDecision?: (decision: ToolDecision) => void;
    /** By tool name, what you state about a tool. A label wins over what the Guard reads from the name. */
    labels?: Readonly<Record<string, ToolLabel>>;
    /** The MCP server that these tools come from, when they come from one. */
    server?: string;
    /**
     * `'throw'` (default) throws the `GuardError` of a call that must not
     * run; the AI SDK reports it to the model as a failed tool call.
     * `'return'` returns `error.forModel()` as the result of the tool.
     */
    onBlock?: 'throw' | 'return';
    /**
     * The conversation that a call belongs to. The AI SDK gives a tool no
     * conversation id, so take it from the context that you pass to the SDK.
     * Default: the session of `guard.run`, else the run.
     */
    session?: (options: ToolCallOptions) => string | undefined;
    /**
     * The names of tools without `execute` that are returned unchanged, or
     * `true` for all of them. The Guard does not check the calls of such a
     * tool. Without this option a tool without `execute` is refused.
     */
    allowWithoutExecute?: boolean | readonly string[];
    /**
     * Pause the run for a person with the AI SDK's own approval flow, in
     * place of an approval that the Guard collects itself. Also give
     * `toolApproval: toolApproval(tools)` to `generateText` or `streamText`.
     *
     * A call that needs a person then ends the step with a
     * `tool-approval-request`. Your application shows it and sends the
     * answer as a `tool-approval-response`. At resume the Guard checks the
     * call again and compares the input that is about to run with the input
     * of the request: a call that changed does not run.
     *
     * `true` keeps the requests in the memory of this process. Give a store
     * when another process can resume the run. The value that is stored
     * carries a seal of the Guard and holds no argument values.
     */
    interrupts?: boolean | { store: ApprovalStore };
}

/** The answer of an approval function of the AI SDK. */
export type ApprovalStatus = undefined | { type: 'approved' } | { type: 'denied'; reason: string } | { type: 'user-approval'; reason: string };

/** An approval function for one tool, in the form that `toolApproval` of `generateText` takes. */
export type ToolApprovalFunction = (input: unknown, options: Record<string, unknown>) => Promise<ApprovalStatus>;

type Execute = (input: unknown, options?: unknown, ...rest: unknown[]) => unknown;

interface Kept {
    ticket?: Ticket;
    stop?: GuardError;
}

const MAX_KEPT = 1000;

/** The approval function of each wrapped tool. */
const APPROVALS = new WeakMap<object, ToolApprovalFunction>();

function defaultGuard(): Guard {
    const state = shared();
    if (state.defaultGuard === null || state.defaultGuard === undefined) state.defaultGuard = new Guard();
    return state.defaultGuard as Guard;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
    return typeof value === 'object' && value !== null && typeof (value as Record<symbol, unknown>)[Symbol.asyncIterator] === 'function';
}

function errorName(error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    return (name || 'Error').slice(0, 64);
}

/** A map that keeps the newest entries only. An entry that was dropped is decided again. */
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

    has(key: string): boolean {
        return this.entries.has(key);
    }
}

class MemoryStore implements ApprovalStore {
    private readonly values = new Bounded<ApprovalInterrupt>();

    put(toolCallId: string, value: ApprovalInterrupt): void {
        this.values.set(toolCallId, value);
    }

    take(toolCallId: string): unknown {
        return this.values.take(toolCallId);
    }
}

/** The parts of the message history that belong to the AI SDK's approval flow. */
interface Approvals {
    /** By tool call id: the answer in the last message, when it has one. */
    answers: Map<string, boolean>;
    /** The tool call ids that a person refused, anywhere in the history. */
    refusals: Set<string>;
    /** By tool call id: the tool name and the input of the call. */
    calls: Map<string, { toolName: string; input: unknown }>;
}

function readApprovals(messages: readonly unknown[] | undefined): Approvals {
    const answers = new Map<string, boolean>();
    const refusals = new Set<string>();
    const calls = new Map<string, { toolName: string; input: unknown }>();
    if (!Array.isArray(messages)) return { answers, refusals, calls };
    const requests = new Map<string, string>();
    for (const message of messages) {
        if (!isRecord(message) || message.role !== 'assistant' || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
            if (!isRecord(part)) continue;
            if (part.type === 'tool-call' && typeof part.toolCallId === 'string' && typeof part.toolName === 'string') {
                calls.set(part.toolCallId, { toolName: part.toolName, input: part.input });
            }
            if (part.type === 'tool-approval-request' && typeof part.approvalId === 'string' && typeof part.toolCallId === 'string') {
                requests.set(part.approvalId, part.toolCallId);
            }
        }
    }
    const last = messages[messages.length - 1];
    for (const message of messages) {
        if (!isRecord(message) || message.role !== 'tool' || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
            if (!isRecord(part) || part.type !== 'tool-approval-response' || typeof part.approvalId !== 'string') continue;
            const toolCallId = requests.get(part.approvalId);
            if (toolCallId === undefined) continue;
            // A refusal counts wherever it is in the history: it can only stop a call.
            if (part.approved !== true) refusals.add(toolCallId);
            // As in the AI SDK, an approval counts only in the last message, and the
            // first answer for a call counts. Only `true` approves.
            if (message === last && !answers.has(toolCallId)) answers.set(toolCallId, part.approved === true);
        }
    }
    return { answers, refusals, calls };
}

function refused(tool: string): GuardError {
    return errorFor('approval_refused', 'A person refused this call.', { tool });
}

/**
 * Wrap the tools of the Vercel AI SDK so that the Guard checks every call.
 *
 * ```ts
 * const tools = guardTools({ getWeather, sendEmail }, {
 *     labels: { sendEmail: { risk: 'external' } },
 * });
 * ```
 *
 * The Guard reads the key of a tool as its name, and its `description` when
 * that is a text. For a description that is a function, state a label.
 *
 * A tool whose `execute` is an async generator function stays one, and its
 * first value comes after the check. For any other `execute` that returns
 * a stream of results, the wrapped tool returns the last result only.
 *
 * @throws TypeError at once for a tool without `execute` that
 *   `allowWithoutExecute` does not name: the Guard cannot check its calls.
 */
export function guardTools<T extends Record<string, unknown>>(tools: T, options: GuardToolsOptions = {}): T {
    if (!isRecord(tools)) throw new TypeError('pass the tools object that you give to generateText: { name: tool }');
    const onBlock = options.onBlock ?? 'throw';
    if (onBlock !== 'throw' && onBlock !== 'return') throw new TypeError('onBlock must be "throw" or "return"');
    const allowed = options.allowWithoutExecute;
    const guard = options.guard ?? defaultGuard();
    const interrupts = options.interrupts === true || isRecord(options.interrupts);
    const store: ApprovalStore = isRecord(options.interrupts) ? options.interrupts.store : new MemoryStore();
    if (interrupts && (typeof store?.put !== 'function' || typeof store?.take !== 'function')) {
        throw new TypeError('interrupts.store needs the functions put and take');
    }
    const sessionOf = options.session;
    const infos = new Map<string, ToolInfo>();
    /** What the approval function decided for a call, for `execute` of the same pass. */
    const kept = new Bounded<Kept>((entry) => {
        // The call of this ticket never reached `execute`: its budget step goes back.
        if (entry.ticket) guard.release(entry.ticket);
    });
    /** Refusals in the message history that the Guard already counted. */
    const settled = new Bounded<true>();

    const checkOptions = (call: ToolCallOptions): CheckOptions => {
        const session = sessionOf ? sessionOf(call) : undefined;
        return { callId: call.toolCallId, ...(session ? { session } : {}) };
    };

    const onDecision = options.onDecision;
    if (onDecision !== undefined && typeof onDecision !== 'function') throw new TypeError('onDecision must be a function');
    /** Tell the application about a decision. Its function never changes what happens to the call. */
    const report = (decision: ToolDecision): void => {
        if (onDecision === undefined) return;
        try {
            onDecision(decision);
        } catch {
            // The application's own function failed.
        }
    };
    const callIdOf = (raw: unknown): string | null => (isRecord(raw) && typeof raw.toolCallId === 'string' ? raw.toolCallId : null);
    const reportTicket = (ticket: Ticket, raw: unknown): void => {
        if (onDecision === undefined) return;
        const approved = ticket.decision === 'approved';
        report({
            tool: ticket.tool,
            toolCallId: callIdOf(raw),
            status: approved ? 'approved' : 'allowed',
            reason: approved ? 'approved' : ticket.reason,
            message: approved
                ? ticket.approvedOn === 'remembered'
                    ? 'A person approved this for the session.'
                    : 'A person approved this call.'
                : `${REASONS[ticket.reason] ?? ticket.reason}.`,
            capability: ticket.classification.capability,
            risk: ticket.classification.risk,
            approvalUrl: null,
            delivery: [],
        });
    };
    const reportStop = (error: GuardError, raw: unknown): void => {
        if (onDecision === undefined) return;
        report({
            tool: error.tool,
            toolCallId: callIdOf(raw),
            status: error.decision === 'refused' ? 'refused' : error.decision === 'expired' ? 'expired' : 'blocked',
            reason: error.reason,
            message: error.message,
            capability: error.capability,
            risk: error.risk,
            approvalUrl: null,
            delivery: [],
        });
    };

    /** The stop that the model gets as a failed tool call, or as the result of the tool. */
    const blocked = (error: GuardError): string => {
        const text = error.forModel();
        if (onBlock === 'return') return text;
        // The AI SDK gives the model `String(error)`. The typed error stays for your code.
        Object.defineProperty(error, 'toString', { value: () => text, configurable: true, writable: true });
        throw error;
    };

    /** Count the refusals of the AI SDK's approval flow, so that the approval limits of the Guard hold. */
    const settleRefusals = async (history: Approvals): Promise<void> => {
        for (const toolCallId of history.refusals) {
            if (settled.has(toolCallId)) continue;
            settled.set(toolCallId, true);
            const call = history.calls.get(toolCallId);
            const info = call ? infos.get(call.toolName) : undefined;
            const held = await store.take(toolCallId);
            if (held === undefined || held === null || call === undefined || info === undefined) continue;
            try {
                await guard.resolve(deny(held), info, call.input, { callId: toolCallId, channel: 'ai-sdk' });
            } catch (error) {
                if (!(error instanceof GuardError)) throw error;
            }
        }
    };

    const result: Record<string, unknown> = {};
    for (const [name, tool] of Object.entries(tools)) {
        const execute = isRecord(tool) ? tool.execute : undefined;
        if (!isRecord(tool) || typeof execute !== 'function') {
            const named = allowed === true || (Array.isArray(allowed) && allowed.includes(name));
            if (!named) {
                throw new TypeError(
                    `LumoAuth Guard cannot check the tool ${name}: it has no execute function, so the AI SDK does not run it. ` +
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
        const label = options.labels && Object.prototype.hasOwnProperty.call(options.labels, name) ? options.labels[name] : undefined;
        const info = guard.describeTool({
            name,
            description: typeof tool.description === 'string' ? tool.description : '',
            annotations: isRecord(tool.annotations) ? tool.annotations : null,
            label,
            server: options.server ?? null,
            parameters: tool.inputSchema ?? tool.parameters,
        });
        infos.set(name, info);
        const original = execute as Execute;

        /** The ticket of one call: the check, or the result of the approval function for the same call. */
        const admit = async (input: unknown, raw: unknown): Promise<Ticket> => {
            const call = isRecord(raw) ? (raw as ToolCallOptions) : {};
            if (!interrupts) {
                if (onDecision === undefined) return guard.check(info, input, checkOptions(call));
                return guard.check(info, input, {
                    ...checkOptions(call),
                    onApprovalRequested: (requested: ApprovalRequested) => {
                        // Only a call that asks a person is classified a second time, for the report.
                        const cls = guard.classify(info, input);
                        report({
                            tool: info.name,
                            toolCallId: callIdOf(raw),
                            status: 'waiting',
                            reason: 'approval_requested',
                            message: 'A person is asked, and the call waits for the answer.',
                            capability: cls.capability,
                            risk: cls.risk,
                            approvalUrl: requested.approvalUrl,
                            delivery: [...requested.delivery],
                        });
                    },
                });
            }
            const decided = typeof call.toolCallId === 'string' ? kept.take(call.toolCallId) : undefined;
            if (decided?.stop) throw decided.stop;
            if (decided?.ticket) {
                // The approval function decided this call. The input must still be the same.
                if (!guard.sameCall(decided.ticket, input)) {
                    guard.release(decided.ticket);
                    guard.verify(decided.ticket, input);
                }
                return decided.ticket;
            }
            // A person refused this call in the message history: a grant that came later does not run it.
            if (typeof call.toolCallId === 'string' && readApprovals(call.messages).refusals.has(call.toolCallId)) throw refused(info.name);
            try {
                return await guard.begin(info, input, checkOptions(call));
            } catch (error) {
                if (!(error instanceof ApprovalPending)) throw error;
                // No approval function ran for this call, so the run cannot pause here.
                throw errorFor(
                    'approval_unavailable',
                    'This call needs approval, and the run cannot pause for it: give `toolApproval: toolApproval(tools)` to generateText.',
                    { tool: info.name, capability: error.pending.request.capability, risk: error.pending.request.risk },
                );
            }
        };

        let guarded: Execute;
        if (original.constructor?.name === 'AsyncGeneratorFunction') {
            guarded = async function* guardedExecute(this: unknown, input: unknown, raw?: unknown, ...rest: unknown[]) {
                let ticket: Ticket;
                try {
                    ticket = await admit(input, raw);
                } catch (error) {
                    if (!(error instanceof GuardError)) throw error;
                    reportStop(error, raw);
                    yield blocked(error);
                    return;
                }
                reportTicket(ticket, raw);
                try {
                    yield* guard.insideStream(ticket, () => original.call(tool, ticket.arguments, raw, ...rest) as AsyncIterable<unknown>);
                } catch (error) {
                    guard.finish(ticket, { outcome: 'failed', errorCode: errorName(error) });
                    throw error;
                }
                guard.finish(ticket);
            };
        } else {
            guarded = async function guardedExecute(this: unknown, input: unknown, raw?: unknown, ...rest: unknown[]) {
                let ticket: Ticket;
                try {
                    ticket = await admit(input, raw);
                } catch (error) {
                    if (!(error instanceof GuardError)) throw error;
                    reportStop(error, raw);
                    return blocked(error);
                }
                reportTicket(ticket, raw);
                let output: unknown;
                try {
                    // Only the private copy of the input runs, never the object that the AI SDK holds.
                    output = await guard.inside(ticket, async () => {
                        const given = await original.call(tool, ticket.arguments, raw, ...rest);
                        if (!isAsyncIterable(given)) return given;
                        let lastOutput: unknown;
                        for await (const value of given) lastOutput = value;
                        return lastOutput;
                    });
                } catch (error) {
                    guard.finish(ticket, { outcome: 'failed', errorCode: errorName(error) });
                    throw error;
                }
                guard.finish(ticket);
                return output;
            };
        }
        Object.defineProperty(guarded, MARK, { value: true });

        // A copy with the same prototype and the same members; only `execute` differs.
        const copy = Object.create(Object.getPrototypeOf(tool), Object.getOwnPropertyDescriptors(tool)) as Record<string, unknown>;
        Object.defineProperty(copy, 'execute', { value: guarded, writable: true, enumerable: true, configurable: true });
        result[name] = copy;

        if (interrupts) {
            APPROVALS.set(copy, async (input: unknown, raw: Record<string, unknown>): Promise<ApprovalStatus> => {
                const call: ToolCallOptions = {
                    toolCallId: typeof raw?.toolCallId === 'string' ? raw.toolCallId : undefined,
                    messages: Array.isArray(raw?.messages) ? raw.messages : undefined,
                    context: raw?.toolContext ?? raw?.context,
                };
                const toolCallId = call.toolCallId;
                if (toolCallId === undefined) {
                    // Without the id of the call no approval can be bound to it. `execute` checks the call, and it cannot pause.
                    return undefined;
                }
                const stopped = (error: GuardError): ApprovalStatus => ({ type: 'denied', reason: error.forModel() });
                try {
                    const history = readApprovals(call.messages);
                    await settleRefusals(history);
                    if (history.answers.get(toolCallId) === true && !history.refusals.has(toolCallId)) {
                        // The resume: a person approved the request of this call.
                        const held = await store.take(toolCallId);
                        if (held === undefined || held === null) {
                            return stopped(
                                errorFor(
                                    'call_changed',
                                    'The approval request of this call was not found, so the Guard cannot tell which call the person approved.',
                                    { tool: info.name },
                                ),
                            );
                        }
                        const ticket = await guard.resolve(approve(held), info, input, { ...checkOptions(call), channel: 'ai-sdk' });
                        kept.set(toolCallId, { ticket });
                        return { type: 'approved' };
                    }
                    if (history.refusals.has(toolCallId)) return stopped(refused(info.name));
                    const ticket = await guard.begin(info, input, checkOptions(call));
                    kept.set(toolCallId, { ticket });
                    return undefined;
                } catch (error) {
                    if (error instanceof ApprovalPending) {
                        const pending = error.pending;
                        await store.put(toolCallId, pending.asInterrupt());
                        return { type: 'user-approval', reason: `${pending.request.title}\n${pending.request.description}` };
                    }
                    if (error instanceof GuardError) return stopped(error);
                    throw error;
                }
            });
        }
    }
    return result as T;
}

/**
 * The approval functions of the tools that `guardTools` wrapped with
 * `interrupts`, for `toolApproval` of `generateText` and `streamText`.
 *
 * ```ts
 * const tools = guardTools({ sendEmail }, { interrupts: true });
 * const result = await generateText({ model, tools, toolApproval: toolApproval(tools), messages });
 * ```
 *
 * Each function checks its call with the Guard. A call that may run needs
 * no approval. A call that must not run is denied with the Guard's text for
 * the model. A call that needs a person gives a `tool-approval-request`
 * whose `reason` is the Guard's text for the person.
 *
 * Without these functions a guarded call that needs a person does not run:
 * `execute` cannot pause the run.
 */
export function toolApproval(tools: Record<string, unknown>): Record<string, ToolApprovalFunction> {
    const functions: Record<string, ToolApprovalFunction> = {};
    if (!isRecord(tools)) return functions;
    for (const [name, tool] of Object.entries(tools)) {
        const approval = typeof tool === 'object' && tool !== null ? APPROVALS.get(tool) : undefined;
        if (approval !== undefined) functions[name] = approval;
    }
    return functions;
}

export type { ApprovalInterrupt } from '../runtime';
