// A FAPI 2 sign-in through createRouteHandler(): private_key_jwt with the
// application's key from LUMOAUTH_CLIENT_PRIVATE_KEY (a new assertion for
// every request), the sign-in as a signed request object pushed with PAR, the
// signed response (JARM), and DPoP (LUMOAUTH_DPOP_PRIVATE_KEY) on PAR, the
// code exchange, the refresh and the session's resource calls
// (sessionFetch, behind auth().fetch). Unsafe combinations are refused by
// resolveConfig().
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { createRouteHandler } from './.build/route-handler.mjs';
import { resolveConfig } from './.build/config.mjs';
import { refreshServerSession } from './.build/refresh.mjs';
import { sessionFetch } from './.build/session-fetch.mjs';
import { unseal, SECURE_SESSION_COOKIE } from './.build/session-cookie.mjs';
import { signJws, decodeJws, verifyJwsSignature } from '@lumoauth/shared';

const ISSUER = 'https://app.lumoauth.dev/orgs/acme-corp/api/v1';
const orgKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ORG_PUBLIC = { ...orgKey.publicKey.export({ format: 'jwk' }), kid: 'org-key', alg: 'ES256' };
const clientKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const CLIENT_PEM = clientKey.privateKey.export({ type: 'pkcs8', format: 'pem' });
const CLIENT_PUBLIC = clientKey.publicKey.export({ format: 'jwk' });
const DPOP_PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const SECRET = 's'.repeat(64);
const ENV_KEYS = ['NEXT_PUBLIC_LUMOAUTH_DOMAIN', 'NEXT_PUBLIC_LUMOAUTH_ORG_ID', 'NEXT_PUBLIC_LUMOAUTH_CLIENT_ID', 'LUMOAUTH_SECRET', 'LUMOAUTH_CLIENT_SECRET', 'NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN', 'LUMOAUTH_CLIENT_PRIVATE_KEY', 'LUMOAUTH_CLIENT_KEY_ID', 'LUMOAUTH_DPOP_PRIVATE_KEY'];
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const ath = (token) => createHash('sha256').update(token).digest('base64url');
const now = () => Math.floor(Date.now() / 1000);
let saved;
let realFetch;
let calls;
let tokenCount;

beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, {
        NEXT_PUBLIC_LUMOAUTH_ORG_ID: 'acme-corp',
        NEXT_PUBLIC_LUMOAUTH_CLIENT_ID: 'treasury',
        LUMOAUTH_SECRET: SECRET,
        LUMOAUTH_CLIENT_PRIVATE_KEY: CLIENT_PEM,
        LUMOAUTH_CLIENT_KEY_ID: 'treasury-rsa-1',
        LUMOAUTH_DPOP_PRIVATE_KEY: DPOP_PEM,
    });
    realFetch = globalThis.fetch;
    calls = [];
    tokenCount = 0;
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        calls.push({ url: u, headers: init?.headers ?? {}, body: init?.body ? new URLSearchParams(String(init.body)) : undefined });
        if (u.endsWith('/.well-known/openid-configuration')) return json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
        if (u.endsWith('/.well-known/jwks.json')) return json({ keys: [ORG_PUBLIC] });
        if (u.endsWith('/oauth/par')) return json({ request_uri: 'urn:ietf:params:oauth:request_uri:n1', expires_in: 60 }, 201);
        if (u.endsWith('/oauth/token')) {
            tokenCount++;
            const bound = Boolean(init?.headers?.DPoP);
            return json({ access_token: `at-${tokenCount}`, token_type: bound ? 'DPoP' : 'Bearer', expires_in: 600, refresh_token: `rt-${tokenCount}`, ...(tokenCount === 1 ? { id_token: 'idt-1' } : {}) });
        }
        if (u.endsWith('/oauth/revoke')) return new Response('', { status: 200 });
        if (u.startsWith('https://api.example.com/')) {
            return init?.headers?.DPoP?.length && calls.filter((c) => c.url.startsWith('https://api.example.com/')).length === 1
                ? new Response('', { status: 401, headers: { 'WWW-Authenticate': 'DPoP error="use_dpop_nonce"', 'DPoP-Nonce': 'rs-1' } })
                : json({ ok: true });
        }
        return json({}, 404);
    };
});

afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
    }
});

const ctx = (action) => ({ params: Promise.resolve({ lumoauth: [action] }) });
const of = (path) => calls.filter((c) => c.url.endsWith(path));
const cookieValue = (res, name) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0].slice(name.length + 1);

test('the whole FAPI 2 sign-in, a refresh, a resource call and sign-out', async () => {
    const handler = createRouteHandler({ usePar: true, responseMode: 'jwt', requestObject: true });
    const login = await handler.GET(new Request('https://app.example.com/api/auth/login?return_to=/ledger'), ctx('login'));
    assert.deepEqual(Object.fromEntries(new URL(login.headers.get('location')).searchParams), { client_id: 'treasury', request_uri: 'urn:ietf:params:oauth:request_uri:n1' });
    const [par] = of('/oauth/par');
    assert.deepEqual([...par.body.keys()].sort(), ['client_assertion', 'client_assertion_type', 'client_id', 'request']);
    assert.ok(par.headers.DPoP, 'PAR carries a proof');
    const assertion = decodeJws(par.body.get('client_assertion'));
    assert.deepEqual(assertion.header, { typ: 'client-authentication+jwt', kid: 'treasury-rsa-1', alg: 'PS256' });
    assert.equal(assertion.payload.aud, ISSUER);
    assert.equal(await verifyJwsSignature(assertion, CLIENT_PUBLIC, 'PS256'), true);
    const ro = decodeJws(par.body.get('request'));
    assert.equal(ro.header.typ, 'oauth-authz-req+jwt');
    assert.equal(await verifyJwsSignature(ro, CLIENT_PUBLIC, 'PS256'), true);
    assert.equal(ro.payload.response_mode, 'jwt');

    const pkce = login.headers.getSetCookie().find((c) => c.startsWith('__Host-lumo_pkce=')).split(';')[0];
    const jarm = await signJws({ kid: 'org-key' }, { iss: ISSUER, aud: 'treasury', exp: now() + 300, code: 'code-1', state: ro.payload.state }, orgKey.privateKey.export({ format: 'jwk' }), 'ES256');
    const cb = await handler.GET(new Request(`https://app.example.com/api/auth/callback?response=${jarm}`, { headers: { cookie: pkce } }), ctx('callback'));
    assert.equal(cb.headers.get('location'), 'https://app.example.com/ledger');
    const exchange = of('/oauth/token')[0];
    assert.equal(exchange.body.get('code'), 'code-1');
    assert.ok(exchange.body.get('client_assertion'));
    assert.equal(exchange.body.has('client_secret'), false);
    assert.ok(exchange.headers.DPoP);
    const session = await unseal(cookieValue(cb, SECURE_SESSION_COOKIE), SECRET);
    assert.equal(session.tokenType, 'DPoP');
    assert.equal(session.accessToken, 'at-1');

    // The session's resource calls carry a proof with ath; the nonce retry works.
    const cfg = resolveConfig({ usePar: true, responseMode: 'jwt', requestObject: true });
    const answer = await sessionFetch(cfg, session)('https://api.example.com/ledger?page=2', { allowedOrigins: ['https://api.example.com'] });
    assert.equal(answer.status, 200);
    const api = calls.filter((c) => c.url.startsWith('https://api.example.com/'));
    assert.equal(api.length, 2);
    assert.equal(api[1].headers.Authorization, 'DPoP at-1');
    assert.equal(decodeJws(api[1].headers.DPoP).payload.ath, ath('at-1'));
    assert.equal(decodeJws(api[1].headers.DPoP).payload.nonce, 'rs-1');

    // The refresh (middleware and session route) authenticates with a new assertion and a proof.
    const fresh = await refreshServerSession(cfg, session);
    const refresh = of('/oauth/token')[1];
    assert.equal(refresh.body.get('grant_type'), 'refresh_token');
    assert.ok(refresh.body.get('client_assertion'));
    assert.ok(refresh.headers.DPoP);
    assert.equal(fresh.tokenType, 'DPoP');
    assert.equal(fresh.idToken, 'idt-1', 'the ID token stays for the sign-out');

    // Sign-out: the refresh token is revoked with an assertion; id_token_hint is sent.
    const out = await handler.GET(new Request('https://app.example.com/api/auth/logout', { headers: { cookie: `${SECURE_SESSION_COOKIE}=${cookieValue(cb, SECURE_SESSION_COOKIE)}`, 'sec-fetch-site': 'same-origin' } }), ctx('logout'));
    const revoke = of('/oauth/revoke')[0];
    assert.equal(revoke.body.get('token'), 'rt-1');
    assert.equal(revoke.body.get('token_type_hint'), 'refresh_token');
    assert.ok(revoke.body.get('client_assertion'));
    assert.equal(revoke.headers.Authorization, undefined);
    assert.equal(new URL(out.headers.get('location')).searchParams.get('id_token_hint'), 'idt-1');
    const jtis = calls.filter((c) => c.body?.get('client_assertion')).map((c) => decodeJws(c.body.get('client_assertion')).payload.jti);
    assert.equal(new Set(jtis).size, jtis.length, 'every request had its own assertion');
});

test('with DPoP the session route is off by default; turning it on is refused', async () => {
    const handler = createRouteHandler();
    const res = await handler.GET(new Request('https://app.example.com/api/auth/session'), ctx('session'));
    assert.equal(res.status, 404);
    assert.throws(() => resolveConfig({ sessionRoute: true }), /sessionRoute/);
});

test('unsafe combinations are refused by resolveConfig()', () => {
    process.env.LUMOAUTH_CLIENT_SECRET = 'app-secret';
    assert.throws(() => resolveConfig(), /client secret and a private key/, 'a secret next to a key');
    delete process.env.LUMOAUTH_CLIENT_SECRET;
    delete process.env.LUMOAUTH_CLIENT_PRIVATE_KEY;
    assert.throws(() => resolveConfig({ requestObject: true }), /requestObject/, 'a request object without a key');
    assert.throws(() => resolveConfig({ clientAuth: { method: 'private_key_jwt', clientAssertion: 'eyJ.x.y' } }), /assertion/, 'one hand-signed assertion');
    assert.throws(() => resolveConfig({ clientAuth: { method: 'attest_jwt_client_auth', attestationHeaders: { 'OAuth-Client-Attestation': 'a', 'OAuth-Client-Attestation-PoP': 'p' } } }), /attestation/);
    process.env.LUMOAUTH_DPOP_PRIVATE_KEY = 'not a key';
    assert.throws(() => resolveConfig(), /LUMOAUTH_DPOP_PRIVATE_KEY/);
});

test('without the keys nothing changes: a Bearer session and no proof', async () => {
    delete process.env.LUMOAUTH_CLIENT_PRIVATE_KEY;
    delete process.env.LUMOAUTH_DPOP_PRIVATE_KEY;
    process.env.LUMOAUTH_CLIENT_SECRET = 'app-secret';
    const handler = createRouteHandler();
    const login = await handler.GET(new Request('https://app.example.com/api/auth/login'), ctx('login'));
    const state = new URL(login.headers.get('location')).searchParams.get('state');
    const pkce = login.headers.getSetCookie().find((c) => c.startsWith('__Host-lumo_pkce=')).split(';')[0];
    const cb = await handler.GET(new Request(`https://app.example.com/api/auth/callback?code=c&state=${state}`, { headers: { cookie: pkce } }), ctx('callback'));
    const exchange = of('/oauth/token')[0];
    assert.equal(exchange.body.get('client_secret'), 'app-secret');
    assert.equal(exchange.headers.DPoP, undefined);
    const session = await unseal(cookieValue(cb, SECURE_SESSION_COOKIE), SECRET);
    assert.equal(session.tokenType, 'Bearer');
    const call = sessionFetch(resolveConfig(), session);
    const before = calls.length;
    for (const init of [undefined, {}, { allowedOrigins: [] }, { allowedOrigins: ['https://other.example'] }]) {
        await assert.rejects(call('https://api.example.com/x', init), { name: 'LumoAuthValidationError' });
    }
    assert.equal(calls.length, before, 'an origin that the call does not list gets no request');
    await call('https://api.example.com/x', { allowedOrigins: ['https://api.example.com'] });
    assert.equal(calls.at(-1).headers.Authorization, 'Bearer at-1');
});
