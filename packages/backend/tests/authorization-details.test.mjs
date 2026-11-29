// RFC 9396 authorization_details in @lumoauth/backend (pass 3): the server's
// request objects (any key form) carry them as an array claim, a confidential
// device authorization sends them, and introspection keeps the claim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { LumoAuthBackend, LumoAuthConfigError, decodeJws } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const DETAILS = [{ type: 'account_information', actions: ['list_accounts'], locations: ['https://accounts.example.com'], 'x-extra': 1 }];
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function backend(answer) {
    const calls = [];
    const lumo = new LumoAuthBackend({
        baseUrl: BASE, secretKey: 'lmk_test', orgId: 'acme', clientId: 'orders-app', clientSecret: 'app-secret',
        fetch: async (url, init) => {
            calls.push({ url: String(url), body: new URLSearchParams(String(init.body)) });
            return answer();
        },
    });
    return { lumo, calls };
}

test('createRequestObject() with a PEM key writes the list as an array claim', async () => {
    const { lumo } = backend(() => json(200, {}));
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
    const jwt = await lumo.auth.createRequestObject({ response_type: 'code', authorization_details: DETAILS }, { key: pem, kid: 'k1' });
    assert.deepEqual(decodeJws(jwt).payload.authorization_details, DETAILS);
    await assert.rejects(lumo.auth.createRequestObject({ authorization_details: [{ type: '' }] }, { key: pem }), LumoAuthConfigError);
});

test('deviceAuthorization() of a confidential client sends them next to the secret', async () => {
    const { lumo, calls } = backend(() => json(200, { device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri: `${BASE}/device`, expires_in: 600 }));
    await lumo.auth.deviceAuthorization({ scope: 'openid', authorizationDetails: DETAILS });
    assert.equal(calls[0].body.get('client_secret'), 'app-secret');
    assert.deepEqual(JSON.parse(calls[0].body.get('authorization_details')), DETAILS);
});

test('introspect() keeps the authorization_details of an active token as the server sent it', async () => {
    const { lumo } = backend(() => json(200, { active: true, sub: 'user-1', authorization_details: DETAILS }));
    const result = await lumo.auth.introspect('at-1');
    assert.deepEqual(result.authorization_details, DETAILS);
});
