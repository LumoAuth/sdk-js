// The Guard for plain tools: no framework needed.
//
// A plain tool is an object `{ name, description, parameters?, execute(args) }`.
// `wrapTools` returns tools of the same shape with `execute` replaced. Each
// call is checked first. A call that must not run throws a `GuardError`, or
// returns `error.forModel()` with `onBlock: 'return'`, so that a tool loop
// can hand the text to the model.

import type { ToolInfo, ToolLabel } from './core/classify';
import { GuardError } from './errors';
import type { CheckOptions, Ticket } from './runtime';

/** Set on a wrapped function, so that it is never wrapped twice. */
export const MARK = Symbol.for('lumoauth.guard.wrapped');

/** The part of the Guard that a wrapper uses. */
export interface ToolGuard {
    describeTool(tool: {
        name: string;
        description?: string;
        annotations?: Readonly<Record<string, unknown>> | null;
        label?: ToolLabel | null;
        server?: string | null;
        parameters?: unknown;
    }): ToolInfo;
    check(tool: ToolInfo, args?: unknown, options?: CheckOptions): Promise<Ticket>;
    inside<T>(ticket: Ticket, fn: () => T): T;
    finish(ticket: Ticket, details?: { outcome?: 'succeeded' | 'failed'; durationMs?: number | null; errorCode?: string | null }): void;
}

/** A tool that needs no framework. `execute` takes one object with the arguments of the call. */
export interface PlainTool {
    name: string;
    description?: string;
    /** The schema of the arguments. The Guard reads the names of the arguments in it, for the approval text. */
    parameters?: unknown;
    /** MCP-style hints: `readOnlyHint`, `destructiveHint`, `openWorldHint`. */
    annotations?: Readonly<Record<string, unknown>> | null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: (args: any, ...rest: any[]) => unknown;
}

export interface WrapOptions {
    /**
     * `'throw'` (default) throws the `GuardError` of a call that must not run.
     * `'return'` returns `error.forModel()` in place of the tool's result.
     */
    onBlock?: 'throw' | 'return';
    /** A function that returns the session of the current call. */
    session?: () => string | undefined;
}

export interface ToolsOptions extends WrapOptions {
    /** By tool name, what you state about a tool. A label wins over what the Guard reads from the name. */
    labels?: Readonly<Record<string, ToolLabel>>;
}

export interface FunctionOptions extends WrapOptions {
    /** What the tool does. The Guard reads its first words when the name names no risk. */
    description?: string;
    /** What you state about the tool. It wins over what the Guard reads from the name. */
    label?: ToolLabel;
    /** MCP-style hints: `readOnlyHint`, `destructiveHint`, `openWorldHint`. */
    annotations?: Readonly<Record<string, unknown>>;
}

export type GuardedFunction<A, R> = (args: A) => Promise<R | string>;

function onBlockOf(options: WrapOptions): 'throw' | 'return' {
    const value = options.onBlock ?? 'throw';
    if (value !== 'throw' && value !== 'return') throw new TypeError('onBlock must be "throw" or "return"');
    return value;
}

function errorName(error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    return (name || 'Error').slice(0, 64);
}

/** One guarded call: check, run with the arguments of the ticket, finish. */
async function guardedCall(
    guard: ToolGuard,
    info: ToolInfo,
    args: unknown,
    run: (frozen: Record<string, unknown>) => unknown,
    onBlock: 'throw' | 'return',
    session: (() => string | undefined) | undefined,
): Promise<unknown> {
    let ticket: Ticket;
    try {
        ticket = await guard.check(info, args, session ? { session: session() } : {});
    } catch (error) {
        if (onBlock === 'return' && error instanceof GuardError) return (error as GuardError).forModel();
        throw error;
    }
    let result: unknown;
    try {
        // Only the private copy of the arguments runs, never the object that the caller holds.
        result = await guard.inside(ticket, () => run(ticket.arguments));
    } catch (error) {
        guard.finish(ticket, { outcome: 'failed', errorCode: errorName(error) });
        throw error;
    }
    guard.finish(ticket);
    return result;
}

/**
 * A function that the Guard checks before every call.
 *
 * `fn` takes one object with the arguments of the call. The returned
 * function is always async.
 */
export function wrapFunction<A extends Record<string, unknown>, R>(
    guard: ToolGuard,
    name: string,
    fn: (args: A) => R | Promise<R>,
    options: FunctionOptions = {},
): GuardedFunction<A, R> {
    if (typeof name !== 'string' || !name) throw new TypeError('a guarded function needs a name');
    if (typeof fn !== 'function') throw new TypeError('a guarded function needs a function');
    if ((fn as unknown as Record<symbol, unknown>)[MARK] === true) return fn as unknown as GuardedFunction<A, R>;
    const onBlock = onBlockOf(options);
    const info = guard.describeTool({ name, description: options.description, annotations: options.annotations, label: options.label });
    const guarded = function guardedFunction(this: unknown, args: A): Promise<R | string> {
        return guardedCall(guard, info, args, (frozen) => fn.call(this, frozen as A), onBlock, options.session) as Promise<R | string>;
    };
    Object.defineProperty(guarded, MARK, { value: true });
    Object.defineProperty(guarded, 'name', { value: name, configurable: true });
    return guarded;
}

/**
 * One plain tool with `execute` replaced by a checked `execute`. Every other
 * member stays as it was.
 *
 * @throws TypeError for a tool without a name or without an `execute` function.
 */
export function wrapTool<T extends PlainTool>(guard: ToolGuard, tool: T, options: WrapOptions & { label?: ToolLabel } = {}): T {
    if (typeof tool !== 'object' || tool === null) {
        throw new TypeError('LumoAuth Guard cannot wrap this value. Pass an object with a name and an execute function.');
    }
    if (typeof tool.name !== 'string' || !tool.name) throw new TypeError('LumoAuth Guard cannot wrap a tool without a name.');
    const execute = tool.execute;
    if (typeof execute !== 'function') {
        throw new TypeError(`LumoAuth Guard cannot check the tool ${tool.name}: it has no execute function.`);
    }
    if ((execute as unknown as Record<symbol, unknown>)[MARK] === true) return tool;
    const onBlock = onBlockOf(options);
    const info = guard.describeTool({
        name: tool.name,
        description: tool.description,
        annotations: tool.annotations,
        label: options.label,
        parameters: tool.parameters,
    });
    const guarded = function guardedExecute(args: unknown, ...rest: unknown[]): Promise<unknown> {
        return guardedCall(guard, info, args, (frozen) => execute.call(tool, frozen, ...rest), onBlock, options.session);
    };
    Object.defineProperty(guarded, MARK, { value: true });
    // A copy with the same prototype and the same members; only `execute` differs.
    const copy = Object.create(Object.getPrototypeOf(tool), Object.getOwnPropertyDescriptors(tool)) as T;
    Object.defineProperty(copy, 'execute', { value: guarded, writable: true, enumerable: true, configurable: true });
    return copy;
}

/** Wrap a list of plain tools. See `Guard.tools`. */
export function wrapTools<T extends PlainTool>(guard: ToolGuard, tools: readonly T[], options: ToolsOptions = {}): T[] {
    if (!Array.isArray(tools)) throw new TypeError('pass a list of tools');
    const { labels, ...rest } = options;
    return tools.map((tool) => {
        const name = typeof tool === 'object' && tool !== null ? tool.name : undefined;
        const label = typeof name === 'string' && labels && Object.prototype.hasOwnProperty.call(labels, name) ? labels[name] : undefined;
        return wrapTool(guard, tool, { ...rest, label });
    });
}
