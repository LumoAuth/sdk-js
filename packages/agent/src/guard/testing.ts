// A LumoAuth stand-in for tests of code that uses the Guard.
//
// ```ts
// import { Guard } from '@lumoauth/agent/guard';
// import { FakeBackend } from '@lumoauth/agent/guard/testing';
//
// const backend = new FakeBackend({ capabilities: ['tier:read'] });
// const guard = new Guard({ backend, approver: () => true });
// ```
//
// `backend.suspend()` plays the suspension of the agent in LumoAuth,
// `backend.goOffline()` makes every request fail, and `backend.budget` is the
// agent's budget policy.

import type { ApprovalFunctionResult, ApprovalRequest } from './approvals';
import { BackendRefused, BackendUnavailable, type ApprovalCreated, type Backend, type GuardReceipt, type Snapshot } from './backend';

/** A clock that moves only when the test says so. Pass `clock: clock.clock` and `sleep: clock.sleep`, or `...clock.options()`. */
export class FakeClock {
    now: number;

    constructor(start = 1000.0) {
        this.now = start;
    }

    /** The time of this clock, in seconds. */
    readonly clock = (): number => this.now;

    /** Moves the clock forward and returns at once. */
    readonly sleep = (seconds: number): void => {
        this.now += seconds;
    };

    advance(seconds: number): void {
        this.now += seconds;
    }

    /** `{ clock, sleep }` for the options of `new Guard()`. */
    options(): { clock: () => number; sleep: (seconds: number) => void } {
        return { clock: this.clock, sleep: this.sleep };
    }
}

export interface FakeBackendOptions {
    capabilities?: readonly string[];
    status?: string;
    budget?: unknown;
    /** What a person answers to a LumoAuth approval request: approved, denied, expired, pending. */
    approval?: string;
}

/** An agent in memory: its status, its capabilities, its budget and its approval requests. */
export class FakeBackend implements Backend {
    capabilities: string[];
    status: string;
    budget: unknown;
    /** What a person answers to a LumoAuth approval request: approved, denied, expired, pending. */
    approval: string;
    /** A status other than `pending` that LumoAuth gives when the request cannot be delivered. */
    createStatus = 'pending';
    offline = false;
    refused = false;
    snapshotRequests = 0;
    approvalBodies: Array<Record<string, unknown>> = [];
    /** The `traceparent` of each approval request, status poll and redemption, in order. */
    traces: Array<[string, string | null]> = [];
    redeemed: Array<{ token: string; callSha256: string }> = [];
    receipts: GuardReceipt[] = [];
    usage: number[] = [];
    /** A status that the redemption answers without a body, such as 404 or 503. null: the real rules. */
    redeemStatus: number | null = null;

    constructor(options: FakeBackendOptions = {}) {
        this.capabilities = [...(options.capabilities ?? [])];
        this.status = options.status ?? 'active';
        this.budget = options.budget ?? null;
        this.approval = options.approval ?? 'approved';
    }

    // Controls

    /** LumoAuth shows the agent as suspended at the next snapshot. */
    suspend(): void {
        this.status = 'suspended';
    }

    /** LumoAuth refuses the agent's credential. */
    revoke(): void {
        this.refused = true;
    }

    goOffline(): void {
        this.offline = true;
    }

    goOnline(): void {
        this.offline = false;
    }

    private reach(): void {
        if (this.offline) throw new BackendUnavailable('LumoAuth cannot be reached');
        if (this.refused) throw new BackendRefused("LumoAuth refused the agent's credential");
    }

    // Backend

    snapshot(): Snapshot {
        this.snapshotRequests += 1;
        this.reach();
        return { status: this.status, capabilities: [...this.capabilities], budgetPolicy: this.budget, agentId: 'agt_test' };
    }

    createApproval(body: Readonly<Record<string, unknown>>, traceparent: string | null = null): ApprovalCreated {
        this.reach();
        this.traces.push(['create', traceparent]);
        this.approvalBodies.push({ ...body });
        if (this.createStatus !== 'pending') return { status: this.createStatus, detail: this.createStatus };
        const token = `apr_${this.approvalBodies.length}`;
        return {
            status: 'pending',
            token,
            delivery: ['inbox'],
            approvalUrl: `https://lumoauth.example/account/agent-actions/${token}`,
            actionId: `act_${this.approvalBodies.length.toString(16).padStart(24, '0')}`,
        };
    }

    approvalStatus(_token: string, traceparent: string | null = null): Record<string, unknown> {
        this.reach();
        this.traces.push(['status', traceparent]);
        return { status: this.approval };
    }

    redeemApproval(token: string, callSha256: string, traceparent: string | null = null): Record<string, unknown> {
        this.reach();
        this.traces.push(['redeem', traceparent]);
        if (this.redeemStatus !== null) return { http_status: this.redeemStatus };
        if (this.approval !== 'approved') return { redeemed: false, error: 'not_approved', http_status: 409 };
        if (this.redeemed.some((entry) => entry.token === token)) return { redeemed: false, error: 'grant_used', http_status: 409 };
        let expected: unknown = null;
        const index = token.startsWith('apr_') ? Number.parseInt(token.split('_')[1], 10) - 1 : -1;
        if (index >= 0 && index < this.approvalBodies.length) {
            const details = this.approvalBodies[index].authorization_details;
            expected = typeof details === 'object' && details !== null ? (details as Record<string, unknown>).call_sha256 : null;
        }
        if (expected !== callSha256) return { redeemed: false, error: 'call_mismatch', http_status: 409 };
        this.redeemed.push({ token, callSha256 });
        return { redeemed: true, use: 1, max_uses: 1, uses_remaining: 0, http_status: 200 };
    }

    sendReceipts(receipts: readonly GuardReceipt[]): number {
        this.reach();
        for (const receipt of receipts) this.receipts.push({ ...receipt });
        return receipts.length;
    }

    sendUsage(tokens: number): void {
        this.reach();
        this.usage.push(tokens);
    }

    auditUrl(): string | null {
        return 'https://lumoauth.example/portal/agents/agt_test';
    }
}

/**
 * An approval function that answers from a list and keeps every request.
 *
 * `recordingApprover(true)` approves everything; `recordingApprover(true,
 * false)` approves the first request and refuses the rest; `null` plays a
 * person who does not answer in time. The requests are in `.requests`.
 */
export function recordingApprover(
    ...answers: ApprovalFunctionResult[]
): ((request: ApprovalRequest) => ApprovalFunctionResult) & { requests: ApprovalRequest[] } {
    const list = answers.length > 0 ? answers : [true];
    const requests: ApprovalRequest[] = [];
    const approver = (request: ApprovalRequest): ApprovalFunctionResult => {
        requests.push(request);
        return list[Math.min(requests.length - 1, list.length - 1)];
    };
    return Object.assign(approver, { requests });
}
