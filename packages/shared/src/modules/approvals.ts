import type { HttpClient } from '../utils/http';
import {
    LumoAuthApiError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalNotDeliveredError,
    LumoAuthApprovalTimeoutError,
    LumoAuthConfigError,
    LumoAuthValidationError,
} from '../errors';
import { type CallToApprove, digestOfCall, isObject, redemptionError } from './redemption';

/**
 * Approvals module: a person approves an agent's action on their phone.
 *
 * `require()` is the call to put in front of an action that cannot be undone
 * (a payment, a deletion, an email to customers). It returns only when a
 * person approved. Every other outcome throws, so the code after `require()`
 * runs for an approval and for nothing else:
 *
 * - `LumoAuthApprovalDeniedError`: the person denied, or LumoAuth answered a
 *   status that this SDK version does not know.
 * - `LumoAuthApprovalTimeoutError`: the request expired, or `timeoutMs`
 *   passed while it was still pending.
 * - `LumoAuthApprovalNotDeliveredError`: no prompt reached a device.
 * - The usual error classes for a failed call.
 *
 * `require()` also spends one use of the approval before it returns, so the
 * approval counts as used when your action starts. Give it the `call` (the
 * name and the arguments), and the approval holds for that exact call only.
 *
 * `requestAndWait()` creates and waits, and returns the outcome as a value.
 * It never spends a use. Use it when your code handles a denial itself, and
 * check `result.approved` before you act.
 *
 * Without `onBehalfOf`, LumoAuth asks the agent's owner. `redeem()` spends
 * one use of an approval right before the action, and LumoAuth compares the
 * call and the amount with the facts that the person approved.
 *
 * sdk-contract/vectors/approval-require.json holds the cases.
 */

export type ApprovalImpact = 'low' | 'medium' | 'high' | 'critical';

const IMPACTS: readonly ApprovalImpact[] = ['low', 'medium', 'high', 'critical'];

/** The statuses that an approval request can have. */
export type ApprovalStatus = 'approved' | 'denied' | 'expired' | 'pending';

const STATUSES: readonly ApprovalStatus[] = ['approved', 'denied', 'expired', 'pending'];

export interface RequireApprovalRequest {
    /** Stable identifier for the task the agent is operating against. */
    taskId: string;
    /** Human-readable description shown on the user's phone. */
    reason: string;
    /** Severity tier — drives the visual treatment on the approval screen. */
    impact?: ApprovalImpact;
    /**
     * The user who answers: an email or a numeric user ID. Leave it out to
     * ask the agent's owner.
     */
    onBehalfOf?: string | null;
    /** Free-form structured fields (vendor, amount, etc.) shown to the user. */
    meta?: Record<string, unknown>;
    /**
     * The action as facts that LumoAuth stores with the approval and checks
     * at {@link ApprovalsModule.redeem}: `type`, `actions`, `identifier`,
     * `amount` (a string such as `'50.00'`), `currency`, `max_uses`,
     * `call_sha256`. The object is sent as you wrote it.
     */
    authorizationDetails?: ApprovalAuthorizationDetails;
    /**
     * The one call that the approval is for: its name and its arguments.
     * The SDK computes the digest (`callDigest`) and sends it as
     * `authorization_details.call_sha256`, so the approval can be redeemed
     * for this exact call and for no other. The arguments stay on your
     * machine.
     */
    call?: CallToApprove;
    /**
     * `require()` only. With `false`, `require()` does not spend a use.
     * This is for an approval with `max_uses` above 1 and for code that
     * runs the action in another process: call {@link ApprovalsModule.redeem}
     * right before each run. Default: `true`.
     */
    redeem?: boolean;
    /** How long the person has to answer, in whole seconds. */
    expiresIn?: number;
    /** Polling cadence (ms). Default: 1500. */
    pollIntervalMs?: number;
    /**
     * Hard timeout (ms). Default: the time that the person has to answer
     * plus 5 seconds, so `expiresIn` (at least 60) and 5 seconds, or 125000
     * without `expiresIn`. An answer in the last second is still read.
     */
    timeoutMs?: number;
    /** Stops the wait. The promise rejects with the signal's reason, and never resolves with a result. */
    signal?: AbortSignal;
    /**
     * Called once, when LumoAuth created the request and sent a prompt,
     * before the wait starts. The result holds `approvalUrl` for a request
     * to the agent's owner: show that address to the owner only. The call
     * waits for a promise that the function returns, and an error that it
     * throws ends the call.
     */
    onCreated?: (created: ApprovalRequestResult) => void | Promise<void>;
}

export interface ApprovalResult {
    /**
     * The status that LumoAuth last reported. `getStatus()` and `wait()`
     * pass on a status that this SDK version does not know, so compare with
     * `'approved'` exactly, or read {@link approved}.
     */
    status: ApprovalStatus;
    /** `true` only when `status` is exactly `'approved'`. */
    approved: boolean;
    token: string;
    taskId: string;
    impact: ApprovalImpact | null;
    reason: string | null;
    respondedAt: string | null;
    /**
     * Who approved. The server sends only `user_id`; `email` stays `null`
     * unless a server sends it.
     */
    approvedBy: { userId: number; email: string | null } | null;
    /** How many times the approval can be redeemed, when LumoAuth states it. */
    maxUses?: number;
    /** How many uses are left, when LumoAuth states it. */
    usesRemaining?: number;
    /** Until when the approval can be redeemed (ISO 8601), when LumoAuth states it. */
    redeemableUntil?: string;
    /**
     * The digest of the call that the approval is bound to. `require()` and
     * `requestAndWait()` set it when the request named a `call` or a
     * `call_sha256`. Pass it to {@link ApprovalsModule.redeem}.
     */
    callSha256?: string;
}

/**
 * The action of an approval as facts. LumoAuth validates the members; the
 * SDK passes the object on unchanged.
 */
export interface ApprovalAuthorizationDetails {
    type?: string;
    actions?: string[];
    identifier?: string;
    /** A decimal string, for example `'50.00'`. */
    amount?: string;
    currency?: string;
    max_uses?: number;
    /** SHA-256 of the call that the approval is for, in lower-case hex. */
    call_sha256?: string;
    [member: string]: unknown;
}

/** What the caller states at {@link ApprovalsModule.redeem}. Only the members that are given are sent. */
export interface RedeemApprovalRequest {
    /** SHA-256 of the call that is about to run, in lower-case hex. */
    callSha256?: string;
    /** The amount of this use as a decimal string, for example `'20.00'`. A number is refused. */
    amount?: string;
    currency?: string;
    /** Stops the call. The promise rejects with the signal's reason. */
    signal?: AbortSignal;
}

/** One redeemed use of an approval. Members that LumoAuth did not answer are absent. */
export interface ApprovalRedemption {
    redeemed: true;
    /** The number of this use, starting at 1. */
    use?: number;
    maxUses?: number;
    usesRemaining?: number;
    expiresAt?: string;
    authorizationDetails?: ApprovalAuthorizationDetails;
    callSha256?: string;
    amount?: string;
    currency?: string;
    agentId?: string;
    taskId?: string;
}

/**
 * What `require()` returns: an approval, and nothing else. `redemption` is
 * the use that `require()` spent before it returned. It is absent only when
 * you called `require()` with `redeem: false`.
 */
export type ApprovedResult = ApprovalResult & { status: 'approved'; approved: true; redemption?: ApprovalRedemption };

/** What `requestAndWait()` takes: the request of `require()` without `redeem`, because it never spends a use. */
export type RequestAndWaitApprovalRequest = Omit<RequireApprovalRequest, 'redeem'>;

/** Fields of an approval request, as sent by `create()`, `require()` and `requestAndWait()`. */
export type CreateApprovalRequest = Omit<RequireApprovalRequest, 'pollIntervalMs' | 'timeoutMs' | 'signal' | 'redeem' | 'onCreated'>;

/**
 * What `create()` returns. `status` is `pending` when a push prompt went to
 * the user's phone: poll it with `wait(token)` or `getStatus(token)`.
 * `status` is `email_fallback_sent` when the user has no enrolled push
 * device (or does not exist). The server then emailed a notice with no
 * approval link, `token` is `null`, and there is nothing to poll.
 */
export interface ApprovalRequestResult {
    status: 'pending' | 'email_fallback_sent';
    token: string | null;
    taskId: string;
    impact: ApprovalImpact | null;
    expiresAt: string | null;
    /** Server message, sent with `email_fallback_sent`. */
    message: string | null;
    /**
     * Where the request went: `push` (the LumoAuth app), `slack`,
     * `discord`, as the server listed it. `[]` for the email fallback.
     * Use it to tell the person where to look ("Waiting for approval in
     * Slack").
     */
    delivery: ApprovalDelivery[];
    /** The page where the person answers, when LumoAuth names one. Show it to that person only. */
    approvalUrl?: string;
    /** How many times the approval can be redeemed, when LumoAuth states it. */
    maxUses?: number;
    /** The facts of the action as LumoAuth stored them. */
    authorizationDetails?: ApprovalAuthorizationDetails;
    /** The digest of the call that the request is bound to, when you gave a `call` or a `call_sha256`. */
    callSha256?: string;
}

/** A place where an approval request was delivered. Other strings may appear later. */
export type ApprovalDelivery = 'push' | 'inbox' | 'slack' | 'discord' | (string & {});

export interface ApprovalWaitOptions {
    /** Polling cadence (ms). Default: 1500. */
    pollIntervalMs?: number;
    /** Hard timeout (ms). Default: 125000, 5 seconds more than a request without `expiresIn` stays open. */
    timeoutMs?: number;
    /** Stops the wait. The promise rejects with the signal's reason. */
    signal?: AbortSignal;
}

interface CreateResponse {
    approval_token?: unknown;
    status?: unknown;
    expires_at?: unknown;
    task_id?: unknown;
    impact?: unknown;
    message?: unknown;
    delivery?: unknown;
    approval_url?: unknown;
    max_uses?: unknown;
    authorization_details?: unknown;
}

const DEFAULT_POLL_INTERVAL_MS = 1_500;

/** How long a request without `expires_in` stays open, and the shortest time that LumoAuth accepts (seconds). */
const DEFAULT_EXPIRES_IN_S = 120;
const MIN_EXPIRES_IN_S = 60;
/** The wait outlasts the request by this much, so that its last answer or its expiry is read. */
const EXPIRY_MARGIN_MS = 5_000;
const DEFAULT_TIMEOUT_MS = defaultTimeoutMs();

/** What one wait ended with: the last answer, and its status when the SDK knows it. */
interface WaitOutcome {
    /** The last answer, mapped. Its `status` is the server's value, also when the SDK does not know it. */
    last: ApprovalResult;
    /** The status when it is one of the four that the SDK knows; otherwise `null`. */
    status: ApprovalStatus | null;
    /** The status as the server sent it, for an error message. */
    raw: unknown;
}

export class ApprovalsModule {
    constructor(
        private readonly http: HttpClient,
        private readonly orgId: string,
    ) {}

    /**
     * Send an approval request without waiting for the answer.
     *
     * - A push prompt went out: returns `status: 'pending'` and the
     *   approval `token`. Poll it with {@link wait} or {@link getStatus}.
     * - The server answered 202 (the user has no enrolled push device, or
     *   does not exist): returns `status: 'email_fallback_sent'` and
     *   `token: null`. The server emailed a notice with no approval link.
     *   Tell the user to check their email or to enrol a device.
     * - The server answered 428 (no device, and the email failed): throws
     *   {@link LumoAuthApprovalNotDeliveredError} with reason
     *   `no_enrolled_device`.
     *
     * A portal "test token" is refused with 403 `test_token_not_accepted`.
     *
     * @throws LumoAuthValidationError before any request for an empty
     *   `taskId` or `reason` and for an `impact` that is not `low`, `medium`,
     *   `high` or `critical`; and for an answer that names no approval token.
     */
    async create(req: CreateApprovalRequest): Promise<ApprovalRequestResult> {
        return (await this.send(req, this.http)).created;
    }

    /**
     * Ask a person to approve an action, wait for the answer, spend one use
     * of the approval, and return only when all of that succeeded.
     *
     * ```ts
     * const args = { to: 'vendor-7741', amount: '4500.00', currency: 'USD' };
     * await agent.approvals.require({
     *     taskId: 'wire-001',
     *     reason: 'Wire $4,500 to vendor 7741',
     *     impact: 'high',
     *     call: { name: 'send_wire', arguments: args },
     * });
     * await sendWire(args); // runs only after an approval of this exact call
     * ```
     *
     * With `call`, the approval is bound to the digest of the name and the
     * arguments, and LumoAuth refuses the use for any other call. Without
     * `call`, `require()` still spends one use, and it states the `amount`
     * and `currency` of `authorizationDetails` when you gave them. One
     * approval therefore covers one run, and a second `require()` asks the
     * person again.
     *
     * `redeem: false` leaves the use unspent. Then call {@link redeem} right
     * before each run.
     *
     * @returns The approved result: the approval token, the task ID, the
     *   impact, the time of the answer, who approved, and `redemption` (the
     *   number of the use, `maxUses`, `usesRemaining`, `expiresAt`).
     * @throws LumoAuthApprovalDeniedError when the person denied, and for a
     *   status that this SDK version does not know (`error.approval` holds
     *   the last result). Also when LumoAuth did not confirm the use.
     * @throws LumoAuthApprovalTimeoutError when the request expired, and
     *   when `timeoutMs` passed while it was pending. `error.approval.status`
     *   is `expired` or `pending`.
     * @throws LumoAuthApprovalNotDeliveredError when no prompt reached the
     *   user: reason `email_fallback_sent` for a 202 answer and
     *   `no_enrolled_device` for a 428 answer. Nothing is polled then.
     * @throws LumoAuthValidationError for an invalid request (before any
     *   call) and for an answer without an approval token.
     * @throws LumoAuthTooManyPendingApprovalsError when too many requests
     *   already wait for a person, and LumoAuthLimitExceededError when a
     *   limit rule refused the request or the use. Both are a
     *   LumoAuthRateLimitError, and the SDK repeats neither.
     * @throws LumoAuthApiError and its subclasses, or LumoAuthNetworkError,
     *   when a call fails. A failed call never counts as an answer. A
     *   refused use has the server's reason as `code` (`grant_used`,
     *   `call_mismatch`, `amount_mismatch`, `grant_not_active`).
     */
    async require(req: RequireApprovalRequest): Promise<ApprovedResult> {
        const redeem = (req ?? {}).redeem;
        if (redeem !== undefined && redeem !== null && typeof redeem !== 'boolean') {
            throw new LumoAuthValidationError('redeem must be true or false.', [{ field: 'redeem' }]);
        }
        const { outcome, sent, http } = await this.createAndWait(req);
        const { last } = outcome;
        switch (outcome.status) {
            case 'approved': {
                const approved: ApprovedResult = { ...last, status: 'approved', approved: true };
                if (redeem === false) return approved;
                // One use is spent before the caller's action starts. When
                // LumoAuth refuses or the call fails, this throws and the
                // action does not run. Nothing here asks for a new approval.
                approved.redemption = await this.redeemOn(http, last.token, { ...sent.redeem, signal: req.signal });
                return approved;
            }
            case 'denied':
                throw new LumoAuthApprovalDeniedError('The approval request was denied.', last);
            case 'expired':
                throw new LumoAuthApprovalTimeoutError('The approval request expired before the user answered.', last);
            case 'pending':
                throw new LumoAuthApprovalTimeoutError(
                    'The wait ended before the user answered. The approval request is still pending.',
                    last,
                );
            default:
                throw new LumoAuthApprovalDeniedError(
                    `The action is not approved: LumoAuth answered the approval status ${describeStatus(outcome.raw)}, ` +
                        'which is not "approved".',
                    last,
                );
        }
    }

    /**
     * Ask a person to approve an action, wait, and return the outcome as a
     * value: `approved`, `denied`, `expired`, or `pending` when `timeoutMs`
     * passed first. Check `result.approved` before you act.
     *
     * ```ts
     * const result = await agent.approvals.requestAndWait({ taskId: 'wire-001', reason: 'Wire $4,500', onBehalfOf: 'ada@acme.com' });
     * if (!result.approved) return `Not sent: ${result.status}`;
     * await agent.approvals.redeem(result.token, { callSha256: result.callSha256 });
     * ```
     *
     * It never spends a use of the approval: call {@link redeem} right
     * before the action. With `call`, the request is bound to that call as
     * in {@link require}, and `result.callSha256` is the digest to redeem
     * with.
     *
     * It throws as {@link require} does for everything that is not one of
     * these four outcomes: no delivery, a failed call, and an answer that
     * it cannot read.
     *
     * @throws LumoAuthValidationError for a status that this SDK version
     *   does not know, or a missing status.
     */
    async requestAndWait(req: RequestAndWaitApprovalRequest): Promise<ApprovalResult> {
        const { outcome } = await this.createAndWait(req);
        if (outcome.status === null) {
            throw new LumoAuthValidationError(
                `LumoAuth answered the approval status ${describeStatus(outcome.raw)}, which this SDK version does not know. ` +
                    'The action is not approved.',
                [{ field: 'status' }],
            );
        }
        return { ...outcome.last, status: outcome.status, approved: outcome.status === 'approved' };
    }

    /**
     * Fetch the current status of an approval request by its token.
     * Browser-safe: only reads state, never creates approvals.
     */
    async getStatus(approvalToken: string): Promise<ApprovalResult> {
        return (await this.readStatus(approvalToken, this.http)).last;
    }

    /**
     * Poll an approval request until it leaves `pending`, or the timeout
     * passes. Returns the last observed state either way: check
     * `result.approved`.
     */
    async wait(approvalToken: string, options: ApprovalWaitOptions = {}): Promise<ApprovalResult> {
        return (await this.poll(approvalToken, options, this.http)).last;
    }

    /**
     * Spend one use of an approved request, right before the action. State
     * what is about to run: LumoAuth compares it with the facts that the
     * person approved, and counts the use.
     *
     * ```ts
     * await agent.approvals.redeem(approval.token, { amount: '50.00', currency: 'USD' });
     * await refund(); // runs only after LumoAuth recorded the use
     * ```
     *
     * It returns only when LumoAuth answered 200 with `redeemed: true`. The
     * SDK makes one request and never repeats it, because a second request
     * spends a second use. When the call throws, do not run the action.
     *
     * @param approvalToken The token of the approval (`result.token`).
     * @param request `callSha256`, `amount` and `currency` of this use. Only
     *   the members that you give are sent.
     * @throws LumoAuthValidationError before any request for an empty token
     *   and for an `amount` that is not a string; and for an answer that is
     *   not JSON.
     * @throws LumoAuthApiError with the server's reason as `code`:
     *   `not_approved`, `call_mismatch`, `amount_mismatch`, `grant_used`,
     *   `grant_not_active`, `call_required`, `amount_required`.
     * @throws LumoAuthLimitExceededError (a LumoAuthRateLimitError) with the
     *   code `limit_exceeded` when a limit rule refused the use.
     * @throws LumoAuthApprovalDeniedError for a 2xx answer without
     *   `redeemed: true`.
     * @throws LumoAuthNetworkError when the request failed. The use may or
     *   may not be spent: read `getStatus(token).usesRemaining`.
     */
    async redeem(approvalToken: string, request: RedeemApprovalRequest = {}): Promise<ApprovalRedemption> {
        return this.redeemOn(this.http, approvalToken, request);
    }

    // ── Internal ──────────────────────────────────────────────────────

    /** One redeem request through `http` (the traced client of `require()`, or the module's own). */
    private async redeemOn(http: HttpClient, approvalToken: string, request: RedeemApprovalRequest): Promise<ApprovalRedemption> {
        if (typeof approvalToken !== 'string' || approvalToken === '') {
            throw new LumoAuthValidationError('approvalToken is required: the token of the approval.', [{ field: 'approvalToken' }]);
        }
        const given = (request ?? {}) as RedeemApprovalRequest;
        const body: Record<string, string> = {};
        const text = (value: unknown, field: string, hint: string): void => {
            if (value === undefined || value === null) return;
            if (typeof value !== 'string' || value === '') {
                throw new LumoAuthValidationError(`${field} must be a string${hint}.`, [{ field }]);
            }
        };
        // A number has more than one spelling (20, 20.0, 2e1): the amount is text.
        text(given.amount, 'amount', ", for example '20.00': a number is not accepted");
        text(given.callSha256, 'callSha256', '');
        text(given.currency, 'currency', '');
        if (typeof given.callSha256 === 'string') body.call_sha256 = given.callSha256;
        if (typeof given.amount === 'string') body.amount = given.amount;
        if (typeof given.currency === 'string') body.currency = given.currency;

        let status: number;
        let answer: unknown;
        try {
            // One request. Nothing here repeats it.
            const sent = await http.postWithStatus<unknown>(
                http.path('approvals.redeem', { orgId: this.requireOrgId(), token: approvalToken }),
                body,
                given.signal,
            );
            status = sent.status;
            answer = sent.data;
        } catch (error) {
            if (given.signal?.aborted) throw given.signal.reason;
            throw redemptionError(error);
        }
        if (status !== 200 || !isObject(answer) || answer.redeemed !== true) {
            throw new LumoAuthApprovalDeniedError(
                'LumoAuth did not confirm the redemption: the answer holds no `redeemed: true`. Do not run the action.',
                isObject(answer) ? answer : undefined,
            );
        }
        const number = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
        const string = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
        const result: ApprovalRedemption = { redeemed: true };
        const set = <K extends keyof ApprovalRedemption>(key: K, value: ApprovalRedemption[K] | undefined): void => {
            if (value !== undefined) result[key] = value;
        };
        set('use', number(answer.use));
        set('maxUses', number(answer.max_uses));
        set('usesRemaining', number(answer.uses_remaining));
        set('expiresAt', string(answer.expires_at));
        set('authorizationDetails', isObject(answer.authorization_details) ? (answer.authorization_details as ApprovalAuthorizationDetails) : undefined);
        set('callSha256', string(answer.call_sha256));
        set('amount', string(answer.amount));
        set('currency', string(answer.currency));
        set('agentId', string(answer.agent_id));
        set('taskId', string(answer.task_id));
        return result;
    }

    /**
     * Both steps on one trace: create, then poll. Throws when nothing was
     * delivered. `http` is the traced client, so that the redemption of
     * `require()` carries the same trace ID.
     */
    private async createAndWait(
        req: RequestAndWaitApprovalRequest,
    ): Promise<{ outcome: WaitOutcome; sent: SentFacts; http: HttpClient }> {
        const onCreated = (req ?? {}).onCreated ?? undefined;
        if (onCreated !== undefined && typeof onCreated !== 'function') {
            throw new LumoAuthValidationError('onCreated must be a function.', [{ field: 'onCreated' }]);
        }
        // One trace id for the create call, every status call and the redemption.
        const http = this.http.traced();
        const { created, sent } = await this.send(req, http);
        if (created.status === 'email_fallback_sent' || created.token === null) {
            throw new LumoAuthApprovalNotDeliveredError(
                created.message ??
                    'The user has no enrolled push device. The server emailed them a notice, so nobody can approve in this call.',
                'email_fallback_sent',
                created.taskId,
                created,
            );
        }
        if (onCreated) await onCreated({ ...created });
        const outcome = await this.poll(
            created.token,
            {
                pollIntervalMs: req.pollIntervalMs,
                timeoutMs: milliseconds(req.timeoutMs, defaultTimeoutMs(req.expiresIn)),
                signal: req.signal,
            },
            http,
            req.taskId,
        );
        if (sent.redeem.callSha256 !== undefined) outcome.last.callSha256 = sent.redeem.callSha256;
        return { outcome, sent, http };
    }

    private async send(req: CreateApprovalRequest, http: HttpClient): Promise<{ created: ApprovalRequestResult; sent: SentFacts }> {
        const request = (req ?? {}) as CreateApprovalRequest;
        if (typeof request.taskId !== 'string' || request.taskId === '') {
            throw new LumoAuthValidationError('taskId is required: a stable identifier of the task.', [{ field: 'taskId' }]);
        }
        if (typeof request.reason !== 'string' || request.reason === '') {
            throw new LumoAuthValidationError('reason is required: the text that the person reads before they answer.', [
                { field: 'reason' },
            ]);
        }
        const impact = request.impact ?? 'medium';
        if (!IMPACTS.includes(impact)) {
            throw new LumoAuthValidationError(`impact must be one of ${IMPACTS.join(', ')}.`, [{ field: 'impact' }]);
        }
        // Without onBehalfOf, LumoAuth asks the agent's owner. A value that
        // is given names a user: an empty string names nobody.
        const onBehalfOf = request.onBehalfOf;
        if (onBehalfOf !== undefined && onBehalfOf !== null && (typeof onBehalfOf !== 'string' || onBehalfOf === '')) {
            throw new LumoAuthValidationError(
                'onBehalfOf must be the email or the ID of a user. Leave it out to ask the owner of the agent.',
                [{ field: 'onBehalfOf' }],
            );
        }
        const details = request.authorizationDetails;
        if (details !== undefined && details !== null && !isObject(details)) {
            throw new LumoAuthValidationError('authorizationDetails must be one object that states the action.', [
                { field: 'authorizationDetails' },
            ]);
        }
        const expiresIn = request.expiresIn;
        if (expiresIn !== undefined && expiresIn !== null && (typeof expiresIn !== 'number' || !Number.isInteger(expiresIn))) {
            throw new LumoAuthValidationError('expiresIn must be a whole number of seconds.', [{ field: 'expiresIn' }]);
        }
        // The facts that go out, and what a redemption of this request states.
        const sent = factsToSend(isObject(details) ? details : undefined, request.call);
        // Only the members that the caller gave: no nulls.
        const body: Record<string, unknown> = { task_id: request.taskId, reason: request.reason, impact };
        if (typeof onBehalfOf === 'string') body.on_behalf_of = onBehalfOf;
        if (request.meta !== undefined && request.meta !== null) body.meta = request.meta;
        if (typeof expiresIn === 'number') body.expires_in = expiresIn;
        // Sent as the caller wrote it: an amount stays a string.
        if (sent.details !== undefined) body.authorization_details = sent.details;

        let status: number;
        let created: CreateResponse;
        try {
            const answer = await http.postWithStatus<CreateResponse>(
                http.path('approvals.create', { orgId: this.requireOrgId() }),
                body,
            );
            status = answer.status;
            created = isObject(answer.data) ? answer.data : {};
        } catch (error) {
            if (error instanceof LumoAuthApiError && error.statusCode === 428) {
                throw new LumoAuthApprovalNotDeliveredError(
                    error.message,
                    'no_enrolled_device',
                    request.taskId,
                    error.body,
                );
            }
            throw error;
        }

        const taskId = typeof created.task_id === 'string' && created.task_id !== '' ? created.task_id : request.taskId;
        const answeredImpact = IMPACTS.includes(created.impact as ApprovalImpact) ? (created.impact as ApprovalImpact) : impact;
        const expiresAt = typeof created.expires_at === 'string' ? created.expires_at : null;
        const message = typeof created.message === 'string' ? created.message : null;

        if (status === 202 || created.status === 'email_fallback_sent') {
            return {
                created: { status: 'email_fallback_sent', token: null, taskId, impact: answeredImpact, expiresAt, message, delivery: [] },
                sent,
            };
        }
        if (typeof created.approval_token !== 'string' || created.approval_token === '') {
            // Never polled with an empty token, and never read as an answer.
            throw new LumoAuthValidationError('The answer to the approval request names no approval token.', [
                { field: 'approval_token' },
            ]);
        }
        const result: ApprovalRequestResult = {
            status: 'pending',
            token: created.approval_token,
            taskId,
            impact: answeredImpact,
            expiresAt,
            message,
            delivery: Array.isArray(created.delivery)
                ? created.delivery.filter((d): d is string => typeof d === 'string' && d !== '')
                : [],
            ...(typeof created.approval_url === 'string' && created.approval_url !== '' ? { approvalUrl: created.approval_url } : {}),
            ...(typeof created.max_uses === 'number' ? { maxUses: created.max_uses } : {}),
            ...(isObject(created.authorization_details)
                ? { authorizationDetails: created.authorization_details as ApprovalAuthorizationDetails }
                : {}),
            ...(sent.redeem.callSha256 !== undefined ? { callSha256: sent.redeem.callSha256 } : {}),
        };
        return { created: result, sent };
    }

    private async readStatus(approvalToken: string, http: HttpClient, taskId = '', signal?: AbortSignal): Promise<WaitOutcome> {
        if (typeof approvalToken !== 'string' || approvalToken === '') {
            throw new LumoAuthValidationError('approvalToken is required: the token of create().', [{ field: 'approvalToken' }]);
        }
        const body = await http.get<unknown>(
            http.path('approvals.status', { orgId: this.requireOrgId(), token: approvalToken }),
            signal,
        );
        const answer = isObject(body) ? body : {};
        const raw = answer.status;
        const status = STATUSES.includes(raw as ApprovalStatus) ? (raw as ApprovalStatus) : null;
        const approvedBy = isObject(answer.approved_by) ? answer.approved_by : null;
        return {
            status,
            raw,
            last: {
                // An unknown status is passed on as it came; it is never `approved`.
                status: (status ?? raw) as ApprovalStatus,
                approved: status === 'approved',
                token: typeof answer.approval_token === 'string' && answer.approval_token !== '' ? answer.approval_token : approvalToken,
                taskId: typeof answer.task_id === 'string' ? answer.task_id : taskId,
                impact: IMPACTS.includes(answer.impact as ApprovalImpact) ? (answer.impact as ApprovalImpact) : null,
                reason: typeof answer.reason === 'string' ? answer.reason : null,
                respondedAt: typeof answer.responded_at === 'string' ? answer.responded_at : null,
                approvedBy:
                    approvedBy && typeof approvedBy.user_id === 'number'
                        ? { userId: approvedBy.user_id, email: typeof approvedBy.email === 'string' ? approvedBy.email : null }
                        : null,
                ...(typeof answer.max_uses === 'number' ? { maxUses: answer.max_uses } : {}),
                ...(typeof answer.uses_remaining === 'number' ? { usesRemaining: answer.uses_remaining } : {}),
                ...(typeof answer.redeemable_until === 'string' ? { redeemableUntil: answer.redeemable_until } : {}),
            },
        };
    }

    /**
     * Poll until the status is no longer `pending`, or the time is over. A
     * failed status call is thrown: it never ends the wait with a value.
     */
    private async poll(
        approvalToken: string,
        options: ApprovalWaitOptions,
        http: HttpClient,
        taskId = '',
    ): Promise<WaitOutcome> {
        const interval = milliseconds(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
        const deadline = Date.now() + milliseconds(options.timeoutMs, DEFAULT_TIMEOUT_MS);
        const signal = options.signal;

        for (;;) {
            await sleep(interval, signal);
            let outcome: WaitOutcome;
            try {
                outcome = await this.readStatus(approvalToken, http, taskId, signal);
            } catch (error) {
                // A cancelled wait rejects with the caller's reason.
                if (signal?.aborted) throw signal.reason;
                throw error;
            }
            if (signal?.aborted) throw signal.reason;
            if (outcome.status !== 'pending' || Date.now() >= deadline) {
                return outcome;
            }
        }
    }

    private requireOrgId(): string {
        if (!this.orgId && !this.http.isCustomDomain) {
            throw new LumoAuthConfigError(
                'approvals requires `orgId` — pass it to the constructor: new LumoAuth({ baseUrl, orgId, token })',
            );
        }
        return this.orgId;
    }
}

/** What one create step sent, and what a redemption of that request states. */
interface SentFacts {
    /** `authorization_details` of the create body; `undefined` when the request has none. */
    details: ApprovalAuthorizationDetails | undefined;
    /** The members of the redeem body that `require()` sends for this request. */
    redeem: { callSha256?: string; amount?: string; currency?: string };
}

/**
 * The facts of the create body. With a `call`, its digest D goes into
 * `call_sha256`: alone with the name as `type` when the caller gave no
 * facts, and into a copy of the caller's facts otherwise. The caller's
 * object is never changed. A `call_sha256` of the caller that is not D is
 * refused, because the request would then be bound to another call.
 *
 * A request that is bound to a call is redeemed with the digest. Any other
 * request is redeemed with the amount and currency that the caller gave.
 */
function factsToSend(details: ApprovalAuthorizationDetails | undefined, call: unknown): SentFacts {
    if (call === undefined || call === null) {
        const redeem: SentFacts['redeem'] = {};
        if (typeof details?.call_sha256 === 'string' && details.call_sha256 !== '') {
            redeem.callSha256 = details.call_sha256;
        } else {
            if (typeof details?.amount === 'string' && details.amount !== '') redeem.amount = details.amount;
            if (typeof details?.currency === 'string' && details.currency !== '') redeem.currency = details.currency;
        }
        return { details, redeem };
    }
    const digest = digestOfCall(call);
    if (details === undefined) {
        return { details: { type: (call as CallToApprove).name, call_sha256: digest }, redeem: { callSha256: digest } };
    }
    const given = details.call_sha256;
    if (given !== undefined && given !== null && given !== digest) {
        throw new LumoAuthValidationError(
            'authorizationDetails.call_sha256 is not the digest of `call`. Leave it out: the SDK computes it from the call.',
            [{ field: 'authorizationDetails.call_sha256' }],
        );
    }
    return { details: { ...details, call_sha256: digest }, redeem: { callSha256: digest } };
}

/** How long to wait for the answer to a request with this `expires_in` when the caller names no time. */
function defaultTimeoutMs(expiresIn?: number | null): number {
    return Math.max(expiresIn ?? DEFAULT_EXPIRES_IN_S, MIN_EXPIRES_IN_S) * 1_000 + EXPIRY_MARGIN_MS;
}

/** A number of milliseconds that is not negative; otherwise the default. */
function milliseconds(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** A status for an error message: the string in quotes, or what was there instead. */
function describeStatus(raw: unknown): string {
    if (typeof raw === 'string') return JSON.stringify(raw.slice(0, 64));
    if (raw === undefined) return '(none)';
    return `(a value of type ${raw === null ? 'null' : typeof raw})`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
