// Signed request objects (JAR, RFC 9101): lumo.auth.createRequestObject()
// signs the authorization parameters with the client's key (header typ
// oauth-authz-req+jwt, alg, kid; claims iss = client_id, aud = the issuer,
// iat, nbf, exp <= 10 minutes, jti), and buildAuthorizationUrl({ requestObject })
// sends it by PAR or as the `request` parameter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify as nodeVerify, constants } from 'node:crypto';
import { LumoAuthBackend, LumoAuthConfigError } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const ISSUER = `${BASE}/orgs/acme/api/v1`;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function backend(config = {}, answer = () => json(201, { request_uri: 'urn:ietf:params:oauth:request_uri:r1', expires_in: 600 })) {
    const calls = [];
    const lumo = new LumoAuthBackend({
        baseUrl: BASE, secretKey: 'lmk_test', orgId: 'acme', clientId: 'client_app', clientSecret: 'app-secret',
        fetch: async (url, init) => { calls.push({ url: String(url), headers: init.headers, body: new URLSearchParams(String(init.body)) }); return answer(); },
        ...config,
    });
    return { lumo, calls };
}

const decode = (jwt) => jwt.split('.').slice(0, 2).map((p) => JSON.parse(Buffer.from(p, 'base64url').toString('utf8')));
function verifies(jwt, publicKey, alg) {
    const [h, p, s] = jwt.split('.');
    const data = Buffer.from(`${h}.${p}`);
    const sig = Buffer.from(s, 'base64url');
    const hash = `sha${alg.slice(2)}`;
    if (alg.startsWith('ES')) return nodeVerify(hash, data, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig);
    if (alg.startsWith('PS')) return nodeVerify(hash, data, { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, sig);
    return nodeVerify(hash, data, publicKey, sig);
}

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PARAMS = { response_type: 'code', redirect_uri: 'https://app.example.com/cb', scope: 'openid', state: 's1', code_challenge: 'cc', code_challenge_method: 'S256', nonce: undefined };

test('createRequestObject(): header, claims and an ES256 signature from a PEM key', async () => {
    const { lumo } = backend();
    const before = Math.floor(Date.now() / 1000);
    const jwt = await lumo.auth.createRequestObject(PARAMS, { key: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }), kid: 'app-key-1' });
    const [header, claims] = decode(jwt);
    assert.deepEqual(header, { typ: 'oauth-authz-req+jwt', kid: 'app-key-1', alg: 'ES256' });
    assert.ok(verifies(jwt, ec.publicKey, 'ES256'));
    assert.equal(claims.iss, 'client_app');
    assert.equal(claims.client_id, 'client_app');
    assert.equal(claims.aud, ISSUER);
    assert.equal(claims.response_type, 'code');
    assert.equal(claims.redirect_uri, 'https://app.example.com/cb');
    assert.equal(claims.state, 's1');
    assert.equal('nonce' in claims, false, 'undefined parameters are left out');
    assert.ok(claims.iat >= before && claims.iat <= before + 2);
    assert.equal(claims.nbf, claims.iat);
    assert.equal(claims.exp, claims.iat + 300, 'five minutes by default');
    assert.ok(typeof claims.jti === 'string' && claims.jti.length >= 22);
    const again = decode(await lumo.auth.createRequestObject(PARAMS, { key: ec.privateKey }))[1];
    assert.notEqual(again.jti, claims.jti, 'a new jti every time');
});

test('createRequestObject(): RSA keys default to PS256; RS256, a JWK and a lifetime can be chosen', async () => {
    const { lumo } = backend();
    const ps = await lumo.auth.createRequestObject(PARAMS, { key: rsa.privateKey });
    assert.equal(decode(ps)[0].alg, 'PS256');
    assert.ok(verifies(ps, rsa.publicKey, 'PS256'));
    const rs = await lumo.auth.createRequestObject(PARAMS, { key: rsa.privateKey.export({ format: 'jwk' }), alg: 'RS256', lifetime: 600 });
    const [header, claims] = decode(rs);
    assert.equal(header.alg, 'RS256');
    assert.equal(header.kid, undefined);
    assert.equal(claims.exp - claims.iat, 600);
    assert.ok(verifies(rs, rsa.publicKey, 'RS256'));
});

test('createRequestObject(): another client or audience, and the custom-domain issuer', async () => {
    const { lumo } = backend();
    const [, claims] = decode(await lumo.auth.createRequestObject(PARAMS, { key: ec.privateKey, clientId: 'other', audience: 'https://issuer.example' }));
    assert.equal(claims.iss, 'other');
    assert.equal(claims.client_id, 'other');
    assert.equal(claims.aud, 'https://issuer.example');
    const domain = backend({ baseUrl: undefined, orgId: undefined, customDomain: 'auth.acme.com' });
    assert.equal(decode(await domain.lumo.auth.createRequestObject(PARAMS, { key: ec.privateKey }))[1].aud, 'https://auth.acme.com');
});

test('createRequestObject(): refusals before signing', async () => {
    const { lumo } = backend();
    await assert.rejects(lumo.auth.createRequestObject(PARAMS, {}), LumoAuthConfigError, 'no key');
    await assert.rejects(lumo.auth.createRequestObject(PARAMS, { key: ec.privateKey, lifetime: 601 }), LumoAuthConfigError, 'over 10 minutes');
    await assert.rejects(lumo.auth.createRequestObject(PARAMS, { key: ec.privateKey, lifetime: 0 }), LumoAuthConfigError);
    await assert.rejects(lumo.auth.createRequestObject(PARAMS, { key: ec.privateKey, alg: 'RS256' }), LumoAuthConfigError, 'EC key for RS256');
    await assert.rejects(lumo.auth.createRequestObject(PARAMS, { key: ec.publicKey }), LumoAuthConfigError, 'a public key');
    for (const name of ['iss', 'aud', 'exp', 'nbf', 'iat', 'jti', 'request', 'request_uri']) {
        await assert.rejects(lumo.auth.createRequestObject({ ...PARAMS, [name]: 'x' }, { key: ec.privateKey }), LumoAuthConfigError, name);
    }
    await assert.rejects(lumo.auth.createRequestObject({ ...PARAMS, client_id: 'someone-else' }, { key: ec.privateKey }), LumoAuthConfigError);
    const noClient = backend({ clientId: undefined });
    await assert.rejects(noClient.lumo.auth.createRequestObject(PARAMS, { key: ec.privateKey }), LumoAuthConfigError);
});

test('buildAuthorizationUrl({ usePar, requestObject }) pushes only the request object and the client authentication', async () => {
    const { lumo, calls } = backend();
    const result = await lumo.auth.buildAuthorizationUrl({
        redirectUri: 'https://app.example.com/cb',
        usePar: true,
        extraParams: { response_mode: 'jwt' },
        requestObject: (params) => lumo.auth.createRequestObject(params, { key: ec.privateKey, kid: 'k1' }),
    });
    const pushed = Object.fromEntries(calls[0].body);
    assert.deepEqual(Object.keys(pushed).sort(), ['client_id', 'client_secret', 'request']);
    const [, claims] = decode(pushed.request);
    assert.equal(claims.response_type, 'code');
    assert.equal(claims.response_mode, 'jwt');
    assert.equal(claims.state, result.state);
    assert.equal(claims.code_challenge_method, 'S256');
    assert.deepEqual(Object.fromEntries(new URL(result.url).searchParams), { client_id: 'client_app', request_uri: 'urn:ietf:params:oauth:request_uri:r1' });
});

test('buildAuthorizationUrl({ requestObject }) without PAR sends the request object by value', async () => {
    const { lumo, calls } = backend();
    const result = await lumo.auth.buildAuthorizationUrl({
        redirectUri: 'https://app.example.com/cb',
        requestObject: (params) => lumo.auth.createRequestObject(params, { key: ec.privateKey }),
    });
    const query = Object.fromEntries(new URL(result.url).searchParams);
    assert.deepEqual(Object.keys(query).sort(), ['client_id', 'request']);
    assert.equal(decode(query.request)[1].state, result.state);
    assert.equal(calls.length, 0);
});
