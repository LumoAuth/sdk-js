// After a DPoP `use_dpop_nonce` answer the request is sent once more with
// the server's nonce. The server used up the jti of the first client
// assertion (and of an attestation proof), so the retry must carry a newly
// signed one: the same assertion again is refused with invalid_client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LumoAgent, ClientAssertionSigner, DpopProofSigner, attestWorkload, fetchWithDpop } from '../dist/index.mjs';
import { DelegationModule } from '@lumoauth/shared';

const BASE = 'https://auth.example.com';
const ORG = 'acme';
const NONCE_FIRST = () => new Response(JSON.stringify({ error: 'use_dpop_nonce', error_description: 'Authorization server requires nonce in DPoP proof' }), {
    status: 400,
    headers: { 'Content-Type': 'application/json', 'DPoP-Nonce': 'server-nonce-1' },
});
const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const jtiOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).jti;
const proofNonce = (proof) => JSON.parse(Buffer.from(proof.split('.')[1], 'base64url').toString()).nonce;

function recording(answers) {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url: String(url), headers: init.headers, body: String(init.body ?? '') });
        return answers[calls.length - 1]();
    };
    return { fetch, calls };
}

test('the agent sign-in signs a new client assertion for the nonce retry', async () => {
    const { fetch, calls } = recording([NONCE_FIRST, () => ok({ access_token: 'at', token_type: 'DPoP', expires_in: 3600 })]);
    const agent = new LumoAgent({
        baseUrl: BASE, orgId: ORG, clientId: 'agt_1',
        privateKey: ClientAssertionSigner.generate('ES256', 'k1'),
        dpop: await DpopProofSigner.generate(),
        fetch,
    });
    assert.equal(await agent.authenticate(), 'at');
    assert.equal(calls.length, 2);
    const [first, second] = calls.map((c) => new URLSearchParams(c.body).get('client_assertion'));
    assert.ok(first && second);
    assert.notEqual(jtiOf(first), jtiOf(second), 'two attempts, two jti');
    assert.equal(proofNonce(calls[0].headers.DPoP), undefined);
    assert.equal(proofNonce(calls[1].headers.DPoP), 'server-nonce-1');
});

test('the delegation exchange with private_key_jwt signs a new assertion for the retry', async () => {
    const { fetch, calls } = recording([NONCE_FIRST, () => ok({ access_token: 'delegated' })]);
    const signer = ClientAssertionSigner.generate('ES256', 'k1');
    const delegation = new DelegationModule({
        baseUrl: BASE, orgId: ORG, clientId: 'client_app',
        clientAuthentication: 'private_key_jwt',
        clientAssertion: () => signer.create('client_app', `${BASE}/orgs/${ORG}/api/v1`),
        agentToken: () => 'actor-tok',
        dpop: await DpopProofSigner.generate(),
        fetch,
    });
    delegation.setUserToken('s1', 'user-tok');
    assert.equal(await delegation.exchange('s1'), 'delegated');
    const [first, second] = calls.map((c) => new URLSearchParams(c.body).get('client_assertion'));
    assert.notEqual(jtiOf(first), jtiOf(second));
});

test('attestWorkload() asks a token function again for the retry; a string is sent again', async () => {
    let n = 0;
    const answer = () => ok({ access_token: 'at', token_type: 'DPoP', expires_in: 900, identity: {} });
    const fn = recording([NONCE_FIRST, answer]);
    await attestWorkload({ baseUrl: BASE, orgId: ORG, agentId: 'agt_1', attestationToken: () => `oidc-token-${++n}`, dpop: await DpopProofSigner.generate(), fetch: fn.fetch });
    assert.deepEqual(fn.calls.map((c) => JSON.parse(c.body).attestation_token), ['oidc-token-1', 'oidc-token-2']);
    const str = recording([NONCE_FIRST, answer]);
    await attestWorkload({ baseUrl: BASE, orgId: ORG, agentId: 'agt_1', attestationToken: 'oidc-token', dpop: await DpopProofSigner.generate(), fetch: str.fetch });
    assert.deepEqual(str.calls.map((c) => JSON.parse(c.body).attestation_token), ['oidc-token', 'oidc-token']);
});

test('fetchWithDpop() calls a request builder once per attempt', async () => {
    const { fetch, calls } = recording([NONCE_FIRST, () => ok({})]);
    const attempts = [];
    await fetchWithDpop(fetch, `${BASE}/orgs/${ORG}/api/v1/oauth/token`, (attempt) => {
        attempts.push(attempt);
        return { method: 'POST', body: `attempt=${attempt}` };
    }, await DpopProofSigner.generate());
    assert.deepEqual(attempts, [0, 1]);
    assert.deepEqual(calls.map((c) => c.body), ['attempt=0', 'attempt=1']);
});
