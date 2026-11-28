// Attestation-based client authentication (attest_jwt_client_auth):
// auth.clientAttestationHeaders() returns the header pair, with a proof of
// possession signed by the instance key (typ oauth-client-attestation-pop+jwt;
// iss = client_id, aud = the issuer, jti, iat, exp, challenge when given).
// Token, PAR, device and introspection calls take it as `clientAuth`, with a
// new proof for every request and client_id in the body.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { AuthModule, LumoAuthConfigError, signJws, decodeJws, verifyJwsSignature } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const ISSUER = `${BASE}/orgs/acme/api/v1`;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const instance = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const INSTANCE_PRIVATE = instance.privateKey.export({ format: 'jwk' });
const INSTANCE_PUBLIC = instance.publicKey.export({ format: 'jwk' });
const attester = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
const now = () => Math.floor(Date.now() / 1000);
const attestationFor = (sub, typ = 'oauth-client-attestation+jwt') =>
    signJws({ typ, kid: 'attester-1' }, { iss: 'https://attester.example', sub, iat: now(), exp: now() + 3600, cnf: { jwk: INSTANCE_PUBLIC } }, attester, 'ES256');

function auth(answers = [json(200, { access_token: 'at', token_type: 'Bearer', expires_in: 60 })], config = {}) {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url: String(url), headers: init.headers, body: new URLSearchParams(String(init.body)) });
        return answers[Math.min(calls.length - 1, answers.length - 1)].clone();
    };
    return { mod: new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'field-app', fetch, ...config }), calls };
}

test('clientAttestationHeaders(): the attestation as given and a PoP signed by the instance key', async () => {
    const { mod } = auth();
    const attestation = await attestationFor('field-app');
    const before = now();
    const headers = await mod.clientAttestationHeaders({ attestation, instanceKey: INSTANCE_PRIVATE, alg: 'ES256', challenge: 'srv-challenge-1' });
    assert.deepEqual(Object.keys(headers), ['OAuth-Client-Attestation', 'OAuth-Client-Attestation-PoP']);
    assert.equal(headers['OAuth-Client-Attestation'], attestation);
    const pop = decodeJws(headers['OAuth-Client-Attestation-PoP']);
    assert.deepEqual(pop.header, { typ: 'oauth-client-attestation-pop+jwt', alg: 'ES256' });
    assert.equal(await verifyJwsSignature(pop, INSTANCE_PUBLIC, 'ES256'), true);
    assert.equal(pop.payload.iss, 'field-app');
    assert.equal(pop.payload.aud, ISSUER);
    assert.equal(pop.payload.challenge, 'srv-challenge-1');
    assert.ok(pop.payload.iat >= before && pop.payload.iat <= before + 2);
    assert.equal(pop.payload.exp, pop.payload.iat + 60, 'LumoAuth requires exp; one minute by default');
    assert.ok(pop.payload.jti.length >= 22);
    const again = decodeJws((await mod.clientAttestationHeaders({ attestation, instanceKey: INSTANCE_PRIVATE }))['OAuth-Client-Attestation-PoP']);
    assert.notEqual(again.payload.jti, pop.payload.jti, 'a new jti every time');
});

test('clientAttestationHeaders(): alg follows the key; no challenge, no claim', async () => {
    const { mod } = auth();
    const headers = await mod.clientAttestationHeaders({ attestation: await attestationFor('field-app'), instanceKey: INSTANCE_PRIVATE, lifetime: 300 });
    const pop = decodeJws(headers['OAuth-Client-Attestation-PoP']);
    assert.equal(pop.header.alg, 'ES256');
    assert.equal('challenge' in pop.payload, false);
    assert.equal(pop.payload.exp - pop.payload.iat, 300);
});

test('clientAttestationHeaders(): refusals before signing', async () => {
    const { mod } = auth();
    const good = await attestationFor('field-app');
    await assert.rejects(mod.clientAttestationHeaders({ attestation: 'not-a-jwt', instanceKey: INSTANCE_PRIVATE }), LumoAuthConfigError);
    await assert.rejects(mod.clientAttestationHeaders({ attestation: await attestationFor('field-app', 'JWT'), instanceKey: INSTANCE_PRIVATE }), LumoAuthConfigError, 'typ');
    await assert.rejects(mod.clientAttestationHeaders({ attestation: await attestationFor('another-app'), instanceKey: INSTANCE_PRIVATE }), LumoAuthConfigError, 'sub');
    await assert.rejects(mod.clientAttestationHeaders({ attestation: good }), LumoAuthConfigError, 'no key');
    await assert.rejects(mod.clientAttestationHeaders({ attestation: good, instanceKey: INSTANCE_PRIVATE, lifetime: 601 }), LumoAuthConfigError, 'lifetime');
    await assert.rejects(mod.clientAttestationHeaders({ attestation: good, instanceKey: INSTANCE_PUBLIC }), LumoAuthConfigError, 'public key');
});

test('as clientAuth: the code exchange, refresh, PAR and device start send the pair and client_id, a new proof each time', async () => {
    const tokens = json(200, { access_token: 'at', token_type: 'Bearer', expires_in: 60 });
    const { mod, calls } = auth([tokens, tokens, json(201, { request_uri: 'urn:x', expires_in: 60 }), json(200, { device_code: 'd', user_code: 'U', verification_uri: 'https://v', expires_in: 60 })]);
    const clientAuth = mod.clientAttestationAuth({ attestation: await attestationFor('field-app'), instanceKey: INSTANCE_PRIVATE });
    assert.equal(clientAuth.method, 'attest_jwt_client_auth');
    await mod.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v', redirectUri: 'https://app/cb', clientAuth });
    await mod.refreshToken('rt', { clientAuth });
    await mod.pushAuthorizationRequest({ response_type: 'code' }, { clientAuth });
    await mod.deviceAuthorization({ clientAuth });
    const proofs = new Set();
    for (const call of calls) {
        assert.ok(call.headers['OAuth-Client-Attestation'], call.url);
        proofs.add(call.headers['OAuth-Client-Attestation-PoP']);
        assert.equal(call.body.get('client_id'), 'field-app', call.url);
        assert.equal(call.body.has('client_secret'), false, call.url);
    }
    assert.equal(proofs.size, 4, 'each request gets its own proof (jti is single-use)');
    assert.equal(calls[0].body.get('grant_type'), 'authorization_code');
    assert.equal(calls[1].body.get('grant_type'), 'refresh_token');
});

test('clientSecret and clientAuth together are refused', async () => {
    const { mod, calls } = auth();
    await assert.rejects(
        mod.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v', redirectUri: 'https://app/cb', clientSecret: 's', clientAuth: { method: 'none' } }),
        LumoAuthConfigError,
    );
    await assert.rejects(mod.refreshToken('rt', { clientSecret: 's', clientAuth: { method: 'none' } }), LumoAuthConfigError);
    assert.equal(calls.length, 0);
});
