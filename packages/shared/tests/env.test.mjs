// The one helper that reads environment values: the standard LUMOAUTH_ name
// first, then each earlier name (sdk-contract/env.json).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readEnv, envFlag, firstSet } from '../dist/index.mjs';

const NAMES = ['LUMOAUTH_TEST_VALUE', 'LUMO_TEST_VALUE', 'TEST_VALUE'];
afterEach(() => {
    for (const name of NAMES) delete process.env[name];
});

test('the standard name wins, and two different values give one warning without the values', (t) => {
    const lines = [];
    t.mock.method(console, 'warn', (line) => lines.push(line));
    process.env.LUMOAUTH_TEST_VALUE = 'same-value';
    process.env.LUMO_TEST_VALUE = 'same-value';
    assert.equal(readEnv('LUMOAUTH_TEST_VALUE', 'LUMO_TEST_VALUE'), 'same-value');
    assert.deepEqual(lines, []);
    process.env.LUMOAUTH_TEST_VALUE = 'new-value';
    assert.equal(readEnv('LUMOAUTH_TEST_VALUE', 'LUMO_TEST_VALUE'), 'new-value');
    assert.equal(readEnv('LUMOAUTH_TEST_VALUE', 'LUMO_TEST_VALUE'), 'new-value');
    assert.deepEqual(lines, [
        '[lumoauth] LUMOAUTH_TEST_VALUE and LUMO_TEST_VALUE are both set, with different values. LUMOAUTH_TEST_VALUE is used: remove LUMO_TEST_VALUE.',
    ]);
});

test('a legacy name alone still works, in the listed order', () => {
    process.env.TEST_VALUE = 'second';
    assert.equal(readEnv('LUMOAUTH_TEST_VALUE', 'LUMO_TEST_VALUE', 'TEST_VALUE'), 'second');
    process.env.LUMO_TEST_VALUE = 'first';
    assert.equal(readEnv('LUMOAUTH_TEST_VALUE', 'LUMO_TEST_VALUE', 'TEST_VALUE'), 'first');
});

test('an empty standard name falls back to the legacy name; nothing set is undefined', () => {
    process.env.LUMOAUTH_TEST_VALUE = '';
    process.env.LUMO_TEST_VALUE = 'legacy';
    assert.equal(readEnv('LUMOAUTH_TEST_VALUE', 'LUMO_TEST_VALUE'), 'legacy');
    process.env.LUMO_TEST_VALUE = '';
    assert.equal(readEnv('LUMOAUTH_TEST_VALUE', 'LUMO_TEST_VALUE'), undefined);
    assert.equal(readEnv('LUMOAUTH_TEST_VALUE'), undefined);
});

test('firstSet takes the first value that is a non-empty string', () => {
    assert.equal(firstSet(undefined, '', null, 'a', 'b'), 'a');
    assert.equal(firstSet('', undefined), undefined);
    assert.equal(firstSet(), undefined);
});

test('envFlag: 1 and true (any case) switch on; every other value is off', () => {
    for (const on of ['1', 'true', 'TRUE', 'True']) {
        process.env.LUMOAUTH_TEST_VALUE = on;
        assert.equal(envFlag('LUMOAUTH_TEST_VALUE'), true, on);
    }
    for (const off of ['', '0', 'false', 'no', 'yes', 'on', ' 1']) {
        process.env.LUMOAUTH_TEST_VALUE = off;
        assert.equal(envFlag('LUMOAUTH_TEST_VALUE'), false, JSON.stringify(off));
    }
    delete process.env.LUMOAUTH_TEST_VALUE;
    assert.equal(envFlag('LUMOAUTH_TEST_VALUE'), false);
});
