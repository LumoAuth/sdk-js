#!/usr/bin/env node
// The `lumoauth-guard` command: setup, status, selftest, lock, unlock.

import { main } from './setup';

// Ctrl-C ends the command the way a shell expects.
process.once('SIGINT', () => {
    process.stdout.write('\nStopped.\n');
    process.exit(130);
});

main(process.argv.slice(2)).then(
    (code) => {
        // The exit code is set, and the process ends when its last request ended.
        process.exitCode = code;
    },
    (error: unknown) => {
        process.stderr.write(`lumoauth-guard: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    },
);
