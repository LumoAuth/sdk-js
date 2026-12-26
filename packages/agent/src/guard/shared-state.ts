// State that every copy of the Guard code in one process shares.
//
// Each entry point of the package is built as its own file, so the code of
// the Guard can be loaded more than once (`@lumoauth/agent/guard` and an
// adapter, or the CommonJS and the ES module build). The current run and
// session, the default Guard and the turn at the terminal must still be one
// per process. They are kept on `globalThis` under a registered symbol.

import { AsyncLocalStorage } from 'node:async_hooks';

/** A guarded tool call that is running now. */
export interface OuterCall {
    /** The session of the call. Unset while the Guard still decides it. */
    session?: string;
    /** Set at the end of the call, where the scope cannot be put back. */
    over?: boolean;
    /** The running call around this one. */
    parent?: OuterCall;
}

/** The run and the session of the code that is running now. */
export interface Scope {
    run?: string;
    session?: string;
    /** The tool call that this code runs in. */
    outer?: OuterCall;
}

/** A Guard that has receipts to send before the process ends. */
export interface Flushable {
    flush(): Promise<number>;
    pendingReceipts(): number;
}

export interface SharedState {
    scope: AsyncLocalStorage<Scope>;
    /** The end of the last question on the terminal: one question on screen at a time. */
    terminal: Promise<void>;
    /** The Guard of the stored enrollment, made once for the process. */
    defaultGuard: unknown;
    /** Guards that send receipts. */
    flushables: Set<Flushable>;
    exitHook: boolean;
}

const KEY = Symbol.for('lumoauth.guard.shared-state.v1');

export function shared(): SharedState {
    const holder = globalThis as unknown as Record<symbol, SharedState | undefined>;
    let state = holder[KEY];
    if (state === undefined) {
        state = {
            scope: new AsyncLocalStorage<Scope>(),
            terminal: Promise.resolve(),
            defaultGuard: null,
            flushables: new Set(),
            exitHook: false,
        };
        holder[KEY] = state;
    }
    return state;
}

/** Send the queued receipts of every Guard when the process has nothing else left to do. */
export function flushAtExit(guard: Flushable): void {
    const state = shared();
    state.flushables.add(guard);
    if (state.exitHook) return;
    state.exitHook = true;
    process.on('beforeExit', () => {
        for (const item of state.flushables) {
            // `beforeExit` runs again after the requests ended; an empty queue ends the loop.
            if (item.pendingReceipts() > 0) void item.flush().catch(() => undefined);
        }
    });
}
