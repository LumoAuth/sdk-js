// A FAPI 2 sign-in through lumoAuthMiddleware: private_key_jwt with the
// application's key (a new assertion for every request), each sign-in a
// signed request object pushed with PAR, the signed response (JARM), and DPoP
// on PAR, the code exchange, UserInfo, the refresh and the session's
// resource calls (req.lumoAuth.fetch), with a use_dpop_nonce retry that signs
// a new assertion. Unsafe combinations are refused when the middleware is
// created.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash } from 'node:crypto';
import express from 'express';
import session from 'express-session';
import { lumoAuthMiddleware, LumoAuthConfigError } from '../dist/index.mjs';
import { signJws, decodeJws, verifyJwsSignature, WebCryptoDpopSigner } from '@lumoauth/shared';

const BASE = 'https://auth.example.com';
const ISSUER = `${BASE}/orgs/acme/api/v1`;
const orgKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ORG_PUBLIC = { ...orgKey.publicKey.export({ format: 'jwk' }), kid: 'org-key', alg: 'RS256', use: 'sig' };
const clientKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const CLIENT_PEM = clientKey.privateKey.export({ type: 'pkcs8', format: 'pem' });
const CLIENT_PUBLIC = clientKey.publicKey.export({ format: 'jwk' });
const DPOP_PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const now = () => Math.floor(Date.now() / 1000);
const ath = (token) => createHash('sha256').update(token).digest('base64url');
const FAPI = { method: 'private_key_jwt', privateKey: CLIENT_PEM, kid: 'treasury-1' };

async function startApp(options = {}) {
    const calls = [];
    let parTries = 0;
    let tokenCount = 0;
    const dpop = await WebCryptoDpopSigner.create(DPOP_PEM);
    const app = express();
    app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false, name: 'sid' }));
    app.use(lumoAuthMiddleware({
        baseUrl: BASE,
        organization: 'acme',
        clientId: 'treasury',
        clientAuth: FAPI,
        requestObject: true,
        usePar: true,
        responseMode: 'jwt',
        dpop,
        postLogoutRedirect: 'http://localhost/bye',
        fetch: async (url, init) => {
            const u = String(url);
            calls.push({ url: u, init: init ?? {}, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body ? new URLSearchParams(String(init.body)) : undefined });
            if (u.endsWith('/.well-known/openid-configuration')) return json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
            if (u.endsWith('/.well-known/jwks.json')) return json({ keys: [ORG_PUBLIC] });
            if (u.endsWith('/oauth/par')) {
                // The first push asks for a DPoP nonce.
                return ++parTries === 1
                    ? json({ error: 'use_dpop_nonce' }, 400, { 'DPoP-Nonce': 'par-nonce' })
                    : json({ request_uri: 'urn:ietf:params:oauth:request_uri:fapi-1', expires_in: 60 }, 201);
            }
            if (u.endsWith('/oauth/token')) {
                tokenCount++;
                // expires_in 30 s: the next request refreshes (60 s leeway).
                const bound = Boolean(init?.headers?.DPoP);
                return json({ access_token: `at-${tokenCount}`, token_type: bound ? 'DPoP' : 'Bearer', expires_in: 30, refresh_token: `rt-${tokenCount}`, ...(tokenCount === 1 ? { id_token: 'idt-1' } : {}) });
            }
            if (u.endsWith('/oauth/userinfo')) return json({ sub: 'u-1', email: 'ada@example.com' });
            if (u.endsWith('/oauth/revoke')) return new Response('', { status: 200 });
            if (u.startsWith('https://api.example.com/')) return json({ reports: 3 });
            return json({}, 404);
        },
        ...options,
    }));
    app.get('/api/reports', async (req, res) => {
        const answer = await req.lumoAuth.fetch('https://api.example.com/reports?month=11', { allowedOrigins: ['https://api.example.com'] });
        res.json({ status: answer.status, tokenType: req.lumoAuth.tokenType, body: await answer.json() });
    });
    app.get('/api/unlisted', async (req, res) => {
        await req.lumoAuth.fetch('https://api.example.com/reports', { allowedOrigins: ['https://other.example'] });
        res.json({});
    });
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => res.status(500).json({ error: err.name, message: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    return { origin, calls, dpop, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

const of = (calls, path) => calls.filter((c) => c.url.endsWith(path));
const cookieOf = (res) => res.headers.get('set-cookie')?.split(';')[0];

test('the whole FAPI 2 sign-in, a refresh, a resource call and sign-out', async () => {
    const app = await startApp();
    try {
        // Login: the request object is pushed with an assertion and a DPoP proof.
        const login = await fetch(`${app.origin}/auth/login`, { redirect: 'manual' });
        const location = new URL(login.headers.get('location'));
        assert.deepEqual(Object.fromEntries(location.searchParams), { client_id: 'treasury', request_uri: 'urn:ietf:params:oauth:request_uri:fapi-1' });
        const [first, retry] = of(app.calls, '/oauth/par');
        assert.ok(first && retry, 'pushed twice: the nonce retry');
        assert.deepEqual([...retry.body.keys()].sort(), ['client_assertion', 'client_assertion_type', 'client_id', 'request']);
        assert.notEqual(decodeJws(first.body.get('client_assertion')).payload.jti, decodeJws(retry.body.get('client_assertion')).payload.jti, 'a new assertion for the retry');
        assert.equal(decodeJws(retry.headers.DPoP).payload.nonce, 'par-nonce');
        const assertion = decodeJws(retry.body.get('client_assertion'));
        assert.equal(assertion.header.typ, 'client-authentication+jwt');
        assert.equal(assertion.payload.aud, ISSUER);
        assert.equal(await verifyJwsSignature(assertion, CLIENT_PUBLIC, 'ES256'), true);
        const ro = decodeJws(retry.body.get('request'));
        assert.deepEqual(ro.header, { typ: 'oauth-authz-req+jwt', kid: 'treasury-1', alg: 'ES256' });
        assert.equal(await verifyJwsSignature(ro, CLIENT_PUBLIC, 'ES256'), true);
        assert.equal(ro.payload.response_mode, 'jwt');
        assert.equal(ro.payload.code_challenge_method, 'S256');
        const state = ro.payload.state;

        // Callback: JARM, then the code exchange with a new assertion and a proof.
        const jarm = await signJws({ kid: 'org-key' }, { iss: ISSUER, aud: 'treasury', exp: now() + 300, code: 'code-1', state }, orgKey.privateKey.export({ format: 'jwk' }), 'RS256');
        const cb = await fetch(`${app.origin}/auth/callback?response=${jarm}`, { redirect: 'manual', headers: { cookie: cookieOf(login) } });
        assert.equal(cb.status, 302);
        const exchange = of(app.calls, '/oauth/token')[0];
        assert.equal(exchange.body.get('grant_type'), 'authorization_code');
        assert.equal(exchange.body.get('code'), 'code-1');
        assert.ok(exchange.body.get('client_assertion'));
        assert.equal(exchange.body.has('client_secret'), false);
        assert.equal(decodeJws(exchange.headers.DPoP).payload.htu, `${ISSUER}/oauth/token`);
        const userinfo = of(app.calls, '/oauth/userinfo')[0];
        assert.equal(userinfo.headers.Authorization, 'DPoP at-1');
        assert.equal(decodeJws(userinfo.headers.DPoP).payload.ath, ath('at-1'));

        // A resource call: the session's token is expiring, so it is refreshed first.
        const cookie = cookieOf(cb);
        const reports = await (await fetch(`${app.origin}/api/reports`, { headers: { cookie } })).json();
        assert.deepEqual(reports, { status: 200, tokenType: 'DPoP', body: { reports: 3 } });
        const refresh = of(app.calls, '/oauth/token')[1];
        assert.equal(refresh.body.get('grant_type'), 'refresh_token');
        assert.equal(refresh.body.get('refresh_token'), 'rt-1');
        assert.ok(refresh.body.get('client_assertion'), 'the refresh authenticates with a new assertion');
        assert.ok(refresh.headers.DPoP, 'and carries a proof');
        const resource = app.calls.find((c) => c.url.startsWith('https://api.example.com/'));
        assert.equal(resource.headers.Authorization, 'DPoP at-2');
        assert.equal(decodeJws(resource.headers.DPoP).payload.ath, ath('at-2'));
        assert.equal(decodeJws(resource.headers.DPoP).payload.htu, 'https://api.example.com/reports');

        // Sign-out: revocation with an assertion, end session with the first ID token.
        const out = await fetch(`${app.origin}/auth/logout`, { redirect: 'manual', headers: { cookie, 'sec-fetch-site': 'same-origin' } });
        const revoke = of(app.calls, '/oauth/revoke')[0];
        assert.equal(revoke.body.get('token'), 'rt-2');
        assert.ok(revoke.body.get('client_assertion'));
        assert.equal(revoke.headers.Authorization, undefined);
        const end = new URL(out.headers.get('location'));
        assert.equal(end.searchParams.get('id_token_hint'), 'idt-1', 'the refresh kept the ID token');
        const assertions = app.calls.filter((c) => c.body?.get('client_assertion')).map((c) => decodeJws(c.body.get('client_assertion')).payload.jti);
        assert.equal(new Set(assertions).size, assertions.length, 'every request had its own assertion');
    } finally {
        await app.close();
    }
});

test('unsafe or incomplete combinations are refused when the middleware is created', async () => {
    const base = { baseUrl: BASE, organization: 'acme', clientId: 'treasury' };
    const refused = (what, options) => assert.throws(() => lumoAuthMiddleware({ ...base, ...options }), LumoAuthConfigError, what);
    refused('a secret next to a key', { clientSecret: 's', clientAuth: FAPI });
    refused('one hand-signed assertion', { clientAuth: { method: 'private_key_jwt', clientAssertion: 'eyJhbGciOi.J9.x' } });
    refused('one attestation proof', { clientAuth: { method: 'attest_jwt_client_auth', attestationHeaders: { 'OAuth-Client-Attestation': 'a', 'OAuth-Client-Attestation-PoP': 'p' } } });
    refused('requestObject: true without a private key', { clientSecret: 's', requestObject: true });
    refused('a request object without a key', { clientAuth: FAPI, requestObject: { kid: 'x' } });
    refused('not a DPoP signer', { clientAuth: FAPI, dpop: { sign: () => 'x' } });
    refused('a private_key_jwt without a key', { clientAuth: { method: 'private_key_jwt' } });
    // Accepted: an assertion function, and an explicit request-object key.
    lumoAuthMiddleware({ ...base, clientAuth: { method: 'private_key_jwt', clientAssertion: () => 'fresh' }, requestObject: { key: CLIENT_PEM, kid: 'k' } });
});

test('without dpop and clientAuth, nothing changes: a Bearer session and req.lumoAuth.fetch with Bearer', async () => {
    const app = await startApp({ clientAuth: undefined, requestObject: undefined, usePar: undefined, responseMode: undefined, dpop: undefined, clientSecret: 'app-secret' });
    try {
        const login = await fetch(`${app.origin}/auth/login`, { redirect: 'manual' });
        const location = new URL(login.headers.get('location'));
        assert.equal(location.searchParams.get('response_type'), 'code');
        const cb = await fetch(`${app.origin}/auth/callback?code=c&state=${location.searchParams.get('state')}`, { redirect: 'manual', headers: { cookie: cookieOf(login) } });
        const exchange = of(app.calls, '/oauth/token')[0];
        assert.equal(exchange.body.get('client_secret'), 'app-secret');
        assert.equal(exchange.headers.DPoP, undefined);
        assert.equal(cb.status, 302);
        const reports = await (await fetch(`${app.origin}/api/reports`, { headers: { cookie: cookieOf(cb) } })).json();
        assert.equal(reports.tokenType, 'Bearer');
        const resource = app.calls.find((c) => c.url.startsWith('https://api.example.com/'));
        assert.match(resource.headers.Authorization, /^Bearer at-/);
        assert.equal(resource.headers.DPoP, undefined);
        assert.equal('allowedOrigins' in resource.init, false);

        // An origin that the call does not list gets no request.
        const before = app.calls.length;
        const refused = await (await fetch(`${app.origin}/api/unlisted`, { headers: { cookie: cookieOf(cb) } })).json();
        assert.equal(refused.error, 'LumoAuthValidationError');
        assert.ok(!app.calls.slice(before).some((c) => c.url.startsWith('https://api.example.com/')));
    } finally {
        await app.close();
    }
});
