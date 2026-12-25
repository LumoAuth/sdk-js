// The two places where the Guard hands a call over to LumoAuth.
//
// 1. `redeemApprovedCall` runs after a person approved a call through
//    LumoAuth and before the tool runs. It uses the approval for the exact
//    call, once (`POST /agents/me/approvals/{token}/redeem`).
//
// 2. `reportOutcome` builds the report of one decided call for LumoAuth's
//    signed action record (`POST /agents/me/tool-calls`,
//    `sdk-contract/vectors/tool-call-receipts.json`). The Guard calls it for
//    every call that it decided, and only when `receipts` is on.
//
// One trace id joins what LumoAuth records for one call: the approval
// request, the person's answer, the redemption and the reported outcome. The
// Guard sends the `traceparent` of the call on each of these requests, and in
// the report.
//
// The Python Guard has the same two functions in `lumoauth/guard/hooks.py`.

import { isValidTraceparent } from '@lumoauth/shared';
import { BackendRefused, BackendUnavailable, type Backend, type GuardReceipt } from './backend';
import { argumentsSha256 } from './core/canonical';
import type { Classification } from './core/classify';

/** What a refused redemption means, by the code of LumoAuth's answer. */
export const REDEEM_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
    grant_used: 'this approval was already used for a call',
    call_mismatch: 'the call is not the call that the person approved',
    not_approved: 'the approval is not approved: the person refused it, or nobody answered',
    grant_not_active: 'the approval was not used in time after the person approved it',
    not_found: 'LumoAuth has no such approval for this agent',
    limit_exceeded: 'a limit rule of the organization refuses this use',
    rate_limited: 'LumoAuth received too many requests',
    temporarily_unavailable: 'LumoAuth could not record the use',
    amount_mismatch: 'the amount is not the amount that the person approved',
    call_required: 'LumoAuth needs the digest of the call',
});

/**
 * Use a LumoAuth approval for one exact call. Returns null when the call may run.
 *
 * Otherwise returns the reason as text, and the call does not run. The text
 * names the case and ends with LumoAuth's code, for example
 * `this approval was already used for a call (grant_used)`.
 *
 * `POST /orgs/{org}/api/v1/agents/me/approvals/{approvalToken}/redeem`
 * with `{"call_sha256": "<64 hex>"}`. The tool runs ONLY after the answer
 * `200` with `"redeemed": true`. Every other answer stops the call: a
 * refusal with `"redeemed": false` (`call_mismatch`, `grant_used`,
 * `not_approved`, `grant_not_active`, `limit_exceeded`, ...), any other
 * status, and every transport failure.
 *
 * `record`, when given, receives `actionId`: the id of LumoAuth's record of
 * the redemption, for the report of the call.
 */
export async function redeemApprovedCall(
    backend: Backend | null,
    approvalToken: string,
    callSha256: string,
    options: { traceparent?: string | null; record?: { actionId?: string } } = {},
): Promise<string | null> {
    if (backend === null) return 'LumoAuth is not configured';
    let answer: Readonly<Record<string, unknown>>;
    try {
        answer = await backend.redeemApproval(approvalToken, callSha256, options.traceparent ?? null);
    } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (error instanceof BackendRefused) return `LumoAuth refused the agent (${text})`;
        if (error instanceof BackendUnavailable) return `LumoAuth could not record the use of the approval (${text})`;
        // An error of another kind is a failure of the request too: the call does not run.
        return `LumoAuth could not record the use of the approval (${text})`;
    }
    if (typeof answer !== 'object' || answer === null) return 'LumoAuth did not release the approval (HTTP undefined)';
    if (options.record && typeof answer.action_id === 'string') options.record.actionId = answer.action_id;
    if (answer.http_status === 200 && answer.redeemed === true) return null;
    const error = answer.error;
    if (typeof error === 'string' && error) {
        const known = Object.prototype.hasOwnProperty.call(REDEEM_REFUSALS, error) ? REDEEM_REFUSALS[error] : undefined;
        // A sentence in place of a code: a client without the redemption call.
        if (known === undefined && /\s/.test(error)) return error;
        return `${known ?? 'LumoAuth refused the use of the approval'} (${error})`;
    }
    if (answer.http_status === 200) return 'LumoAuth did not confirm the use of the approval (HTTP 200 without redeemed: true)';
    return `LumoAuth did not release the approval (HTTP ${String(answer.http_status)})`;
}

const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const TASK_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const ACTION_ID = /^act_[0-9a-f]{24}$/;

/** What `reportOutcome` reads from the Guard. */
export interface OutcomeSource {
    readonly receiptsOn: boolean;
}

/** The facts of one decided call. */
export interface OutcomeDetails {
    decision: string;
    args: unknown;
    outcome?: string | null;
    durationMs?: number | null;
    errorCode?: string | null;
    traceparent?: string | null;
    actionId?: string | null;
    taskId?: string | null;
}

/**
 * The report of one decided call, or null when `receipts` is off.
 *
 * One report holds: the tool's name and its MCP server, the decision
 * (`allowed`, `approved`, `denied`, `refused`, `expired`, `blocked`), the
 * outcome (`succeeded`, `failed`, `not_run`), the duration, the SHA-256
 * digest of the arguments, and a short code. For a call that did not run
 * the code is the Guard's reason code, such as `not_granted`; for a call
 * that failed it names the kind of error.
 *
 * It never holds the arguments or the result: the contract has no member
 * for them. `traceparent` is the trace of the call. `actionId` names
 * LumoAuth's own record that the call ran under (the approval), and
 * `taskId` is the task id of that approval request.
 */
export function reportOutcome(guard: OutcomeSource, classification: Classification, details: OutcomeDetails): GuardReceipt | null {
    if (!guard.receiptsOn) return null;
    const receipt: GuardReceipt = {
        tool: classification.tool || 'unknown',
        decision: details.decision as GuardReceipt['decision'],
        occurredAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        argumentsSha256: argumentsSha256(details.args),
    };
    if (classification.server) receipt.serverId = classification.server;
    if (details.outcome) receipt.outcome = details.outcome as GuardReceipt['outcome'];
    if (typeof details.durationMs === 'number' && Number.isFinite(details.durationMs)) {
        receipt.durationMs = Math.min(Math.max(Math.trunc(details.durationMs), 0), 86400000);
    }
    if (details.errorCode && ERROR_CODE.test(details.errorCode)) receipt.errorCode = details.errorCode;
    if (details.traceparent && isValidTraceparent(details.traceparent)) receipt.traceparent = details.traceparent;
    if (details.actionId && ACTION_ID.test(details.actionId)) receipt.actionId = details.actionId;
    if (details.taskId && TASK_ID.test(details.taskId)) receipt.taskId = details.taskId;
    return receipt;
}
