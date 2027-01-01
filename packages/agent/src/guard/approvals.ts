// Where a person approves one call (SPEC §6.4, §11.7).
//
// An approver gets an `ApprovalRequest` that the Guard built from the tool's
// name and the arguments of the call. It never gets text that the model
// wrote about the call. It returns an `ApprovalAnswer`.
//
// - `TerminalApprover`: a prompt on the controlling terminal of the process.
//   For a developer's machine.
// - `LumoAuthApprover`: a LumoAuth approval request to the agent's owner
//   (the approvals inbox in the portal, the LumoAuth app, Slack, Discord).
// - `CallbackApprover`: your own function, for your own interface.

import { closeSync, constants, openSync, readSync, writeSync } from 'node:fs';
import { ReadStream } from 'node:tty';
import { BackendRefused, BackendUnavailable, type ApprovalCreated, type Backend } from './backend';
import { strip } from './core/text';
import { shared } from './shared-state';

export type ApprovalStatus = 'approved' | 'refused' | 'expired' | 'unavailable';

export const APPROVED = 'approved';
export const REFUSED = 'refused';
export const EXPIRED = 'expired';
/** No person could be asked on this channel. */
export const UNAVAILABLE = 'unavailable';

export const POLL_SECONDS = 2.0;

/** One call that waits for a person. Built by the Guard only. */
export interface ApprovalRequest {
    /** `Allow <tool>?` */
    readonly title: string;
    /** One fact per line: Why, Capability, Risk, then at most five argument lines with secrets hidden. */
    readonly description: string;
    readonly tool: string;
    readonly capability: string;
    readonly risk: string;
    /** The reason text of the decision. */
    readonly why: string;
    /** `low`, `medium`, `high` or `critical`. */
    readonly impact: string;
    readonly argLines: readonly string[];
    /** The digest of the exact call. An approval holds for this call only. */
    readonly callSha256: string;
    readonly argumentsSha256: string;
    readonly server: string | null;
    readonly session: string;
    readonly callId: string | null;
    /** How long the person may answer, in seconds. */
    readonly timeoutSeconds: number;
    /** The description without the argument lines (`approvalDetails: none`). */
    readonly descriptionWithoutArguments: string;
    /** The W3C trace context of the call. The requests to LumoAuth for this call carry it. */
    readonly traceparent?: string | null;
}

export interface ApprovalAnswer {
    status: ApprovalStatus;
    /** Why nobody could be asked, or who answered. */
    detail?: string;
    /** The channel that answered: `terminal`, `lumoauth`, `callback` or `interrupt`. */
    channel?: string;
    /** The LumoAuth approval token, when the approval came through LumoAuth. */
    token?: string | null;
    /** True when the person chose "allow for this session" (`not_granted` approvals only). */
    remember?: boolean;
    /** The id of LumoAuth's record of the approval request, when the approval came through LumoAuth. */
    actionId?: string;
    /** The `task_id` of the LumoAuth approval request. */
    taskId?: string;
}

/**
 * A person was asked about one call, and the call waits for the answer.
 *
 * `LumoAuthApprover` reports it after LumoAuth took the request. Show
 * `approvalUrl` to the person who runs the agent: the owner answers there
 * after signing in. The address carries no credential.
 */
export interface ApprovalRequested {
    /** The channel that asked, for example `lumoauth`. */
    channel: string;
    /** The page in LumoAuth where the agent's owner answers, or null when the channel has no page. */
    approvalUrl: string | null;
    /** Where LumoAuth sent the request: `inbox`, `push`, `slack`, `discord`. */
    delivery: readonly string[];
    /** How long the person may answer, in seconds. */
    timeoutSeconds: number;
}

/** What the Guard gives to an approver with a request. */
export interface AskOptions {
    mayRemember: boolean;
    /** Call it once when a person can answer the request. An approver that has no page for the person may leave it out. */
    onRequested?: (requested: ApprovalRequested) => void;
}

/** The interface of an approval channel. */
export interface Approver {
    /** The name that is shown on screen and stored in the receipt. */
    readonly channel: string;
    /** Whether a person can be asked here at all, without asking. */
    available(): boolean;
    ask(request: ApprovalRequest, options: AskOptions): Promise<ApprovalAnswer> | ApprovalAnswer;
    /** One line for the screen: where approvals are asked. */
    describe(): string;
}

/** What your own approval function may return. `true` approves, `false` refuses, `null` means that nobody answered. */
export type ApprovalFunctionResult = boolean | null | undefined | ApprovalAnswer;
export type ApprovalFunction = (request: ApprovalRequest) => ApprovalFunctionResult | Promise<ApprovalFunctionResult>;

const STATUSES: readonly string[] = [APPROVED, REFUSED, EXPIRED, UNAVAILABLE];

function isAnswer(value: unknown): value is ApprovalAnswer {
    return typeof value === 'object' && value !== null && STATUSES.includes((value as { status?: unknown }).status as string);
}

export function isApprover(value: unknown): value is Approver {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as Approver).ask === 'function' &&
        typeof (value as Approver).available === 'function' &&
        typeof (value as Approver).describe === 'function'
    );
}

/** Your own function gives the answer. It returns true, false, null, or an `ApprovalAnswer`. */
export class CallbackApprover implements Approver {
    readonly channel: string;
    private readonly fn: ApprovalFunction;

    constructor(fn: ApprovalFunction, name = 'callback') {
        this.fn = fn;
        this.channel = name;
    }

    available(): boolean {
        return true;
    }

    async ask(request: ApprovalRequest, options: { mayRemember: boolean }): Promise<ApprovalAnswer> {
        let result: ApprovalFunctionResult;
        try {
            result = await this.fn(request);
        } catch (error) {
            // The developer's interface failed: nobody was asked.
            const name = error instanceof Error ? error.name : 'Error';
            return { status: UNAVAILABLE, detail: `the approval function failed (${name})`, channel: this.channel };
        }
        if (isAnswer(result)) {
            if (result.channel) return result;
            return {
                status: result.status,
                detail: result.detail ?? '',
                channel: this.channel,
                token: result.token ?? null,
                remember: result.remember === true && options.mayRemember,
            };
        }
        if (result === true) return { status: APPROVED, detail: '', channel: this.channel };
        if (result === null || result === undefined) return { status: EXPIRED, detail: 'nobody answered', channel: this.channel };
        return { status: REFUSED, detail: '', channel: this.channel };
    }

    describe(): string {
        return `your own approval function (${this.channel})`;
    }
}

// ── Terminal ────────────────────────────────────────────────────────────────

/** A terminal that the prompt writes to and reads one line from. */
export interface Terminal {
    write(text: string): void;
    /** The next line, or null when nobody typed one in `timeoutSeconds`. */
    readLine(timeoutSeconds: number): Promise<string | null>;
    /** Drop what was typed before the question was shown. */
    discardTypedAhead?(): void;
    close(): void;
}

class Tty implements Terminal {
    private stream: ReadStream | null = null;
    constructor(
        private readonly input: number,
        private readonly output: number,
        private readonly path: string | null,
    ) {}

    write(text: string): void {
        writeSync(this.output, text);
    }

    discardTypedAhead(): void {
        if (this.path === null) return;
        // Node has no tcflush. A second, non-blocking descriptor reads the lines
        // that are waiting, until the terminal has none left.
        let drain: number;
        try {
            drain = openSync(this.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
        } catch {
            return;
        }
        const buffer = Buffer.alloc(4096);
        try {
            for (let rounds = 0; rounds < 256; rounds += 1) {
                if (readSync(drain, buffer, 0, buffer.length, null) <= 0) break;
            }
        } catch {
            // EAGAIN: nothing is waiting.
        } finally {
            try {
                closeSync(drain);
            } catch {
                // Already closed.
            }
        }
    }

    readLine(timeoutSeconds: number): Promise<string | null> {
        return new Promise((resolve) => {
            let stream: ReadStream;
            try {
                stream = new ReadStream(this.input);
            } catch {
                resolve('');
                return;
            }
            this.stream = stream;
            let text = '';
            let done = false;
            const finish = (value: string | null): void => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                stream.removeAllListeners('data');
                stream.pause();
                resolve(value);
            };
            const timer = setTimeout(() => finish(null), Math.max(timeoutSeconds, 0) * 1000);
            stream.setEncoding('utf8');
            stream.on('data', (chunk: string | Buffer) => {
                text += String(chunk);
                const end = text.indexOf('\n');
                if (end !== -1) finish(text.slice(0, end));
            });
            stream.on('end', () => finish(text));
            stream.on('error', () => finish(text));
        });
    }

    close(): void {
        if (this.stream !== null) {
            // The stream owns the input descriptor and closes it.
            this.stream.destroy();
            this.stream = null;
        } else {
            try {
                closeSync(this.input);
            } catch {
                // Already closed.
            }
        }
        try {
            closeSync(this.output);
        } catch {
            // Already closed.
        }
    }
}

/**
 * The controlling terminal for reading and writing, or null.
 *
 * The prompt reads the terminal itself, not standard input: a program that
 * feeds the agent through a pipe cannot answer for the person.
 */
export function openTerminal(): Terminal | null {
    // Windows has no /dev/tty, and the prompt needs a read with a time limit. Nobody is asked here.
    if (process.platform === 'win32') return null;
    const inputPath = '/dev/tty';
    const outputPath = '/dev/tty';
    let input: number;
    try {
        input = openSync(inputPath, constants.O_RDONLY | constants.O_NOCTTY);
    } catch {
        return null;
    }
    try {
        const output = openSync(outputPath, constants.O_WRONLY | constants.O_NOCTTY);
        return new Tty(input, output, inputPath);
    } catch {
        try {
            closeSync(input);
        } catch {
            // Already closed.
        }
        return null;
    }
}

/** What a call that needs approval says on Windows, where the terminal prompt does not work. */
export const WINDOWS_TERMINAL =
    'the terminal prompt of LumoAuth Guard does not work on Windows; set approvals to lumoauth, ' +
    'or give the Guard an approver function';

/** Ask on the controlling terminal: `y` approves, anything else refuses. */
export class TerminalApprover implements Approver {
    readonly channel = 'terminal';
    private readonly opener: () => Terminal | null;
    /** Why the prompt is not offered on this platform, or ''. */
    private readonly problem: string;

    /**
     * On Windows the prompt is not offered: a call that needs it is stopped
     * with a sentence that says so. An opener of your own is used on every
     * platform.
     */
    constructor(opener: () => Terminal | null = openTerminal, platform: string = process.platform) {
        this.opener = opener;
        this.problem = opener === openTerminal && platform === 'win32' ? WINDOWS_TERMINAL : '';
    }

    available(): boolean {
        if (this.problem) return false;
        let opened: Terminal | null;
        try {
            opened = this.opener();
        } catch {
            return false;
        }
        if (opened === null) return false;
        try {
            opened.close();
        } catch {
            // Nothing to close.
        }
        return true;
    }

    describe(): string {
        return 'a prompt in this terminal';
    }

    ask(request: ApprovalRequest, options: { mayRemember: boolean }): Promise<ApprovalAnswer> {
        // One question on screen at a time, for every Guard of this process.
        const state = shared();
        const turn = state.terminal.then(() => this.question(request, options.mayRemember));
        state.terminal = turn.then(
            () => undefined,
            () => undefined,
        );
        return turn;
    }

    private async question(request: ApprovalRequest, mayRemember: boolean): Promise<ApprovalAnswer> {
        if (this.problem) return { status: UNAVAILABLE, detail: this.problem, channel: this.channel };
        let terminal: Terminal | null;
        try {
            terminal = this.opener();
        } catch {
            terminal = null;
        }
        if (terminal === null) return { status: UNAVAILABLE, detail: 'this process has no terminal', channel: this.channel };
        try {
            const choices = mayRemember ? '[y] yes, once   [s] yes, for this session   [N] no' : '[y] yes, once   [N] no';
            const lines = ['', `LumoAuth Guard: ${request.title}`];
            for (const line of request.description.split('\n')) lines.push(`  ${line}`);
            lines.push(`  ${choices}   (no answer in ${request.timeoutSeconds} s means no)`);
            terminal.write(`${lines.join('\n')}\n> `);
            terminal.discardTypedAhead?.();
            const line = await terminal.readLine(request.timeoutSeconds);
            if (line === null) {
                terminal.write('\nNo answer. The call does not run.\n');
                return { status: EXPIRED, detail: 'nobody answered in the terminal', channel: this.channel };
            }
            const answer = strip(line).toLowerCase();
            if (answer === 'y' || answer === 'yes') return { status: APPROVED, detail: '', channel: this.channel };
            if (mayRemember && (answer === 's' || answer === 'session')) {
                return { status: APPROVED, detail: '', channel: this.channel, remember: true };
            }
            return { status: REFUSED, detail: '', channel: this.channel };
        } catch {
            return { status: UNAVAILABLE, detail: 'this process has no terminal', channel: this.channel };
        } finally {
            try {
                terminal.close();
            } catch {
                // Already closed.
            }
        }
    }
}

// ── LumoAuth ────────────────────────────────────────────────────────────────

/**
 * The `authorization_details` of a tool call (SPEC §11.7).
 *
 * `type` is the capability up to its last `:` and `actions` holds the last
 * segment: `refunds:create` gives `refunds` and `["create"]`. `call_sha256`
 * makes the approval usable for this exact call only.
 */
export function actionDetails(capability: string, callSha256: string): Record<string, unknown> {
    const index = capability.lastIndexOf(':');
    const head = index === -1 ? '' : capability.slice(0, index);
    const tail = index === -1 ? capability : capability.slice(index + 1);
    // Nothing is cut here: the Guard blocks a call whose names do not fit (SPEC §11.3).
    return { type: head || capability, actions: head ? [tail] : [], call_sha256: callSha256 };
}

/** The first `max` characters of a text for a person. Counts characters, so no character is cut in half. */
function cutText(text: string, max: number): string {
    return text.length <= max ? text : [...text].slice(0, max).join('');
}

/** `sdk-<call id>`; a call id that does not fit gives way to the start of the digest, never to a cut id. */
function taskId(request: ApprovalRequest): string {
    if (request.callId && [...request.callId].length <= 124) return `sdk-${request.callId}`;
    return `sdk-${request.callSha256.slice(0, 16)}`;
}

export interface LumoAuthApproverOptions {
    /** Not set: the request goes to the agent's own owner (every plan). A user id asks that user (needs delegation). */
    onBehalfOf?: string | null;
    approvalDetails?: 'arguments' | 'none';
    notify?: (message: string) => void;
    /** Wait this many seconds. */
    sleep?: (seconds: number) => Promise<void> | void;
    /** The time in seconds, from a clock that only moves forward. */
    clock?: () => number;
}

export function stderr(message: string): void {
    process.stderr.write(`${message}\n`);
}

export function monotonic(): number {
    return performance.now() / 1000;
}

export function wait(seconds: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, Math.max(seconds, 0) * 1000);
    });
}

/** Ask the agent's owner through LumoAuth, and wait for the answer. */
export class LumoAuthApprover implements Approver {
    readonly channel = 'lumoauth';
    private readonly backend: Backend;
    private readonly onBehalfOf: string | null;
    private readonly approvalDetails: string;
    private readonly notify: (message: string) => void;
    private readonly sleep: (seconds: number) => Promise<void> | void;
    private readonly clock: () => number;

    constructor(backend: Backend, options: LumoAuthApproverOptions = {}) {
        this.backend = backend;
        this.onBehalfOf = options.onBehalfOf || null;
        this.approvalDetails = options.approvalDetails ?? 'arguments';
        this.notify = options.notify ?? stderr;
        this.sleep = options.sleep ?? wait;
        this.clock = options.clock ?? monotonic;
    }

    available(): boolean {
        return true;
    }

    describe(): string {
        return "a LumoAuth approval request to the agent's owner";
    }

    /** The request body (SPEC §7.5), with `host` `sdk` and the digest of the call. */
    body(request: ApprovalRequest): Record<string, unknown> {
        const withArguments = this.approvalDetails !== 'none';
        const meta: Record<string, unknown> = { kind: 'tool_call', host: 'sdk', tool: request.tool };
        if (request.server) meta.server = request.server;
        meta.capability = request.capability;
        meta.risk = request.risk;
        meta.why = cutText(request.why, 240);
        meta.title = cutText(request.title, 120);
        meta.args = withArguments ? [...request.argLines] : [];
        meta.arguments_sha256 = request.argumentsSha256;
        const body: Record<string, unknown> = {
            task_id: taskId(request),
            reason: cutText(withArguments ? request.description : request.descriptionWithoutArguments, 480),
            impact: request.impact,
            expires_in: Math.trunc(Math.min(Math.max(request.timeoutSeconds, 60), 600)),
            meta,
            authorization_details: actionDetails(request.capability, request.callSha256),
        };
        if (this.onBehalfOf) body.on_behalf_of = this.onBehalfOf;
        return body;
    }

    async ask(request: ApprovalRequest, options: AskOptions): Promise<ApprovalAnswer> {
        let created: ApprovalCreated;
        const body = this.body(request);
        const trace = request.traceparent ?? null;
        try {
            created = await this.backend.createApproval(body, trace);
        } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            return { status: UNAVAILABLE, detail: `LumoAuth could not take the request (${text})`, channel: this.channel };
        }
        if (created.status !== 'pending' || !created.token) {
            return { status: UNAVAILABLE, detail: created.detail || created.status, channel: this.channel };
        }
        const token = created.token;
        const record = { actionId: created.actionId ?? '', taskId: typeof body.task_id === 'string' ? body.task_id : '' };
        const where = created.delivery && created.delivery.length > 0 ? created.delivery.join(', ') : 'LumoAuth';
        let message = `LumoAuth Guard: waiting for approval of ${request.tool} (${where}).`;
        if (created.approvalUrl) message += ` The owner answers at ${created.approvalUrl}`;
        this.notify(message);
        try {
            options?.onRequested?.({
                channel: this.channel,
                approvalUrl: created.approvalUrl ?? null,
                delivery: [...(created.delivery ?? [])],
                timeoutSeconds: request.timeoutSeconds,
            });
        } catch {
            // The application's own function failed. The request waits as before.
        }
        const deadline = this.clock() + request.timeoutSeconds;
        for (;;) {
            let status: Readonly<Record<string, unknown>> = {};
            try {
                status = await this.backend.approvalStatus(token, trace);
            } catch (error) {
                if (error instanceof BackendRefused) {
                    return { status: UNAVAILABLE, detail: `LumoAuth refused the agent (${(error as Error).message})`, channel: this.channel, token, ...record };
                }
                if (!(error instanceof BackendUnavailable)) {
                    const text = error instanceof Error ? error.message : String(error);
                    return { status: UNAVAILABLE, detail: `LumoAuth could not be asked (${text})`, channel: this.channel, token, ...record };
                }
                // Not an answer: keep waiting until the time is over.
            }
            const state = typeof status === 'object' && status !== null ? status.status : undefined;
            if (state === 'approved') return { status: APPROVED, detail: '', channel: this.channel, token, ...record };
            if (state === 'denied') return { status: REFUSED, detail: '', channel: this.channel, token, ...record };
            if (state === 'expired') return { status: EXPIRED, detail: 'nobody answered in LumoAuth', channel: this.channel, token, ...record };
            if (this.clock() + POLL_SECONDS > deadline) {
                return { status: EXPIRED, detail: 'nobody answered in LumoAuth', channel: this.channel, token, ...record };
            }
            await this.sleep(POLL_SECONDS);
        }
    }
}

/** The approvers of one Guard, chosen from the `approvals` setting (SPEC §11.7). */
export class Channels {
    constructor(
        readonly setting: string,
        readonly host: Approver | null,
        readonly lumoauth: Approver | null,
    ) {}

    /** The approvers to try, in order. An approver that answers `unavailable` passes to the next. */
    order(): Approver[] {
        if (this.setting === 'off') return [];
        if (this.setting === 'host') return this.host !== null ? [this.host] : [];
        if (this.setting === 'lumoauth') return this.lumoauth !== null ? [this.lumoauth] : [];
        // auto: the host's own approval when a person can answer there, else LumoAuth.
        const ordered: Approver[] = [];
        if (this.host !== null && this.host.available()) ordered.push(this.host);
        if (this.lumoauth !== null) ordered.push(this.lumoauth);
        return ordered;
    }

    describe(): string {
        if (this.setting === 'off') return 'approvals are off: a call that needs approval is blocked';
        const order = this.order();
        if (order.length === 0) return 'no approval channel can reach a person: a call that needs approval is blocked';
        let text = order[0].describe();
        if (order.length > 1) text += `; when that is not possible, ${order[1].describe()}`;
        return text;
    }
}
