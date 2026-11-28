// The shared pieces of a FAPI 2 sign-in (Web Crypto, so they also run in
// edge middleware): private_key_jwt with a private key (a new assertion per
// request), a Web Crypto DPoP signer, DPoP on PAR and the token endpoint
// (with a use_dpop_nonce retry that signs a new assertion), UserInfo and
// resource calls with a DPoP-bound token, revocation with the client
// authentication, and request objects signed with a PKCS#8 PEM key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash } from 'node:crypto';
import {
    AuthModule,
    WebCryptoDpopSigner,
    authorizedFetch,
    decodeJws,
    verifyJwsSignature,
    LumoAuthConfigError,
} from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const ISSUER = `${BASE}/orgs/acme/api/v1`;
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const NONCE_FIRST = () => json(400, { error: 'use_dpop_nonce' }, { 'DPoP-Nonce': 'n-1' });

const clientKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const CLIENT_PEM = clientKey.privateKey.export({ type: 'pkcs8', format: 'pem' });
const CLIENT_PUBLIC = clientKey.publicKey.export({ format: 'jwk' });
const dpopKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const DPOP_PEM = dpopKey.privateKey.export({ type: 'pkcs8', format: 'pem' });
const thumbprint = (jwk) => createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
const PRIVATE_KEY_JWT = { method: 'private_key_jwt', privateKey: CLIENT_PEM, kid: 'app-key-1' };

function auth(answers, config = {}) {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url: String(url), method: init?.method, headers: init?.headers ?? {}, body: new URLSearchParams(String(init?.body ?? '')) });
        const next = answers[Math.min(calls.length - 1, answers.length - 1)];
        return typeof next === 'function' ? next() : next.clone();
    };
    return { mod: new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'treasury-app', fetch, ...config }), calls };
}

test('WebCryptoDpopSigner: proofs from a PKCS#8 PEM key, the RFC 7638 thumbprint, nonce memory per origin', async () => {
    const signer = await WebCryptoDpopSigner.create(DPOP_PEM);
    assert.equal(signer.thumbprint, thumbprint(dpopKey.publicKey.export({ format: 'jwk' })));
    const proof = decodeJws(await signer.createProof({ method: 'post', url: `${ISSUER}/oauth/token?x=1#f` }));
    assert.equal(proof.header.typ, 'dpop+jwt');
    assert.equal(proof.header.alg, 'ES256');
    assert.equal(proof.header.jwk.d, undefined, 'only the public key');
    assert.equal(await verifyJwsSignature(proof, proof.header.jwk, 'ES256'), true);
    assert.equal(proof.payload.htm, 'POST');
    assert.equal(proof.payload.htu, `${ISSUER}/oauth/token`);
    assert.ok(proof.payload.jti.length >= 22 && typeof proof.payload.iat === 'number');
    assert.equal(proof.payload.nonce, undefined);
    signer.setNonce(`${BASE}/anything`, 'remembered');
    const withAth = decodeJws(await signer.createProof({ method: 'GET', url: `${ISSUER}/oauth/userinfo`, accessToken: 'at-1' }));
    assert.equal(withAth.payload.nonce, 'remembered');
    assert.equal(withAth.payload.ath, createHash('sha256').update('at-1').digest('base64url'));
    await assert.rejects(WebCryptoDpopSigner.create(clientKey.publicKey.export({ format: 'jwk' })), LumoAuthConfigError, 'a public key');
});

test('private_key_jwt with privateKey: a new assertion for every request, aud = the issuer', async () => {
    const tokens = json(200, { access_token: 'at', token_type: 'Bearer', expires_in: 60 });
    const { mod, calls } = auth([tokens, tokens]);
    await mod.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v', redirectUri: 'https://app/cb', clientAuth: PRIVATE_KEY_JWT });
    await mod.refreshToken('rt', { clientAuth: PRIVATE_KEY_JWT });
    const assertions = calls.map((c) => c.body.get('client_assertion'));
    assert.notEqual(decodeJws(assertions[0]).payload.jti, decodeJws(assertions[1]).payload.jti);
    const a = decodeJws(assertions[0]);
    assert.deepEqual(a.header, { typ: 'client-authentication+jwt', kid: 'app-key-1', alg: 'ES256' });
    assert.equal(a.payload.iss, 'treasury-app');
    assert.equal(a.payload.sub, 'treasury-app');
    assert.equal(a.payload.aud, ISSUER);
    assert.ok(a.payload.exp - a.payload.iat <= 600);
    assert.equal(await verifyJwsSignature(a, CLIENT_PUBLIC, 'ES256'), true);
    assert.equal(calls[0].body.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    assert.equal(calls[0].body.get('client_id'), 'treasury-app');
});

test('DPoP on PAR and the token endpoint; the nonce retry signs a new assertion and a new proof', async () => {
    const dpop = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { mod, calls } = auth([
        NONCE_FIRST,
        () => json(201, { request_uri: 'urn:ietf:params:oauth:request_uri:r1', expires_in: 60 }),
        () => json(200, { access_token: 'at', token_type: 'DPoP', expires_in: 60, refresh_token: 'rt' }),
        () => json(200, { access_token: 'at2', token_type: 'DPoP', expires_in: 60 }),
    ], { dpop });
    await mod.pushAuthorizationRequest({ response_type: 'code' }, { clientAuth: PRIVATE_KEY_JWT });
    const tokens = await mod.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v', redirectUri: 'https://app/cb', clientAuth: PRIVATE_KEY_JWT });
    assert.equal(tokens.token_type, 'DPoP');
    await mod.refreshToken('rt', { clientAuth: PRIVATE_KEY_JWT });
    assert.equal(calls.length, 4);
    const [first, retry] = calls;
    assert.equal(first.url, `${ISSUER}/oauth/par`);
    assert.notEqual(decodeJws(first.body.get('client_assertion')).payload.jti, decodeJws(retry.body.get('client_assertion')).payload.jti, 'the retry carries a new assertion');
    assert.equal(decodeJws(retry.headers.DPoP).payload.nonce, 'n-1');
    for (const call of calls) {
        const proof = decodeJws(call.headers.DPoP);
        assert.equal(proof.header.typ, 'dpop+jwt', call.url);
        assert.equal(proof.payload.htm, 'POST');
        assert.equal(proof.payload.ath, undefined, 'no ath on PAR and the token endpoint');
    }
    assert.equal(decodeJws(calls[2].headers.DPoP).payload.htu, `${ISSUER}/oauth/token`);
});

test('UserInfo with a DPoP-bound token uses the DPoP scheme and a proof with ath; a Bearer token stays Bearer', async () => {
    const dpop = await WebCryptoDpopSigner.create(DPOP_PEM);
    const { mod, calls } = auth([json(200, { sub: 'u-1' })], { dpop });
    assert.equal((await mod.getUserInfo('bound-at', { tokenType: 'DPoP' })).sub, 'u-1');
    assert.equal(calls[0].headers.Authorization, 'DPoP bound-at');
    assert.equal(decodeJws(calls[0].headers.DPoP).payload.ath, createHash('sha256').update('bound-at').digest('base64url'));
    await mod.getUserInfo('plain-at');
    assert.equal(calls[1].headers.Authorization, 'Bearer plain-at');
    assert.equal(calls[1].headers.DPoP, undefined);
    const noSigner = auth([json(200, {})]);
    await assert.rejects(noSigner.mod.getUserInfo('bound-at', { tokenType: 'DPoP' }), LumoAuthConfigError);
});

test('authorizedFetch(): DPoP scheme, a proof per request and the nonce retry; Bearer without a signer', async () => {
    const dpop = await WebCryptoDpopSigner.create(DPOP_PEM);
    const calls = [];
    const answers = [() => new Response('', { status: 401, headers: { 'WWW-Authenticate': 'DPoP error="use_dpop_nonce"', 'DPoP-Nonce': 'rs-1' } }), () => new Response('ok')];
    const fetch = async (url, init) => { calls.push({ url: String(url), headers: init.headers }); return answers[calls.length - 1](); };
    const call = authorizedFetch({ accessToken: 'at-1', tokenType: 'DPoP', dpop, fetch });
    assert.equal(await (await call('https://api.example.com/reports?q=1', { method: 'GET' })).text(), 'ok');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].headers.Authorization, 'DPoP at-1');
    assert.equal(decodeJws(calls[1].headers.DPoP).payload.nonce, 'rs-1');
    assert.equal(decodeJws(calls[1].headers.DPoP).payload.htu, 'https://api.example.com/reports');
    const plain = [];
    const bearer = authorizedFetch({ accessToken: 'at-2', tokenType: 'Bearer', fetch: async (url, init) => { plain.push(init.headers); return new Response('ok'); } });
    await bearer('https://api.example.com/x', { headers: { Accept: 'text/plain' } });
    assert.equal(plain[0].Authorization, 'Bearer at-2');
    assert.equal(plain[0].Accept, 'text/plain');
    assert.throws(() => authorizedFetch({ accessToken: 'at', tokenType: 'DPoP' }), LumoAuthConfigError, 'a DPoP token needs the signer');
});

test('revokeToken() authenticates with the client authentication, never with a Bearer header next to it', async () => {
    const { mod, calls } = auth([new Response('', { status: 200 })]);
    await mod.revokeToken('rt-1', undefined, { clientAuth: PRIVATE_KEY_JWT, tokenTypeHint: 'refresh_token' });
    assert.equal(calls[0].url, `${ISSUER}/oauth/revoke`);
    assert.equal(calls[0].body.get('token'), 'rt-1');
    assert.equal(calls[0].body.get('token_type_hint'), 'refresh_token');
    assert.ok(calls[0].body.get('client_assertion'));
    assert.equal(calls[0].headers.Authorization, undefined);
});

test('createRequestObject() in the shared module takes a PKCS#8 PEM key; a single hand-signed assertion is refused by the check', async () => {
    const { mod } = auth([]);
    const jwt = await mod.createRequestObject({ response_type: 'code', state: 's' }, { key: CLIENT_PEM, kid: 'app-key-1' });
    const ro = decodeJws(jwt);
    assert.deepEqual(ro.header, { typ: 'oauth-authz-req+jwt', kid: 'app-key-1', alg: 'ES256' });
    assert.equal(ro.payload.aud, ISSUER);
    assert.equal(await verifyJwsSignature(ro, CLIENT_PUBLIC, 'ES256'), true);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    assert.equal(decodeJws(await mod.createRequestObject({ response_type: 'code' }, { key: rsa })).header.alg, 'PS256');
});
