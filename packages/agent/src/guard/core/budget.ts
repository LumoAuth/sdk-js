// Run budgets and approval limits (SPEC §11.6, §11.7). Pure: the caller supplies counts and times.
//
// `vectors/sdk-guard.json` is the reference.

import { sdkCatalog } from './contract';

/** Reason texts of the blocks that only the host `sdk` has (`vectors/sdk-guard.json` `reasons`). */
export const REASONS: Readonly<Record<string, string>> = Object.freeze({
    budget_steps: "The run reached the step limit of the agent's budget",
    budget_timeout: "The run reached the time limit of the agent's budget",
    budget_unreadable: "LumoAuth cannot confirm this agent's budget",
    approval_rate: 'Too many approval requests in one minute',
    approval_flood: 'Too many approval requests were refused or left unanswered',
    call_changed: 'The call is not the call that was approved',
    unbindable: 'The arguments have no canonical form, so the call cannot be approved',
    tool_name: 'LumoAuth cannot authorize a tool with this name',
});

/** Receipt decision of each of those blocks (SPEC §7.4). */
export const RECEIPT_DECISIONS: Readonly<Record<string, 'blocked' | 'denied'>> = Object.freeze({
    budget_steps: 'blocked',
    budget_timeout: 'blocked',
    budget_unreadable: 'blocked',
    approval_rate: 'denied',
    approval_flood: 'denied',
    call_changed: 'blocked',
    unbindable: 'blocked',
    tool_name: 'blocked',
});

/** The two budget keys that a Guard enforces for a run. null: no limit. */
export interface RunLimits {
    maxSteps: number | null;
    timeoutSeconds: number | null;
    /** False when a key was present and is not a whole number above zero. */
    readable: boolean;
}

export const NO_LIMITS: RunLimits = Object.freeze({ maxSteps: null, timeoutSeconds: null, readable: true });
const UNREADABLE: RunLimits = Object.freeze({ maxSteps: null, timeoutSeconds: null, readable: false });

/** A whole number above zero, or null when the value is not one. A JSON number such as 50.0 counts. */
function limit(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return null;
    return value;
}

/**
 * Read `max_steps` and `timeout_seconds` from the agent's budget policy.
 *
 * No policy, and a policy without the two keys, mean "no limit". A key that
 * is present with a value that is not a whole number above zero makes the
 * budget unreadable, and an unreadable budget blocks (fail closed).
 */
export function limitsFromPolicy(policy: unknown): RunLimits {
    if (policy === null || policy === undefined) return NO_LIMITS;
    if (Array.isArray(policy)) return policy.length === 0 ? NO_LIMITS : UNREADABLE;
    if (typeof policy !== 'object') return UNREADABLE;
    const record = policy as Record<string, unknown>;
    const values: Record<string, number | null> = { max_steps: null, timeout_seconds: null };
    for (const key of ['max_steps', 'timeout_seconds']) {
        const raw = Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
        if (raw === null || raw === undefined) continue;
        const value = limit(raw);
        if (value === null) return UNREADABLE;
        values[key] = value;
    }
    return { maxSteps: values.max_steps, timeoutSeconds: values.timeout_seconds, readable: true };
}

/**
 * The reason code that blocks the next call of a run, or null.
 *
 * `stepsRun` counts the calls of the run that the Guard let run so far
 * (allowed or approved). `elapsedSeconds` is the time since the run began.
 */
export function checkRun(limits: RunLimits, stepsRun: number, elapsedSeconds: number): string | null {
    if (!limits.readable) return 'budget_unreadable';
    if (limits.timeoutSeconds !== null && elapsedSeconds >= limits.timeoutSeconds) return 'budget_timeout';
    if (limits.maxSteps !== null && stepsRun >= limits.maxSteps) return 'budget_steps';
    return null;
}

export interface ApprovalLimits {
    perMinute: number;
    lockAfterRefusals: number;
    lockSeconds: number;
}

/** The approval limits of the contract (`catalog/sdk.json` `approvalLimits`). */
export function approvalLimits(): ApprovalLimits {
    const data = sdkCatalog().approvalLimits;
    return { perMinute: data.perMinute, lockAfterRefusals: data.lockAfterRefusals, lockSeconds: data.lockSeconds };
}

/** The approval requests of one session (SPEC §11.7): a rate, and a lock after refusals in a row. */
export class ApprovalMeter {
    readonly limits: ApprovalLimits;
    private requests: number[] = [];
    private refusals = 0;
    private lockedUntil = 0;

    constructor(limits: ApprovalLimits = { perMinute: 6, lockAfterRefusals: 3, lockSeconds: 300 }) {
        this.limits = limits;
    }

    /** The reason code that stops a new approval request at time `now`, or null. */
    check(now: number): string | null {
        if (now < this.lockedUntil) return 'approval_flood';
        this.requests = this.requests.filter((t) => now - t < 60);
        if (this.requests.length >= this.limits.perMinute) return 'approval_rate';
        return null;
    }

    requested(now: number): void {
        this.requests.push(now);
    }

    /** Record the outcome of a request: an approval ends a row of refusals. */
    answered(approved: boolean, now: number): void {
        if (approved) {
            this.refusals = 0;
            return;
        }
        this.refusals += 1;
        if (this.refusals >= this.limits.lockAfterRefusals) {
            this.lockedUntil = now + this.limits.lockSeconds;
            this.refusals = 0;
        }
    }
}
