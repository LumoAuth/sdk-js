// lumo.auth.verifyIdToken(): who signed in, from a verified ID token. The
// refusal codes are those of verify_id_token() in the Python SDK.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { IdTokenError, LumoAuthBackend, LumoAuthConfigError, signJws } from '../dist/index.mjs';

const BASE = 'https://lumoauth.test';
const ISSUER = `${BASE}/orgs/acme/api/v1`;
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = (key) => key.export({ format: 'jwk' });
const KEYS = [{ ...jwk(ec.publicKey), kid: 'ec', alg: 'ES256' }, { ...jwk(rsa.publicKey), kid: 'rsa', alg: 'RS256', use: 'sig' }];
const now = () => Math.floor(Date.now() / 1000);

function backend({ keys = () => KEYS, up = true, ...config } = {}) {
    const calls = [];
    const lumo = new LumoAuthBackend({
        baseUrl: BASE,
        orgId: 'acme',
        secretKey: 'lmk_test',
        clientId: 'client_app',
        fetch: async (url) => {
            calls.push(String(url));
            if (!up) throw new TypeError('connect ECONNREFUSED');
            return String(url).includes('openid-configuration')
                ? Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` })
                : Response.json({ keys: keys() });
        },
        ...config,
    });
    return { lumo, calls };
}

const claims = (over = {}) => ({ iss: ISSUER, sub: 'u-1', aud: 'client_app', iat: now(), exp: now() + 600, nonce: 'n-1', email: 'ada@example.com', ...over });
const token = (over, { header = {}, key = ec.privateKey, alg = 'ES256', kid = 'ec' } = {}) =>
    signJws({ kid, typ: 'JWT', ...header }, claims(over), jwk(key), alg);
const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

const refused = (code) => (err) => {
    assert.ok(err instanceof IdTokenError, String(err));
    assert.equal(err.code, code);
    return true;
};

test('a valid token gives the claims; the keys are read once', async () => {
    const { lumo, calls } = backend();
    const who = await lumo.auth.verifyIdToken(await token(), { nonce: 'n-1' });
    assert.equal(who.sub, 'u-1');
    assert.equal(who.email, 'ada@example.com');
    await lumo.auth.verifyIdToken(await token({}, { key: rsa.privateKey, alg: 'RS256', kid: 'rsa' }), { clientId: 'client_app', nonce: 'n-1' });
    await lumo.auth.verifyIdToken(await token());
    assert.equal(calls.length, 2, 'discovery and the key set');
});

test('the issuer of a custom domain is the domain', async () => {
    const { lumo } = backend({ baseUrl: undefined, orgId: undefined, customDomain: 'auth.acme.test' });
    const who = await lumo.auth.verifyIdToken(await token({ iss: 'https://auth.acme.test' }));
    assert.equal(who.iss, 'https://auth.acme.test');
    await assert.rejects(lumo.auth.verifyIdToken(await token()), refused('ID_TOKEN_WRONG_ISSUER'));
});

test('every refusal has its code', async () => {
    const { lumo } = backend();
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    const cases = [
        [await token({ iss: `${BASE}/orgs/other/api/v1` }), 'ID_TOKEN_WRONG_ISSUER'],
        [await token({ aud: 'client_other' }), 'ID_TOKEN_WRONG_AUDIENCE'],
        [await token({ aud: undefined }), 'ID_TOKEN_WRONG_AUDIENCE'],
        [await token({ aud: ['client_app', 'client_other'] }), 'ID_TOKEN_WRONG_AZP'],
        [await token({ azp: 'client_other' }), 'ID_TOKEN_WRONG_AZP'],
        [await token({ sub: undefined }), 'ID_TOKEN_MISSING_CLAIM'],
        [await token({ exp: undefined }), 'ID_TOKEN_MISSING_CLAIM'],
        [await token({ exp: String(now() + 600) }), 'ID_TOKEN_MISSING_CLAIM'],
        [await token({ iat: undefined }), 'ID_TOKEN_MISSING_CLAIM'],
        [await token({ exp: now() - 120 }), 'ID_TOKEN_EXPIRED'],
        [await token({ iat: now() + 300 }), 'ID_TOKEN_NOT_YET_VALID'],
        [await token({ nbf: now() + 300 }), 'ID_TOKEN_NOT_YET_VALID'],
        [await token({ nonce: 'n-2' }), 'ID_TOKEN_NONCE_MISMATCH'],
        [await token({ nonce: undefined }), 'ID_TOKEN_NONCE_MISMATCH'],
        [await token({}, { header: { typ: 'at+jwt' } }), 'ID_TOKEN_WRONG_TYPE'],
        [await token({}, { header: { typ: 'logout+jwt' } }), 'ID_TOKEN_WRONG_TYPE'],
        [await token({}, { header: { crit: ['x'], x: 1 } }), 'ID_TOKEN_MALFORMED'],
        [await token({}, { key: other }), 'ID_TOKEN_BAD_SIGNATURE'],
        [await token({}, { kid: 'gone' }), 'TOKEN_UNKNOWN_KEY'],
        [await token({}, { kid: 'rsa' }), 'ID_TOKEN_BAD_ALG'], // an ES256 token that names the RSA key
        ['not a token', 'ID_TOKEN_MALFORMED'],
        [undefined, 'ID_TOKEN_MALFORMED'],
    ];
    for (const [jwt, code] of cases) await assert.rejects(lumo.auth.verifyIdToken(jwt, { nonce: 'n-1' }), refused(code), code);
});

test('none and HMAC are refused, also an HMAC with the public key as its secret', async () => {
    const { lumo } = backend();
    const pem = rsa.publicKey.export({ type: 'spki', format: 'pem' });
    for (const alg of ['none', 'HS256']) {
        const input = `${b64({ alg, kid: 'rsa', typ: 'JWT' })}.${b64(claims())}`;
        const signature = createHmac('sha256', pem).update(input).digest('base64url');
        await assert.rejects(lumo.auth.verifyIdToken(`${input}.${signature}`), refused('ID_TOKEN_BAD_ALG'));
    }
});

test('changed claims do not verify', async () => {
    const { lumo } = backend();
    const [header, , signature] = (await token()).split('.');
    await assert.rejects(lumo.auth.verifyIdToken(`${header}.${b64(claims({ sub: 'u-2' }))}.${signature}`), refused('ID_TOKEN_BAD_SIGNATURE'));
});

test('clock skew: 60 seconds unless set', async () => {
    const { lumo } = backend();
    const late = await token({ exp: now() - 30 });
    assert.equal((await lumo.auth.verifyIdToken(late)).sub, 'u-1');
    await assert.rejects(lumo.auth.verifyIdToken(late, { clockSkew: 0 }), refused('ID_TOKEN_EXPIRED'));
});

test('a lost nonce and a missing client ID are mistakes of the caller, not "do not check"', async () => {
    const { lumo } = backend();
    const jwt = await token();
    for (const nonce of ['', undefined, null]) await assert.rejects(lumo.auth.verifyIdToken(jwt, { nonce }), LumoAuthConfigError);
    await assert.rejects(backend({ clientId: undefined }).lumo.auth.verifyIdToken(jwt), LumoAuthConfigError);
});

test('unreadable keys have their own code, and the cause', async () => {
    const { lumo } = backend({ up: false });
    await assert.rejects(lumo.auth.verifyIdToken(await token()), (err) => refused('TOKEN_KEYS_UNAVAILABLE')(err) && err.cause instanceof Error);
});

test('a key that the organization added later is found', async () => {
    let keys = [KEYS[1]];
    const { lumo } = backend({ keys: () => keys });
    await lumo.auth.verifyIdToken(await token({}, { key: rsa.privateKey, alg: 'RS256', kid: 'rsa' }));
    keys = KEYS;
    assert.equal((await lumo.auth.verifyIdToken(await token())).sub, 'u-1');
});
