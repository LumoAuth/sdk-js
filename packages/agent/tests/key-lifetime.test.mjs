// The lifetime of an issuer's signing keys, the size of a key, a binding that
// cannot be checked, and credentials that cannot be used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { inspect } from 'node:util';

import {
    AAuthError, AccessTokenError, DpopProofSigner, JwksCache, LumoAgent, LumoAuthConfigError, LumoAuthValidationError,
    verifyAccessToken, verifyAuthToken, verifyDpopProof, verifySignatureBase,
} from '../dist/index.mjs';

const ISSUER = 'https://app.lumoauth.dev/orgs/acme-corp/api/v1';
const RESOURCE = 'https://mcp.example.com/mcp';
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function key(kid, bits = 2048) {
    const pair = generateKeyPairSync('rsa', { modulusLength: bits });
    return { kid, privateKey: pair.privateKey, jwk: { ...pair.publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } };
}
function sign(header, claims, privateKey) {
    const input = `${b64(header)}.${b64(claims)}`;
    return `${input}.${cryptoSign('sha256', Buffer.from(input), privateKey).toString('base64url')}`;
}
const accessToken = (k, claims = {}) =>
    sign({ typ: 'at+jwt', alg: 'RS256', kid: k.kid }, { iss: ISSUER, sub: 'u', aud: RESOURCE, iat: now(), exp: now() + 7200, jti: 'j', ...claims }, k.privateKey);

function issuer(keys) {
    const state = { keys: keys.map((k) => k.jwk), down: false, reads: 0 };
    state.fetch = async (url) => {
        if (String(url).endsWith('/openid-configuration')) return json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
        state.reads++;
        await new Promise((resolve) => setImmediate(resolve));
        if (state.down) throw new TypeError('fetch failed');
        return json({ keys: state.keys });
    };
    return state;
}

test('verifyAccessToken(): a removed key stops working after 10 minutes', async (t) => {
    const old = key('old');
    const server = issuer([old]);
    const options = { issuer: ISSUER, resource: RESOURCE, jwksCache: new JwksCache(server.fetch), fetch: server.fetch };
    const token = accessToken(old);
    await verifyAccessToken(token, options);
    server.keys = [key('next').jwk];
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
    await assert.rejects(verifyAccessToken(token, options), AccessTokenError);
});

test('verifyAccessToken(): after one hour without new keys nothing is verified with the old ones', async (t) => {
    const k = key('k1');
    const server = issuer([k]);
    const options = { issuer: ISSUER, resource: RESOURCE, jwksCache: new JwksCache(server.fetch), fetch: server.fetch };
    const token = accessToken(k);
    await verifyAccessToken(token, options);
    server.down = true;
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start + 55 * 60_000 });
    await verifyAccessToken(token, options);
    t.mock.timers.setTime(start + 61 * 60_000);
    await assert.rejects(verifyAccessToken(token, options), (error) => error.code === 'jwks_fetch_failed');
});

test('verifyAuthToken() keeps the keys of the issuer: a stream of tokens causes one request', async (t) => {
    const url = 'https://aauth-cache.lumoauth.dev/orgs/acme/api/v1';
    const k = key('a1');
    const server = issuer([k]);
    const claims = { iss: url, aud: RESOURCE, iat: now(), exp: now() + 7200, jti: 'j', cnf: { jwk: {} }, agent: 'https://a.example' };
    const token = sign({ typ: 'auth+jwt', alg: 'RS256', kid: 'a1' }, claims, k.privateKey);
    const verify = (value) => verifyAuthToken(value, { issuer: url, resource: RESOURCE, fetch: server.fetch });
    await Promise.all([verify(token), verify(token)]);
    await verify(token);
    assert.equal(server.reads, 1);
    const unknown = (kid) => verify(sign({ typ: 'auth+jwt', alg: 'RS256', kid }, claims, k.privateKey));
    for (const kid of ['x1', 'x2', 'x3']) await assert.rejects(unknown(kid), AAuthError);
    assert.equal(server.reads, 2, 'one request for unknown keys in 30 seconds');
    server.down = true;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 60_000 });
    await assert.rejects(verify(token), (error) => error instanceof AAuthError && error.code === 'jwks_fetch_failed');
});

test('verifyAuthToken(): a failed read of the issuer document is not repeated at once', async () => {
    let calls = 0;
    const fetch = async () => { calls++; throw new TypeError('fetch failed'); };
    const k = key('a1');
    const token = sign({ typ: 'auth+jwt', alg: 'RS256', kid: 'a1' }, { iss: 'x', aud: RESOURCE, exp: now() + 60 }, k.privateKey);
    for (let i = 0; i < 3; i++) await assert.rejects(verifyAuthToken(token, { customDomain: 'down.example.com', resource: RESOURCE, fetch }));
    assert.equal(calls, 1);
});

test('a token that is bound to something other than a DPoP key is refused', async () => {
    const k = key('k1');
    const options = { issuer: ISSUER, resource: RESOURCE, jwks: { keys: [k.jwk] } };
    for (const cnf of [{ 'x5t#S256': 'abc' }, {}, { jkt: '' }, { jkt: 7 }, { kid: 'x' }, null, 'x']) {
        await assert.rejects(verifyAccessToken(accessToken(k, { cnf }), options), AccessTokenError, JSON.stringify(cnf));
    }
    await verifyAccessToken(accessToken(k), options);
});

test('an RSA key outside 2048 to 8192 bits is refused, for a token, a proof and a signature', async () => {
    const small = key('small', 1024);
    await assert.rejects(
        verifyAccessToken(accessToken(small), { issuer: ISSUER, resource: RESOURCE, jwks: { keys: [small.jwk] } }),
        (error) => error instanceof AccessTokenError && /2048 to 8192/.test(error.message),
    );
    const { kty, n, e } = small.jwk;
    const ath = createHash('sha256').update('at').digest('base64url');
    const proof = sign({ typ: 'dpop+jwt', alg: 'RS256', jwk: { kty, n, e } }, { htm: 'GET', htu: RESOURCE, iat: now(), jti: 'p1', ath }, small.privateKey);
    await assert.rejects(async () => verifyDpopProof(proof, { method: 'GET', url: RESOURCE, accessToken: 'at' }), /2048 to 8192/);

    const base = '"@method": GET';
    const { constants } = await import('node:crypto');
    const signature = cryptoSign('sha512', Buffer.from(base), { key: small.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 20 });
    assert.equal(verifySignatureBase(base, signature.toString('base64url'), createPublicKey(small.privateKey)), false);
});

test('a proof of another key is refused before its signature is checked', async () => {
    const k = key('k1');
    const [mine, other] = [DpopProofSigner.generate(), DpopProofSigner.generate()];
    const token = accessToken(k, { cnf: { jkt: mine.thumbprint } });
    const proof = other.createProof({ method: 'GET', url: RESOURCE, accessToken: token }).split('.');
    proof[2] = Buffer.alloc(64, 1).toString('base64url');
    await assert.rejects(
        verifyAccessToken(token, { issuer: ISSUER, resource: RESOURCE, jwks: { keys: [k.jwk] }, dpop: { proof: proof.join('.'), method: 'GET', url: RESOURCE, authorizationScheme: 'DPoP' } }),
        /does not match token binding/,
    );
});

test('an empty or unusable credential of the agent is refused, and its value is in no message', async () => {
    const saved = process.env.LUMOAUTH_API_KEY;
    process.env.LUMOAUTH_API_KEY = 'lmk_environment';
    try {
        const base = { baseUrl: 'https://auth.example.com', orgId: 'acme' };
        assert.throws(() => new LumoAgent({ ...base, apiKey: '' }), LumoAuthConfigError);
        assert.throws(() => new LumoAgent({ ...base, clientId: 'agt_1', clientSecret: ' ' }), LumoAuthConfigError);
        assert.throws(
            () => new LumoAgent({ ...base, clientId: 'agt_1', clientSecret: 'cs_hidden\n' }),
            (error) => error instanceof LumoAuthConfigError && !/cs_hidden/.test(inspect(error, { depth: 9 })),
        );
    } finally {
        if (saved === undefined) delete process.env.LUMOAUTH_API_KEY;
        else process.env.LUMOAUTH_API_KEY = saved;
    }
});

test('getConnectionToken() with an empty user does not use the grant of the agent itself', async () => {
    let calls = 0;
    const agent = new LumoAgent({
        baseUrl: 'https://auth.example.com', orgId: 'acme', clientId: 'agt_1', clientSecret: 's',
        fetch: async () => { calls++; return json({ access_token: 'x', token_type: 'Bearer', expires_in: 60 }); },
    });
    for (const userId of ['', ' ']) await assert.rejects(agent.getConnectionToken('conn_1', { userId }), LumoAuthValidationError);
    assert.equal(calls, 0);
});
