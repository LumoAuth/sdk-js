// callDigest(name, args) is the digest of one exact call, as LumoAuth
// computes it. The cases come from sdk-contract/vectors/call-digest.json.
//
// Skips the vector cases when the contract is not checked out next to
// sdk-js (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { callDigest, callCanonicalJson, argumentsSha256, canonicalArgumentsJson, LumoAuthValidationError } from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/call-digest.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/call-digest.json'), 'utf8')) : { cases: [] };

test('the vector holds 27 cases', { skip }, () => {
    assert.equal(vector.cases.length, 27);
});

for (const [index, c] of vector.cases.entries()) {
    test(`call digest ${index + 1}: ${c.description}`, { skip }, () => {
        const args = c.arguments_json === null ? null : JSON.parse(c.arguments_json);
        assert.equal(callCanonicalJson(c.name, args), c.canonical);
        assert.equal(callDigest(c.name, args), c.call_sha256);
        // The text is hashed as UTF-8, as Node's own SHA-256 hashes it.
        assert.equal(createHash('sha256').update(c.canonical, 'utf8').digest('hex'), c.call_sha256);
    });
}

test('absent, null and empty arguments give one digest', () => {
    const empty = callDigest('ping', {});
    assert.equal(callDigest('ping'), empty);
    assert.equal(callDigest('ping', null), empty);
    assert.equal(callDigest('ping', undefined), empty);
    assert.match(empty, /^[0-9a-f]{64}$/);
});

test('the name is used as it is: no trimming and no change of case', () => {
    const digest = callDigest('send_email', { to: 'a@example.com' });
    assert.notEqual(callDigest(' send_email', { to: 'a@example.com' }), digest);
    assert.notEqual(callDigest('Send_Email', { to: 'a@example.com' }), digest);
    assert.equal(callDigest('', {}), createHash('sha256').update('{"arguments":{},"name":""}').digest('hex'));
});

test('a member without a value is absent, as JSON.stringify leaves it out', () => {
    assert.equal(callDigest('t', { a: 1, b: undefined }), callDigest('t', { a: 1 }));
    assert.equal(callDigest('t', Object.assign(Object.create(null), { a: 1 })), callDigest('t', { a: 1 }));
});

test('a call without a canonical form is refused, and never digested as something else', () => {
    const cycle = {};
    cycle.self = cycle;
    let deep = {};
    for (let i = 0; i < 300; i++) deep = { d: deep };
    const refused = [
        [42, {}],
        [null, {}],
        ['t', []],
        ['t', 'text'],
        ['t', 7],
        ['t', new Date(0)],
        ['t', new Map()],
        ['t', { n: NaN }],
        ['t', { n: Infinity }],
        ['t', { n: -Infinity }],
        ['t', { big: 10n }],
        ['t', { f: () => 1 }],
        ['t', { s: Symbol('s') }],
        ['t', { at: new Date(0) }],
        ['t', { list: [1, undefined] }],
        // eslint-disable-next-line no-sparse-arrays
        ['t', { list: [1, , 3] }],
        ['t', cycle],
        ['t', deep],
        ['t', { text: 'lone \ud83d' }],
        ['t', { text: '\ude00 lone' }],
        ['t', { ['key \ud83d']: 1 }],
        ['name \udc00', {}],
    ];
    for (const [name, args] of refused) {
        assert.throws(
            () => callDigest(name, args),
            (error) => error instanceof LumoAuthValidationError && /has no digest/.test(error.message),
            `callDigest(${String(typeof name)}, ${Object.prototype.toString.call(args)})`,
        );
        assert.throws(() => callCanonicalJson(name, args), LumoAuthValidationError);
    }
    // A pair of surrogates is one character and is fine.
    assert.match(callDigest('t', { text: 'ok \ud83d\ude00' }), /^[0-9a-f]{64}$/);
});

test('the refusal names the reason and never the arguments', () => {
    try {
        callDigest('create_refund', { card: '4111111111111111', when: new Date(0) });
        assert.fail('no error');
    } catch (error) {
        assert.ok(error instanceof LumoAuthValidationError);
        assert.match(error.message, /a value of type Date has no JSON form/);
        assert.ok(!error.message.includes('4111111111111111'));
        assert.equal(error.issues[0].field, 'arguments');
    }
});

test('the receipt digest uses the same canonical routine', () => {
    const args = { order_id: 'order_8841', amount: '50.00', nested: { b: [1, 2, { z: null, a: true }], a: 1.0 } };
    const text = canonicalArgumentsJson(args);
    // The call text holds the receipt text as its `arguments` member.
    assert.equal(callCanonicalJson('create_refund', args), `{"arguments":${text},"name":"create_refund"}`);
    assert.equal(argumentsSha256(args), createHash('sha256').update(text, 'utf8').digest('hex'));
    // Where the call digest refuses, the receipt digest is that of "[unserializable]".
    const unserializable = createHash('sha256').update('"[unserializable]"').digest('hex');
    for (const bad of [{ n: NaN }, { at: new Date(0) }, { text: 'lone \ud83d' }, { list: [undefined] }]) {
        assert.equal(canonicalArgumentsJson(bad), '"[unserializable]"');
        assert.equal(argumentsSha256(bad), unserializable);
        assert.throws(() => callDigest('t', bad), LumoAuthValidationError);
    }
});
