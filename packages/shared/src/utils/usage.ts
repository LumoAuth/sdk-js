// ─── Usage tracking ───────────────────────────────────────────────────
//
// The agent's code hands each model answer (or a token count) to the agent
// client. The client adds the counts up and reports the total to LumoAuth
// from time to time. Tracking is off unless the developer switches it on.
// sdk-contract/vectors/usage-tracking.json holds the rules.

import { LumoAuthApiError, LumoAuthValidationError } from '../errors';

/** Seconds after the first pending usage at which the total is reported, and the pause after a failed report. */
const REPORT_AFTER_MS = 60_000;
/** Pending tokens at which the total is reported at once. */
const REPORT_AT_TOKENS = 100_000;

function wholeNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function member(value: unknown, name: string): unknown {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return undefined;
    try {
        return (value as Record<string, unknown>)[name];
    } catch {
        return undefined;
    }
}

/**
 * The total token count of a model answer of a common shape, or 0 when the
 * answer has none. It reads, in this order: `usage.total_tokens`;
 * `usage.input_tokens + usage.output_tokens`;
 * `usage.prompt_tokens + usage.completion_tokens`;
 * `usageMetadata.totalTokenCount`; `usage_metadata.total_tokens`;
 * `usage_metadata.input_tokens + usage_metadata.output_tokens`. A form
 * counts when its members are whole numbers that are not negative.
 */
export function tokensFromUsage(answer: unknown): number {
    const usage = member(answer, 'usage');
    const camel = member(answer, 'usageMetadata');
    const snake = member(answer, 'usage_metadata');
    const forms: unknown[][] = [
        [member(usage, 'total_tokens')],
        [member(usage, 'input_tokens'), member(usage, 'output_tokens')],
        [member(usage, 'prompt_tokens'), member(usage, 'completion_tokens')],
        [member(camel, 'totalTokenCount')],
        [member(snake, 'total_tokens')],
        [member(snake, 'input_tokens'), member(snake, 'output_tokens')],
    ];
    for (const form of forms) {
        if (form.every(wholeNumber)) return (form as number[]).reduce((sum, n) => sum + n, 0);
    }
    return 0;
}

/** Usage for {@link UsageTracker.track}: counts that you name yourself. */
export interface TrackedUsage {
    /** Model tokens, a whole number. */
    tokens?: number;
    /** Cost in US dollars. */
    costUsd?: number;
}

/** @internal */
export interface UsageTrackerOptions<R> {
    /** Whether tracking is on. Off: `track` keeps nothing and no request is made. */
    enabled: boolean;
    /** Sends one report (`agents.reportUsage`). */
    report: (usage: { tokens: number; costUsd: number }) => Promise<R>;
    /** The clock, in milliseconds. For tests. */
    now?: () => number;
}

/**
 * Adds up model usage and reports the total: 60 seconds after the first
 * usage that is still pending, when 100 000 tokens are pending, and on
 * `flush()`. It keeps numbers only, never a model answer.
 */
export class UsageTracker<R = unknown> {
    readonly enabled: boolean;
    private readonly report: UsageTrackerOptions<R>['report'];
    private readonly now: () => number;
    private tokens = 0;
    private costUsd = 0;
    /** When the oldest pending usage was added. */
    private pendingSince: number | null = null;
    /** No report by itself before this time (after a failed report). */
    private pauseUntil = 0;
    private inFlight: Promise<R | undefined> | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private last: R | undefined;

    constructor(options: UsageTrackerOptions<R>) {
        this.enabled = options.enabled === true;
        this.report = options.report;
        this.now = options.now ?? Date.now;
    }

    /** The usage that is not yet reported. */
    get pending(): { tokens: number; costUsd: number } {
        return { tokens: this.tokens, costUsd: this.costUsd };
    }

    /** The answer to the last report that LumoAuth accepted. */
    get lastResult(): R | undefined {
        return this.last;
    }

    /**
     * Add usage to the pending total. `usage` is a token count, an object
     * with `tokens` and `costUsd`, or a model answer (`tokensFromUsage`).
     * `costUsd` as the second argument adds a cost to a count or an answer.
     *
     * It returns at once and never throws for a failed report.
     *
     * @throws LumoAuthValidationError for a negative count or cost, also when tracking is off.
     */
    track(usage: unknown, costUsd?: number): void {
        let tokens = 0;
        let cost = 0;
        if (typeof usage === 'number') {
            tokens = usage;
        } else if (usage !== null && typeof usage === 'object' && ('tokens' in usage || 'costUsd' in usage)) {
            const named = usage as TrackedUsage;
            tokens = named.tokens ?? 0;
            cost = named.costUsd ?? 0;
        } else {
            // A model answer: only its numeric usage members are read.
            tokens = tokensFromUsage(usage);
        }
        if (costUsd !== undefined && costUsd !== null) cost = costUsd;

        if (typeof tokens !== 'number' || !Number.isInteger(tokens) || tokens < 0) {
            throw new LumoAuthValidationError('tokens must be a whole number that is not negative.', [{ field: 'tokens' }]);
        }
        if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
            throw new LumoAuthValidationError('costUsd must be a number that is not negative.', [{ field: 'costUsd' }]);
        }
        if (!this.enabled || (tokens === 0 && cost === 0)) return;

        const now = this.now();
        this.tokens += tokens;
        this.costUsd += cost;
        this.pendingSince ??= now;

        const due = now - this.pendingSince >= REPORT_AFTER_MS || this.tokens >= REPORT_AT_TOKENS;
        if (due && now >= this.pauseUntil) {
            // In the background: a failed report must not stop the agent's work.
            void this.send().catch(() => undefined);
        } else {
            this.schedule();
        }
    }

    /**
     * Report the pending total now. Returns LumoAuth's answer, or
     * `undefined` when nothing is pending or tracking is off. Throws the
     * usual errors; the total is then kept for the next report.
     */
    async flush(): Promise<R | undefined> {
        if (!this.enabled) return undefined;
        // A report that is on its way finishes first, so that no usage is sent twice.
        if (this.inFlight) await this.inFlight.catch(() => undefined);
        if (this.tokens === 0 && this.costUsd === 0) return undefined;
        return this.send();
    }

    /** Resolves when no report is on its way. It never rejects. */
    async idle(): Promise<void> {
        while (this.inFlight) await this.inFlight.catch(() => undefined);
    }

    /** Stop the timer. The pending total is kept; call `flush()` to report it. */
    stop(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    private send(): Promise<R | undefined> {
        if (this.inFlight) return this.inFlight;
        this.stop();
        const sent = { tokens: this.tokens, costUsd: this.costUsd };
        const run = async (): Promise<R | undefined> => {
            try {
                const result = await this.report(sent);
                this.settle(sent);
                this.pauseUntil = 0;
                this.last = result;
                return result;
            } catch (error) {
                if (error instanceof LumoAuthApiError && error.statusCode === 400) {
                    // The same body would be refused again.
                    this.settle(sent);
                } else {
                    this.pauseUntil = this.now() + REPORT_AFTER_MS;
                }
                throw error;
            } finally {
                this.inFlight = null;
                this.schedule();
            }
        };
        this.inFlight = run();
        return this.inFlight;
    }

    /** Take a reported total out of the pending one. Usage that arrived during the report stays. */
    private settle(sent: { tokens: number; costUsd: number }): void {
        this.tokens = Math.max(0, this.tokens - sent.tokens);
        this.costUsd = Math.max(0, this.costUsd - sent.costUsd);
        if (this.costUsd < 1e-12) this.costUsd = 0;
        this.pendingSince = this.tokens === 0 && this.costUsd === 0 ? null : this.now();
    }

    /** A timer for the pending total, so that it is reported when no further usage arrives. */
    private schedule(): void {
        if (this.timer || this.pendingSince === null || typeof setTimeout !== 'function') return;
        const now = this.now();
        const at = Math.max(this.pendingSince + REPORT_AFTER_MS, this.pauseUntil);
        this.timer = setTimeout(() => {
            this.timer = null;
            if (this.pendingSince !== null) void this.send().catch(() => undefined);
        }, Math.max(0, at - now));
        // The timer never keeps a Node.js process alive.
        (this.timer as { unref?: () => void }).unref?.();
    }
}
