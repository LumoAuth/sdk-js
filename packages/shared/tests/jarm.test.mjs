// JARM: auth.verifyAuthorizationResponse() checks the `response` JWT of a
// callback before its code or state is used: the signature against the
// issuer's keys (discovery -> jwks_uri, cached, one refetch on an unknown
// kid), an allowed asymmetric alg (never none or HMAC), iss = the issuer,
// aud = the client ID, exp (and nbf), and state when it is expected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { AuthModule, LumoAuthValidationError, signJws, base64UrlEncode } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const ISSUER = `${BASE}/orgs/acme/api/v1`;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function issuerKey(kid, alg = 'RS256') {
    const pair = alg.startsWith('ES') ? generateKeyPairSync('ec', { namedCurve: 'P-256' }) : generateKeyPairSync('rsa', { modulusLength: 2048 });
    return { kid, alg, private: pair.privateKey.export({ format: 'jwk' }), public: { ...pair.publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg } };
}

function setup(keys, config = {}) {
    const calls = [];
    let jwks = { keys: keys.map((k) => k.public) };
    const fetch = async (url) => {
        calls.push(String(url));
        if (String(url).endsWith('/.well-known/openid-configuration')) return json(200, { issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
        if (String(url).endsWith('/.well-known/jwks.json')) return json(200, jwks);
        return json(404, {});
    };
    const mod = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'web-app', fetch, ...config });
    return { mod, calls, rotate: (next) => { jwks = { keys: next.map((k) => k.public) }; } };
}

const now = () => Math.floor(Date.now() / 1000);
const responseJwt = (key, claims = {}, header = {}) =>
    signJws({ kid: key.kid, ...header }, { iss: ISSUER, aud: 'web-app', exp: now() + 600, iat: now(), code: 'code-1', state: 'st-1', ...claims }, key.private, key.alg);

test('a valid response gives its parameters; the keys come from discovery and are cached', async () => {
    const key = issuerKey('tenant-1');
    const { mod, calls } = setup([key]);
    const result = await mod.verifyAuthorizationResponse(await responseJwt(key), { expectedState: 'st-1' });
    assert.deepEqual(result, { iss: ISSUER, code: 'code-1', state: 'st-1' });
    assert.deepEqual(calls, [`${ISSUER}/.well-known/openid-configuration`, `${ISSUER}/.well-known/jwks.json`]);
    await mod.verifyAuthorizationResponse(await responseJwt(key));
    assert.equal(calls.length, 2, 'cached');
});

test('an error response is returned, not thrown', async () => {
    const key = issuerKey('tenant-1', 'ES256');
    const { mod } = setup([key]);
    const result = await mod.verifyAuthorizationResponse(await responseJwt(key, { code: undefined, error: 'access_denied', error_description: 'The user denied' }));
    assert.equal(result.error, 'access_denied');
    assert.equal(result.code, undefined);
});

test('an unknown kid refetches the keys once (key rotation)', async () => {
    const old = issuerKey('old');
    const fresh = issuerKey('new');
    const { mod, calls, rotate } = setup([old]);
    await mod.verifyAuthorizationResponse(await responseJwt(old));
    rotate([old, fresh]);
    await mod.verifyAuthorizationResponse(await responseJwt(fresh));
    assert.equal(calls.filter((u) => u.endsWith('jwks.json')).length, 2);
    await assert.rejects(mod.verifyAuthorizationResponse(await responseJwt(issuerKey('nobody'))), LumoAuthValidationError);
    assert.equal(calls.filter((u) => u.endsWith('jwks.json')).length, 2, 'no refetch within 30 s of the last one');
});

const refused = async (what, makeJwt, options = {}, config = {}) => {
    const key = issuerKey('tenant-1');
    const { mod } = setup([key], config);
    await assert.rejects(mod.verifyAuthorizationResponse(await makeJwt(key), options), (e) => {
        assert.ok(e instanceof LumoAuthValidationError, `${what}: ${e?.name} ${e?.message}`);
        assert.equal(e.issues[0].code, 'invalid_authorization_response');
        return true;
    }, what);
};

test('refusals: signature, iss, aud, exp, nbf, state, kid', async () => {
    await refused('signed with another key', async (k) => responseJwt({ ...issuerKey('x'), kid: k.kid }));
    await refused('another issuer', (k) => responseJwt(k, { iss: 'https://evil.example' }));
    await refused('another audience', (k) => responseJwt(k, { aud: 'someone-else' }));
    await refused('expired', (k) => responseJwt(k, { exp: now() - 120 }));
    await refused('no exp', (k) => responseJwt(k, { exp: undefined }));
    await refused('not yet valid', (k) => responseJwt(k, { nbf: now() + 600 }));
    await refused('state mismatch', (k) => responseJwt(k), { expectedState: 'other' });
    await refused('no kid', (k) => signJws({}, { iss: ISSUER, aud: 'web-app', exp: now() + 60 }, k.private, k.alg));
    await refused('wrong client', (k) => responseJwt(k), { clientId: 'other-app' });
});

test('refusals: alg none, HMAC and garbage, before any key is fetched', async () => {
    const key = issuerKey('tenant-1');
    const { mod, calls } = setup([key]);
    const body = base64UrlEncode(JSON.stringify({ iss: ISSUER, aud: 'web-app', exp: now() + 60, code: 'c' }));
    for (const alg of ['none', 'HS256']) {
        const jwt = `${base64UrlEncode(JSON.stringify({ alg, kid: 'tenant-1' }))}.${body}.${alg === 'none' ? 'x' : 'c2ln'}`;
        await assert.rejects(mod.verifyAuthorizationResponse(jwt), LumoAuthValidationError, alg);
    }
    await assert.rejects(mod.verifyAuthorizationResponse('not-a-jwt'), LumoAuthValidationError);
    await assert.rejects(mod.verifyAuthorizationResponse(''), LumoAuthValidationError);
    assert.equal(calls.length, 0);
});

test('an aud list that names the client is accepted; clock skew is 60 s', async () => {
    const key = issuerKey('tenant-1');
    const { mod } = setup([key]);
    assert.equal((await mod.verifyAuthorizationResponse(await responseJwt(key, { aud: ['other', 'web-app'] }))).code, 'code-1');
    assert.equal((await mod.verifyAuthorizationResponse(await responseJwt(key, { exp: now() - 30 }))).code, 'code-1');
});

test('on a custom domain the issuer is the bare domain', async () => {
    const key = issuerKey('tenant-1');
    const calls = [];
    const fetch = async (url) => {
        calls.push(String(url));
        if (String(url).endsWith('openid-configuration')) return json(200, { issuer: 'https://auth.acme.com', jwks_uri: 'https://auth.acme.com/api/v1/.well-known/jwks.json' });
        return json(200, { keys: [key.public] });
    };
    const mod = new AuthModule({ customDomain: 'auth.acme.com', clientId: 'web-app', fetch });
    const jwt = await signJws({ kid: 'tenant-1' }, { iss: 'https://auth.acme.com', aud: 'web-app', exp: now() + 60, code: 'c' }, key.private, 'RS256');
    assert.equal((await mod.verifyAuthorizationResponse(jwt)).code, 'c');
    assert.equal(calls[0], 'https://auth.acme.com/api/v1/.well-known/openid-configuration');
});
