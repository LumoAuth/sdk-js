// @lumoauth/react runs in a browser, so it never sends `traceparent` (a
// browser would need a CORS preflight that allows the header). The package
// builds its clients without the tracing option, and this test keeps it so.
// The behaviour of those clients is tested in
// packages/client/tests/no-traceparent.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

function sources(directory) {
    return readdirSync(directory).flatMap((name) => {
        const path = join(directory, name);
        if (statSync(path).isDirectory()) return sources(path);
        return /\.tsx?$/.test(name) ? [path] : [];
    });
}

test('no source file of @lumoauth/react switches request tracing on', () => {
    const files = sources(SRC);
    assert.ok(files.length > 5);
    for (const file of files) {
        const text = readFileSync(file, 'utf8');
        assert.doesNotMatch(text, /traceFetch|pinTrace|traceparentProvider|traceparent\s*:/, file);
    }
});

test('the built package does not wrap fetch for tracing', () => {
    const dist = resolve(SRC, '../dist');
    for (const name of readdirSync(dist).filter((n) => /\.(mjs|js)$/.test(n))) {
        const text = readFileSync(join(dist, name), 'utf8');
        assert.doesNotMatch(text, /traceFetch\(|traceparent:\s*(true|!0)/, name);
    }
});
