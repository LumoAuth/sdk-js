// Workload Authorization Grant on a backend that holds credentials:
// lumo.auth.requestWorkloadGrant() and lumo.auth.redeemWorkloadGrant() send
// none of them. The subject token is the credential of the request, and the
// grant is the only credential of the redemption: no API key (secretKey), no
// client ID, no client secret, no Authorization header, and no proof of the
// backend's own DPoP signer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { LumoAuthBackend, WebCryptoDpopSigner, WORKLOAD_GRANT, decodeJws } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const TOKEN_URL = `${BASE}/orgs/acme-corp/api/v1/oauth/token`;
const AUDIENCE = 'https://auth.tickets.example';
const RESOURCE = 'https://tickets.example/mcp';
const ELSEWHERE = 'https://auth.tickets.example/oauth/token';
const GRANT_ANSWER = { access_token: 'GRANT.JWT.VALUE', issued_token_type: WORKLOAD_GRANT.TOKEN_TYPE, token_type: 'N_A', expires_in: 300 };
const TOKEN_ANSWER = { access_token: 'at-resource', token_type: 'Bearer', expires_in: 900, scope: 'tickets:read' };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const DPOP_PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });

/** A backend with an API key, a client ID and a client secret. */
function backend(answers, config = {}) {
    const calls = [];
    const queue = [...answers];
    const lumo = new LumoAuthBackend({
        baseUrl: BASE,
        secretKey: 'lmk_secret',
        orgId: 'acme-corp',
        clientId: 'orders-app',
        clientSecret: 'app-secret',
        fetch: async (url, init) => {
            calls.push({ url: String(url), init, headers: init.headers ?? {}, text: String(init.body), form: Object.fromEntries(new URLSearchParams(String(init.body))) });
            return queue.shift();
        },
        ...config,
    });
    return { lumo, calls };
}

function assertNoCredentials(call) {
    const names = Object.keys(call.headers).map((name) => name.toLowerCase());
    assert.equal(names.includes('authorization'), false, 'no Authorization header');
    assert.equal(names.includes('x-api-key'), false, 'no API key');
    for (const field of ['client_id', 'client_secret', 'client_assertion', 'client_assertion_type']) {
        assert.equal(field in call.form, false, `no ${field}`);
    }
    const sent = `${call.text} ${JSON.stringify(call.headers)}`;
    for (const secret of ['lmk_secret', 'app-secret', 'orders-app']) {
        assert.equal(sent.includes(secret), false, `${secret} is not sent`);
    }
}

test('a request sends none of the credentials of the backend', async () => {
    const { lumo, calls } = backend([json(200, GRANT_ANSWER)]);

    const grant = await lumo.auth.requestWorkloadGrant('agent-token', AUDIENCE, { scopes: ['tickets:read'] });

    assert.deepEqual(grant, { grant: 'GRANT.JWT.VALUE', expiresIn: 300, scope: null, audience: AUDIENCE });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, TOKEN_URL);
    assert.deepEqual(calls[0].form, {
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        requested_token_type: WORKLOAD_GRANT.TOKEN_TYPE,
        audience: AUDIENCE,
        subject_token: 'agent-token',
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        scope: 'tickets:read',
    });
    assertNoCredentials(calls[0]);
});

test('a redemption sends none of the credentials of the backend', async () => {
    for (const tokenEndpoint of [undefined, ELSEWHERE]) {
        const { lumo, calls } = backend([json(200, TOKEN_ANSWER)]);

        const token = await lumo.auth.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint });

        assert.deepEqual(token, TOKEN_ANSWER);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, tokenEndpoint ?? TOKEN_URL);
        assert.deepEqual(calls[0].form, {
            grant_type: WORKLOAD_GRANT.GRANT_TYPE,
            assertion: 'GRANT.JWT.VALUE',
            resource: RESOURCE,
        });
        assertNoCredentials(calls[0]);
    }
});

test("the backend's own DPoP signer is not used; a signer of the call is", async () => {
    const own = await WebCryptoDpopSigner.create(DPOP_PEM);
    const agents = await WebCryptoDpopSigner.create(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const { lumo, calls } = backend([json(200, GRANT_ANSWER), json(200, TOKEN_ANSWER), json(200, TOKEN_ANSWER)], { dpop: own });

    await lumo.auth.requestWorkloadGrant('agent-token', AUDIENCE);
    await lumo.auth.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint: ELSEWHERE });
    await lumo.auth.redeemWorkloadGrant('GRANT.JWT.VALUE', RESOURCE, { tokenEndpoint: ELSEWHERE, dpop: agents });

    assert.equal('DPoP' in calls[0].headers, false);
    assert.equal('DPoP' in calls[1].headers, false);
    const proof = decodeJws(calls[2].headers.DPoP);
    assert.equal(proof.payload.htu, ELSEWHERE);
    assert.deepEqual(proof.header.jwk, agents.jwk);
    for (const call of calls) assertNoCredentials(call);
});
