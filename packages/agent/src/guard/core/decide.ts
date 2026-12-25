// The decision for one call (SPEC §6.1, §11.5), before any approval channel is used.
//
// Pure: the caller supplies the classification, the hard-rule result, the
// state and the snapshot. `vectors/decide.json` is the reference.

import { anyCapabilityCovers } from '../../capabilities';

export type Outcome = 'allow' | 'block' | 'approve';

/** Reason texts by code; `vectors/decide.json` holds the same texts (a test compares them). */
export const REASONS: Readonly<Record<string, string>> = Object.freeze({
    locked: 'Locked by the owner',
    not_set_up: 'LumoAuth Guard is not set up',
    hard_rule: 'Protected by a rule that cannot be changed',
    hard_rule_approve: 'Touches something protected',
    snapshot_unavailable: "LumoAuth cannot confirm this agent's permissions",
    agent_inactive: 'The agent is not active in LumoAuth',
    granted: 'Granted',
    tainted: 'After the agent read untrusted content',
    not_granted: 'Not granted to this agent',
    approvals_off: 'Needs approval, and approvals are switched off',
});

/** Receipt decision for a block, by reason code (vectors/decide.json). */
export const DENIED_REASONS: ReadonlySet<string> = new Set(['not_granted', 'approvals_off']);

export interface SnapshotView {
    capabilities: readonly string[];
    status: string;
    ageSeconds: number;
}

export interface TaintPolicy {
    enabled: boolean;
    windowSeconds: number;
    escalate: readonly string[];
}

export const DEFAULT_TAINT: TaintPolicy = Object.freeze({ enabled: true, windowSeconds: 1800, escalate: Object.freeze(['external']) });

export interface DecisionConfig {
    approvals: string;
    onUngranted: string;
    refreshSeconds: number;
    offlineGraceSeconds: number;
    taint: TaintPolicy;
    /** SPEC §6.1 step 6: risks that are blocked, not asked, while their capability is not granted. */
    blockUngranted: readonly string[];
}

export const DEFAULT_CONFIG: DecisionConfig = Object.freeze({
    approvals: 'auto',
    onUngranted: 'ask',
    refreshSeconds: 60,
    offlineGraceSeconds: 300,
    taint: DEFAULT_TAINT,
    blockUngranted: Object.freeze([]),
});

export interface Decision {
    outcome: Outcome;
    /** Reason code. */
    reason: string;
}

/** The receipt's `decision` for an outcome and a reason (SPEC §7.4). */
export function receiptDecision(decision: Decision): 'allowed' | 'denied' | 'blocked' {
    if (decision.outcome === 'allow') return 'allowed';
    if (DENIED_REASONS.has(decision.reason)) return 'denied';
    return 'blocked';
}

export interface DecideInput {
    capability: string;
    risk: string;
    tierCapability?: string | null;
    egress?: boolean;
    persistsInstructions?: boolean;
    hardRule?: string | null;
    locked?: boolean;
    setUp?: boolean;
    snapshot?: SnapshotView | null;
    tainted?: boolean;
    holdsPrivateData?: boolean;
    config?: DecisionConfig;
}

function approval(config: DecisionConfig, reason: string): Decision {
    if (config.approvals === 'off') return { outcome: 'block', reason: 'approvals_off' };
    return { outcome: 'approve', reason };
}

/**
 * SPEC §6.1 steps 1-7 (the approval itself happens later).
 *
 * `tierCapability` (§11.3) grants the call too when the snapshot covers it.
 */
export function decide(input: DecideInput): Decision {
    const config = input.config ?? DEFAULT_CONFIG;
    const snapshot = input.snapshot ?? null;
    // 1. Local lock.
    if (input.locked === true) return { outcome: 'block', reason: 'locked' };
    // 2. Not set up.
    if (input.setUp === false) return { outcome: 'block', reason: 'not_set_up' };
    // 3. Hard rules: deny blocks at once.
    if (input.hardRule === 'deny') return { outcome: 'block', reason: 'hard_rule' };
    // 4. Snapshot. Checked before a hard-rule approval too: a suspended agent
    //    (the kill switch, SPEC §1) must not even ask a person.
    if (snapshot === null || !(snapshot.ageSeconds <= config.refreshSeconds + config.offlineGraceSeconds)) {
        return { outcome: 'block', reason: 'snapshot_unavailable' };
    }
    if (snapshot.status !== 'active') return { outcome: 'block', reason: 'agent_inactive' };
    if (input.hardRule === 'approve') return approval(config, 'hard_rule_approve');
    // 5. Capability granted?
    const tier = input.tierCapability ?? null;
    const granted =
        anyCapabilityCovers(snapshot.capabilities, input.capability) || (tier !== null && anyCapabilityCovers(snapshot.capabilities, tier));
    const taint = config.taint;
    // SPEC §6.3: a tool that reaches an address the model chooses can carry data out in the URL;
    // it asks when egress is escalated, or when the session also holds private data.
    const escalates =
        input.tainted === true &&
        taint.enabled &&
        (taint.escalate.includes(input.risk) ||
            input.persistsInstructions === true ||
            (input.egress === true && (taint.escalate.includes('egress') || input.holdsPrivateData === true)));
    if (granted) {
        if (escalates) return approval(config, 'tainted');
        return { outcome: 'allow', reason: 'granted' };
    }
    // 6. Not granted. Taint outranks "not granted", so a remembered answer
    //    (which only covers not_granted approvals, SPEC §6.4) never lets a
    //    tainted call through.
    if (config.onUngranted === 'block' || config.blockUngranted.includes(input.risk)) {
        return { outcome: 'block', reason: 'not_granted' };
    }
    if (escalates) return approval(config, 'tainted');
    // 7. Approval.
    return approval(config, 'not_granted');
}
