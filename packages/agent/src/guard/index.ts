/**
 * LumoAuth Guard: one check outside the model for every tool call of your agent.
 *
 * The Guard checks each tool call before it runs. The result is **allow**,
 * **ask** a person, or **block**. The result comes from the tool's name, its
 * description, your label and the arguments of the call, and from what
 * LumoAuth grants the agent. What the model says about the call never
 * changes it.
 *
 * Set it up once in a terminal (a person approves a code, no secret is
 * stored in an environment file):
 *
 * ```sh
 * npx lumoauth-guard setup
 * ```
 *
 * Then wrap the tool list of your agent:
 *
 * ```ts
 * import { guardTools } from '@lumoauth/agent/guard';
 *
 * const tools = guardTools([getWeather, sendEmail, deleteCustomer]);
 * ```
 *
 * `guardTools` of this entry point takes plain tools: objects
 * `{ name, description, parameters?, execute(args) }`. Each framework has
 * its own entry point with a `guardTools` for its tools, for example
 * `@lumoauth/agent/guard/ai-sdk` for the Vercel AI SDK. This entry point
 * imports no framework.
 *
 * What the Guard is not: it is not a sandbox, and it does not detect
 * injected text. It checks the tool calls that go through the wrapped
 * tools. Code that calls a tool's function directly, or a tool that was
 * never wrapped, is not checked.
 *
 * An agent that you suspend in LumoAuth has its next tool call blocked at
 * most `refreshSeconds` later (60 seconds by default, 30 at least). An agent
 * that cannot reach LumoAuth at all runs for at most
 * `refreshSeconds + offlineGraceSeconds` (360 seconds by default).
 */

import type { ToolLabel } from './core/classify';
import * as plain from './plain';
import { Guard } from './runtime';
import { shared } from './shared-state';

export { Guard, PendingApproval, approve, deny, INTERRUPT_TYPE, PENDING_SECONDS, REMEMBER_SECONDS, SETUP_COMMAND } from './runtime';
export type { ApprovalInterrupt, ApprovalResume, CheckOptions, GuardOptions, GuardStatus, Ticket } from './runtime';
export type { GuardSettings, GuardSettingsValues, ApprovalChannel } from './settings';
export { forPreset, defaultSettings, parseSettings, loadSettings, saveSettings, settingsPath, lockPath, sealsPath, withValues, settingsToJson } from './settings';
export { toolLabel } from './core/classify';
export { callSha256 } from './core/canonical';
export type { Classification, ToolInfo, ToolLabel } from './core/classify';
export type { Risk } from './core/contract';
export type { TaintPolicy } from './core/decide';
export { CallbackApprover, TerminalApprover, LumoAuthApprover, WINDOWS_TERMINAL, openTerminal } from './approvals';
export type {
    ApprovalAnswer,
    ApprovalRequest,
    ApprovalRequested,
    ApprovalStatus,
    Approver,
    AskOptions,
    ApprovalFunction,
    ApprovalFunctionResult,
    Terminal,
} from './approvals';
export { BackendRefused, BackendUnavailable, LumoAuthBackend } from './backend';
export type { ApprovalCreated, Backend, GuardAgent, GuardReceipt, Snapshot } from './backend';
export {
    ApprovalDenied,
    ApprovalPending,
    ApprovalTimeout,
    ApprovalUnavailable,
    ApprovedCallChanged,
    BudgetExceeded,
    GuardError,
    SnapshotUnavailable,
    ToolBlocked,
} from './errors';
export type { GuardErrorFields, StopDecision } from './errors';
export type { PlainTool, ToolsOptions, FunctionOptions, WrapOptions, GuardedFunction } from './plain';
export { REDEEM_REFUSALS, redeemApprovedCall, reportOutcome } from './hooks';
export { enrollmentCapabilities, presetEffects } from './setup';

/** The Guard of the stored enrollment, made once for the process. */
export function defaultGuard(): Guard {
    const state = shared();
    if (state.defaultGuard === null || state.defaultGuard === undefined) state.defaultGuard = new Guard();
    return state.defaultGuard as Guard;
}

/**
 * Wrap a list of plain tools so that the Guard checks every call.
 *
 * ```ts
 * const tools = guardTools([getWeather, sendEmail], {
 *     labels: { send_email: { risk: 'external' } },
 * });
 * ```
 *
 * A call that must not run throws a `GuardError`. With `onBlock: 'return'`
 * the tool returns `error.forModel()`, a text for the model, in its place.
 *
 * @param options.guard The `Guard`. Default: the Guard of the stored enrollment.
 * @param options.labels By tool name, what you state about a tool. A label
 *   wins over what the Guard reads from the name.
 * @throws TypeError for an entry without an `execute` function: such a tool
 *   cannot be checked, so the list is refused.
 */
export function guardTools<T extends plain.PlainTool>(tools: readonly T[], options: plain.ToolsOptions & { guard?: Guard } = {}): T[] {
    const { guard, ...rest } = options;
    return plain.wrapTools(guard ?? defaultGuard(), tools, rest);
}

/**
 * One function that the Guard checks before every call. `fn` takes one
 * object with the arguments of the call.
 *
 * ```ts
 * const createRefund = guarded('create_refund', async ({ orderId }) => refund(orderId), {
 *     description: 'Pays money back to a customer.',
 *     label: { capability: 'refunds:create', risk: 'external' },
 * });
 * await createRefund({ orderId: 'order_8841' });
 * ```
 */
export function guarded<A extends Record<string, unknown>, R>(
    name: string,
    fn: (args: A) => R | Promise<R>,
    options: plain.FunctionOptions & { guard?: Guard; label?: ToolLabel } = {},
): plain.GuardedFunction<A, R> {
    const { guard, ...rest } = options;
    return plain.wrapFunction(guard ?? defaultGuard(), name, fn, rest);
}
