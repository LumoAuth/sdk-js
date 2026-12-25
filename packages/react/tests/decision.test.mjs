// The answer of an authorization check belongs to the question that it was
// asked for. usePermission(), useZanzibar() and useAbac() (and so <Protect>)
// show nothing as allowed while the answer for the current question is
// missing, after a failed check, and for an answer that is not `true`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
// Built by the test script into tests/.build (not a dist entry).
import { currentDecision, decisionAnswer } from './.build/decision.mjs';

const client = {};

test('nothing to ask: not allowed, not pending', () => {
    assert.deepEqual(currentDecision(null, null, client), { allowed: false, pending: false });
    // An old yes does not count once nobody is signed in.
    assert.deepEqual(currentDecision(decisionAnswer('permission:a', client, true), null, client), { allowed: false, pending: false });
});

test('no answer yet: pending and not allowed', () => {
    assert.deepEqual(currentDecision(null, 'permission:a', client), { allowed: false, pending: true });
});

test('the answer for the current question counts', () => {
    assert.deepEqual(currentDecision(decisionAnswer('permission:a', client, true), 'permission:a', client), { allowed: true, pending: false });
    assert.deepEqual(currentDecision(decisionAnswer('permission:a', client, false), 'permission:a', client), { allowed: false, pending: false });
});

test('a yes for another question is never shown for the new one', () => {
    const yes = decisionAnswer('permission:a', client, true);
    assert.deepEqual(currentDecision(yes, 'permission:b', client), { allowed: false, pending: true });
});

test('a yes that another client got does not count', () => {
    const yes = decisionAnswer('permission:a', {}, true);
    assert.deepEqual(currentDecision(yes, 'permission:a', client), { allowed: false, pending: true });
});

test('only the boolean true is a yes', () => {
    for (const result of ['true', 1, {}, [], null, undefined, 'allowed', Promise.resolve(true)]) {
        const answer = decisionAnswer('permission:a', client, result);
        assert.equal(answer.allowed, false, String(result));
        assert.equal(currentDecision(answer, 'permission:a', client).allowed, false);
    }
    assert.equal(decisionAnswer('permission:a', client, true).allowed, true);
});
