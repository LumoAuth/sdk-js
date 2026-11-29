// tokenExchange() with DPoP (pass 3): a DPoP signer (per call, or the
// backend's `dpop`) puts a new proof on every attempt, and a use_dpop_nonce
// retry signs a new client assertion (clientAuth with privateKey, or a
// clientAssertion function). A fixed assertion string is refused with DPoP,
// because the retry could not re-sign it; without DPoP it still works.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { LumoAuthBackend, LumoAuthConfigError, WebCryptoDpopSigner, decodeJws } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const NONCE = () => json(400, { error: 'use_dpop_nonce', error_description: 'Authorization server requires nonce in DPoP proof' }, { 'DPoP-Nonce': 'tx-nonce' });
const ISSUED = () => json(200, { access_token: 'exchanged', token_type: 'DPoP', expires_in: 300, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' });
const CLIENT_PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const DPOP_PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });

function backend(answers, config = {}) {
    const calls = [];
    const lumo = new LumoAuthBackend({
        baseUrl: BASE, secretKey: 'lmk_test', orgId: 'acme', clientId: 'orders-app', clientSecret: 'app-secret',
        fetch: async (url, init) => {
            calls.push({ url: String(url), headers: init.headers, body: new URLSearchParams(String(init.body)) });
            return answers[Math.min(calls.length - 1, answers.length - 1)]();
        },
        ...config,
    });
    return { lumo, calls };
}

test('per-call dpop and clientAuth with privateKey: the nonce retry carries a new assertion and the nonce', async () => {
    const dpop = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { lumo, calls } = backend([NONCE, ISSUED], { clientSecret: undefined });
    const result = await lumo.auth.tokenExchange({
        subjectToken: 'user-at',
        resource: 'https://inventory.example.com',
        clientAuth: { method: 'private_key_jwt', privateKey: CLIENT_PEM, kid: 'orders-1' },
        dpop,
    });
    assert.equal(result.token_type, 'DPoP');
    assert.equal(calls.length, 2);
    for (const call of calls) {
        assert.equal(call.url, `${BASE}/orgs/acme/api/v1/oauth/token`);
        assert.equal(call.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange');
        assert.equal(call.body.get('subject_token'), 'user-at');
        assert.equal(call.body.get('resource'), 'https://inventory.example.com');
        assert.equal(decodeJws(call.headers.DPoP).header.typ, 'dpop+jwt');
    }
    const [first, retry] = calls.map((c) => decodeJws(c.body.get('client_assertion')));
    assert.notEqual(first.payload.jti, retry.payload.jti, 'a new assertion for the retry');
    assert.equal(first.payload.aud, `${BASE}/orgs/acme/api/v1`);
    assert.equal(decodeJws(calls[1].headers.DPoP).payload.nonce, 'tx-nonce');
    assert.equal(decodeJws(calls[0].headers.DPoP).payload.nonce, undefined);
});

test("the backend's dpop option applies; a clientAssertion function is asked again for the retry", async () => {
    const dpop = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { lumo, calls } = backend([NONCE, ISSUED], { dpop });
    let n = 0;
    await lumo.auth.tokenExchange({ subjectToken: 'user-at', clientAuthentication: 'private_key_jwt', clientAssertion: () => `assertion-${++n}` });
    assert.deepEqual(calls.map((c) => c.body.get('client_assertion')), ['assertion-1', 'assertion-2']);
    assert.ok(calls.every((c) => c.headers.DPoP));
});

test('client_secret_basic with DPoP keeps the Basic header next to the proof', async () => {
    const dpop = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { lumo, calls } = backend([ISSUED]);
    await lumo.auth.tokenExchange({ subjectToken: 'user-at', clientAuthentication: 'client_secret_basic', dpop });
    assert.equal(calls[0].headers.Authorization, `Basic ${Buffer.from('orders-app:app-secret').toString('base64')}`);
    assert.ok(calls[0].headers.DPoP);
    assert.equal(calls[0].body.has('client_secret'), false);
});

test('a fixed assertion string is refused with DPoP, before any request; without DPoP it still works', async () => {
    const dpop = await WebCryptoDpopSigner.create(DPOP_PEM);
    const withDpop = backend([ISSUED]);
    await assert.rejects(
        withDpop.lumo.auth.tokenExchange({ subjectToken: 'u', clientAuthentication: 'private_key_jwt', clientAssertion: 'signed.jwt.once', dpop }),
        (e) => e instanceof LumoAuthConfigError && /works for one request/.test(e.message),
    );
    await assert.rejects(
        withDpop.lumo.auth.tokenExchange({ subjectToken: 'u', clientAuth: { method: 'private_key_jwt', clientAssertion: 'signed.jwt.once' }, dpop }),
        LumoAuthConfigError,
    );
    assert.equal(withDpop.calls.length, 0);
    const plain = backend([ISSUED]);
    await plain.lumo.auth.tokenExchange({ subjectToken: 'u', clientAuthentication: 'private_key_jwt', clientAssertion: 'signed.jwt.once' });
    assert.equal(plain.calls[0].body.get('client_assertion'), 'signed.jwt.once');
    assert.equal(plain.calls[0].headers.DPoP, undefined);
});

test('clientAuth is one way to authenticate: not with clientAuthentication, clientSecret or clientAssertion', async () => {
    const { lumo, calls } = backend([ISSUED]);
    const clientAuth = { method: 'private_key_jwt', privateKey: CLIENT_PEM };
    await assert.rejects(lumo.auth.tokenExchange({ subjectToken: 'u', clientAuth, clientSecret: 'x' }), LumoAuthConfigError);
    await assert.rejects(lumo.auth.tokenExchange({ subjectToken: 'u', clientAuth, clientAuthentication: 'client_secret_post' }), LumoAuthConfigError);
    await assert.rejects(lumo.auth.tokenExchange({ subjectToken: 'u', clientAuth, clientAssertion: () => 'a' }), LumoAuthConfigError);
    assert.equal(calls.length, 0);
});
