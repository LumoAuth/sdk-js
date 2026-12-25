// The errors that the Guard throws when a tool call must not run.
//
// Every one is a `GuardError`. An adapter catches `GuardError` and gives
// `error.forModel()` to the model as the result of the call. The text says
// that the call was stopped and why, and the run goes on.
//
// Each entry point of the package (`@lumoauth/agent/guard`, the adapters,
// `guard/testing`) is built as its own file and holds its own copy of these
// classes. `instanceof` therefore compares a mark on the error, not the class
// object, so an error thrown by one entry point is recognised by another.

import { LumoAuthError } from '@lumoauth/shared';

const KINDS = Symbol.for('lumoauth.guard.error.kinds');

function kindsOf(value: unknown): readonly string[] {
    if (typeof value !== 'object' || value === null) return [];
    const kinds = (value as { [KINDS]?: unknown })[KINDS];
    return Array.isArray(kinds) ? (kinds as string[]) : [];
}

function hasKind(type: object, value: unknown): boolean {
    if (Object.prototype.hasOwnProperty.call(type, 'kind')) {
        return kindsOf(value).includes((type as { kind: string }).kind);
    }
    // A subclass that an application wrote: the ordinary rule.
    return Function.prototype[Symbol.hasInstance].call(type, value);
}

/** The receipt decision of a stop. */
export type StopDecision = 'blocked' | 'denied' | 'refused' | 'expired';

export interface GuardErrorFields {
    /** The reason code, such as `not_granted` or `hard_rule`. */
    reason: string;
    /** The name of the tool. */
    tool?: string;
    /** The capability that the call needs. */
    capability?: string;
    /** The risk tier of the tool. */
    risk?: string;
    /** What exactly stopped the call, when the Guard can say it. */
    detail?: string;
    /** The receipt decision, when it is not the usual one of the error class. */
    decision?: StopDecision;
}

/**
 * A tool call was stopped by the Guard. The call did not run.
 *
 * `code` is `GUARD_` and the reason code in upper case, for example
 * `GUARD_NOT_GRANTED`.
 */
export class GuardError extends LumoAuthError {
    static readonly kind: string = 'GuardError';
    /** The receipt decision of this kind of stop. */
    static readonly defaultDecision: StopDecision = 'blocked';
    readonly [KINDS]: readonly string[];
    /** The receipt decision of this stop: `blocked`, `denied`, `refused` or `expired`. */
    readonly decision: StopDecision;
    readonly reason: string;
    readonly tool: string;
    readonly capability: string;
    readonly risk: string;
    readonly detail: string;

    constructor(message: string, fields: GuardErrorFields) {
        super(message, `GUARD_${String(fields.reason).toUpperCase()}`);
        this.name = 'GuardError';
        this.reason = fields.reason;
        this.tool = fields.tool ?? '';
        this.capability = fields.capability ?? '';
        this.risk = fields.risk ?? '';
        this.detail = fields.detail ?? '';
        this.decision = fields.decision ?? (new.target as typeof GuardError).defaultDecision ?? 'blocked';
        const kinds: string[] = [];
        let type: unknown = new.target;
        while (typeof type === 'function' && typeof (type as { kind?: unknown }).kind === 'string') {
            const kind = (type as unknown as { kind: string }).kind;
            if (!kinds.includes(kind)) kinds.push(kind);
            type = Object.getPrototypeOf(type);
        }
        this[KINDS] = kinds;
    }

    static [Symbol.hasInstance](value: unknown): boolean {
        return hasKind(this, value);
    }

    /** The text that an adapter returns to the model in place of the tool's result. */
    forModel(): string {
        return (
            `LumoAuth Guard stopped this call. ${this.message} ` +
            'The call did not run. Do not try the same call again; tell the user what was stopped and why.'
        );
    }
}

/** A rule blocks the call: a hard rule, a capability that is not granted, a lock, or no set-up. */
export class ToolBlocked extends GuardError {
    static readonly kind: string = 'ToolBlocked';
    constructor(message: string, fields: GuardErrorFields) {
        super(message, fields);
        this.name = 'ToolBlocked';
    }
}

/** LumoAuth could not confirm the agent's permissions, or the agent is not active (fail closed). */
export class SnapshotUnavailable extends ToolBlocked {
    static readonly kind: string = 'SnapshotUnavailable';
    constructor(message: string, fields: GuardErrorFields) {
        super(message, fields);
        this.name = 'SnapshotUnavailable';
    }
}

/** A person refused the call. */
export class ApprovalDenied extends GuardError {
    static readonly kind: string = 'ApprovalDenied';
    static readonly defaultDecision: StopDecision = 'refused';
    constructor(message: string, fields: GuardErrorFields) {
        super(message, fields);
        this.name = 'ApprovalDenied';
    }
}

/** Nobody answered the approval request in time. */
export class ApprovalTimeout extends GuardError {
    static readonly kind: string = 'ApprovalTimeout';
    static readonly defaultDecision: StopDecision = 'expired';
    constructor(message: string, fields: GuardErrorFields) {
        super(message, fields);
        this.name = 'ApprovalTimeout';
    }
}

/** No approval channel could reach a person, or approvals are off. */
export class ApprovalUnavailable extends GuardError {
    static readonly kind: string = 'ApprovalUnavailable';
    static readonly defaultDecision: StopDecision = 'denied';
    constructor(message: string, fields: GuardErrorFields) {
        super(message, fields);
        this.name = 'ApprovalUnavailable';
    }
}

/** The call that is about to run is not the call that was approved. */
export class ApprovedCallChanged extends GuardError {
    static readonly kind: string = 'ApprovedCallChanged';
    constructor(message: string, fields: GuardErrorFields) {
        super(message, fields);
        this.name = 'ApprovedCallChanged';
    }
}

/** The run reached `max_steps` or `timeout_seconds` of the agent's budget policy. */
export class BudgetExceeded extends GuardError {
    static readonly kind: string = 'BudgetExceeded';
    constructor(message: string, fields: GuardErrorFields) {
        super(message, fields);
        this.name = 'BudgetExceeded';
    }
}

const PENDING = Symbol.for('lumoauth.guard.approval-pending');

/**
 * Not an error: the call waits for a person, and the framework pauses the run.
 *
 * Thrown only by `Guard.begin` and `Guard.resolve`, which framework adapters
 * use to pause a run and resume it later. It carries the pending approval;
 * the adapter turns it into the framework's interrupt.
 */
export class ApprovalPending<P = unknown> extends Error {
    readonly [PENDING] = true;
    readonly pending: P;

    constructor(pending: P) {
        super("the call waits for a person's approval");
        this.name = 'ApprovalPending';
        this.pending = pending;
    }

    static [Symbol.hasInstance](value: unknown): boolean {
        return typeof value === 'object' && value !== null && (value as { [PENDING]?: unknown })[PENDING] === true;
    }
}

/** The error class for a reason code. */
export function errorFor(reason: string, message: string, fields: Omit<GuardErrorFields, 'reason'> = {}): GuardError {
    const all = { ...fields, reason };
    if (['snapshot_unavailable', 'agent_inactive', 'budget_unreadable'].includes(reason)) return new SnapshotUnavailable(message, all);
    if (['budget_steps', 'budget_timeout'].includes(reason)) return new BudgetExceeded(message, all);
    if (['call_changed', 'unbindable'].includes(reason)) return new ApprovedCallChanged(message, all);
    if (['approvals_off', 'approval_rate', 'approval_flood', 'approval_unavailable'].includes(reason)) {
        return new ApprovalUnavailable(message, all);
    }
    if (reason === 'approval_refused') return new ApprovalDenied(message, all);
    if (reason === 'approval_expired') return new ApprovalTimeout(message, all);
    return new ToolBlocked(message, all);
}
