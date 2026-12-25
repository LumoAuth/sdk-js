// The rules of a DPoP proof, run against one verifier. The cases come from
// sdk-contract/vectors/dpop-proof.json (jti_cases, iat_cases, replay_cases).
//
// Every verifier of the SDK runs this file through a small adapter: the
// access token verifier and the bearer core of @lumoauth/agent, the Express
// middleware and the Next.js wrappers. Not a test file itself.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/dpop-proof.json')));

export const skip = !CONTRACT && 'sdk-contract not found';
export const vector = CONTRACT
    ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/dpop-proof.json'), 'utf8'))
    : { jti_cases: [], iat_cases: [], replay_cases: [], values: {} };

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const seconds = () => Math.floor(Date.now() / 1000);

/** A proof key: an EC P-256 pair with its public JWK and its RFC 7638 thumbprint. */
export function proofKey() {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const { kty, crv, x, y } = pair.publicKey.export({ format: 'jwk' });
    const jwk = { kty, crv, x, y };
    const thumbprint = createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
    return { privateKey: pair.privateKey, jwk, thumbprint };
}

/**
 * A signed proof with exactly the claims that are given. `jti: null` leaves
 * the claim out; `iat` is in seconds. Without `jti`, a random one of 32
 * characters is used.
 */
export function proofWith(key, { method, url, accessToken, jti, iat }) {
    const claims = { htm: method, htu: url.split('?')[0].split('#')[0], iat: iat ?? seconds() };
    if (jti === undefined) claims.jti = randomBytes(24).toString('base64url');
    else if (jti !== null) claims.jti = jti;
    if (accessToken !== undefined) claims.ath = createHash('sha256').update(accessToken, 'ascii').digest('base64url');
    const input = `${b64({ typ: 'dpop+jwt', alg: 'ES256', jwk: key.jwk })}.${b64(claims)}`;
    const signature = cryptoSign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
    return `${input}.${signature.toString('base64url')}`;
}

/**
 * Register the vector's cases for one verifier.
 *
 * @param test `test` of node:test.
 * @param name The verifier's name, for the test titles.
 * @param adapter.method, adapter.url The request that every proof is made for.
 * @param adapter.mint `(thumbprint) => access token` bound to that key.
 * @param adapter.create `({ maxAgeSeconds }) => verifier`: one verifier with
 *   its own replay record. It may throw when the option is refused.
 * @param adapter.accepts `(verifier, { token, proof }) => Promise<boolean>`:
 *   true when the request passed, false when the verifier refused it.
 */
export function dpopProofRuleTests(test, name, adapter) {
    const { method, url } = adapter;
    const request = (key, claims = {}) => {
        const token = adapter.mint(key.thumbprint);
        return { token, proof: proofWith(key, { method, url, accessToken: token, ...claims }) };
    };

    for (const c of vector.jti_cases) {
        test(`${name}: jti ${c.why} is ${c.accepted ? 'accepted' : 'refused'}`, { skip }, async () => {
            const verifier = adapter.create({});
            assert.equal(await adapter.accepts(verifier, request(proofKey(), { jti: c.jti })), c.accepted);
        });
    }

    test(`${name}: a jti of 512 characters is the longest`, { skip }, async () => {
        const verifier = adapter.create({});
        const max = vector.values.jti_max_characters;
        assert.equal(max, 512);
        assert.equal(await adapter.accepts(verifier, request(proofKey(), { jti: 'a'.repeat(max) })), true);
        assert.equal(await adapter.accepts(verifier, request(proofKey(), { jti: 'b'.repeat(max + 1) })), false);
        // Characters are counted, not UTF-16 units: 16 astral characters are enough.
        assert.equal(await adapter.accepts(verifier, request(proofKey(), { jti: '\u{1F600}'.repeat(16) })), true);
        assert.equal(await adapter.accepts(verifier, request(proofKey(), { jti: '\u{1F600}'.repeat(8) })), false);
    });

    for (const c of vector.iat_cases) {
        const option = 'max_age_seconds' in c ? `, max age ${c.max_age_seconds}` : '';
        test(`${name}: iat ${c.offset_seconds >= 0 ? '+' : ''}${c.offset_seconds} s${option} is ${c.accepted ? 'accepted' : 'refused'}`, { skip }, async () => {
            let verifier;
            try {
                verifier = adapter.create('max_age_seconds' in c ? { maxAgeSeconds: c.max_age_seconds } : {});
            } catch (error) {
                // An option above the limit is refused when the verifier is created: nothing is accepted.
                assert.equal(error?.name, 'LumoAuthConfigError', String(error));
                assert.equal(c.accepted, false);
                assert.ok(c.max_age_seconds > vector.values.max_age_seconds_limit);
                return;
            }
            assert.equal(await adapter.accepts(verifier, request(proofKey(), { iat: seconds() + c.offset_seconds })), c.accepted);
        });
    }

    test(`${name}: a max age that is not a whole number from 1 to 300 is refused`, { skip }, async () => {
        for (const maxAgeSeconds of [301, 900, 0, -1, 60.5, '300', Infinity, NaN]) {
            let accepted;
            try {
                const verifier = adapter.create({ maxAgeSeconds });
                accepted = await adapter.accepts(verifier, request(proofKey()));
            } catch (error) {
                assert.equal(error?.name, 'LumoAuthConfigError', `${maxAgeSeconds}: ${error}`);
                accepted = false;
            }
            assert.equal(accepted, false, `max age ${String(maxAgeSeconds)}`);
        }
    });

    for (const c of vector.replay_cases) {
        const title = `${name}: the same jti again after ${c.second_at - c.first_at} s${c.other_key ? ' under another key' : ''} is ${c.accepted_second ? 'accepted' : 'refused'}`;
        test(title, { skip }, async (t) => {
            // The clock of the process is moved, so that the record's lifetime is what is tested.
            t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
            const verifier = adapter.create({});
            const key = proofKey();
            const jti = randomBytes(24).toString('base64url');
            // A proof whose iat is as far ahead as the skew allows stays inside
            // the iat window for 120 seconds: only the replay record refuses it.
            const iat = seconds() + vector.values.future_skew_seconds;
            const first = request(key, { jti, iat });
            assert.equal(await adapter.accepts(verifier, first), true, 'the first use is accepted');
            t.mock.timers.tick((c.second_at - c.first_at) * 1000);
            const second = c.other_key ? request(proofKey(), { jti, iat }) : first;
            assert.equal(await adapter.accepts(verifier, second), c.accepted_second);
        });
    }

    test(`${name}: the replay record outlives a proof that an age of 300 seconds accepts`, { skip }, async (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        const verifier = adapter.create({ maxAgeSeconds: 300 });
        const key = proofKey();
        const first = request(key, { iat: seconds() + 60 });
        assert.equal(await adapter.accepts(verifier, first), true);
        // 359 seconds later the proof is 299 seconds old: inside the window, and still on record.
        t.mock.timers.tick(359_000);
        const again = { token: adapter.mint(key.thumbprint), proof: first.proof };
        // The token of the first request is bound into the proof (ath), so the same pair is sent.
        assert.equal(await adapter.accepts(verifier, first), false);
        assert.equal(await adapter.accepts(verifier, again), false);
    });

    test(`${name}: a replay record that cannot be written refuses the proof`, { skip }, async () => {
        if (!adapter.supportsReplayCache) return;
        const failing = { add: async () => { throw new Error('the store is down'); } };
        const verifier = adapter.create({ replayCache: failing });
        assert.equal(await adapter.accepts(verifier, request(proofKey())), false);
        const lying = { add: () => 'yes' };
        assert.equal(await adapter.accepts(adapter.create({ replayCache: lying }), request(proofKey())), false);
    });
}
