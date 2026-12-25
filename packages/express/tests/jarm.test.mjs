// `responseMode: 'jwt'` (JARM): /auth/login asks for a signed authorization
// response, and /auth/callback accepts only `response`, verified against the
// issuer's keys before its code is exchanged. A plain `code` is refused when
// a signed response was asked for (a stripped signature).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import express from 'express';
import session from 'express-session';
import { lumoAuthMiddleware, LumoAuthConfigError } from '../dist/index.mjs';
import { signJws } from '@lumoauth/shared';

const BASE = 'https://auth.example.com';
const ISSUER = `${BASE}/orgs/acme/api/v1`;
const signing = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBLIC = { ...signing.publicKey.export({ format: 'jwk' }), kid: 'org-key', alg: 'RS256', use: 'sig' };
const PRIVATE = signing.privateKey.export({ format: 'jwk' });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function startApp(options = {}) {
    const calls = [];
    const app = express();
    app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false, name: 'sid' }));
    app.use(lumoAuthMiddleware({
        baseUrl: BASE,
        organization: 'acme',
        clientId: 'app-1',
        clientSecret: 'app-secret',
        responseMode: 'jwt',
        fetch: async (url, init) => {
            const u = String(url);
            calls.push({ url: u, body: init?.body ? new URLSearchParams(String(init.body)) : undefined });
            if (u.endsWith('/.well-known/openid-configuration')) return json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
            if (u.endsWith('/.well-known/jwks.json')) return json({ keys: [PUBLIC] });
            if (u.endsWith('/oauth/token')) return json({ access_token: 'at', token_type: 'Bearer', expires_in: 3600 });
            if (u.endsWith('/oauth/userinfo')) return json({ sub: 'u-1', email: 'ada@example.com' });
            return json({}, 404);
        },
        ...options,
    }));
    app.get('/', (req, res) => res.json({ user: req.user ?? null }));
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => res.status(500).json({ error: err.name, message: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    return { origin, calls, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

async function login(app) {
    const res = await fetch(`${app.origin}/auth/login`, { redirect: 'manual' });
    const location = new URL(res.headers.get('location'));
    return { location, cookie: res.headers.get('set-cookie').split(';')[0] };
}

const now = () => Math.floor(Date.now() / 1000);
const response = (claims, key = PRIVATE) => signJws({ kid: 'org-key' }, { iss: ISSUER, aud: 'app-1', exp: now() + 600, iat: now(), ...claims }, key, 'RS256');

test('login asks for response_mode=jwt; a verified response signs the user in', async () => {
    const app = await startApp();
    try {
        const { location, cookie } = await login(app);
        assert.equal(location.searchParams.get('response_mode'), 'jwt');
        const jwt = await response({ code: 'code-1', state: location.searchParams.get('state') });
        const cb = await fetch(`${app.origin}/auth/callback?response=${jwt}`, { redirect: 'manual', headers: { cookie } });
        assert.equal(cb.status, 302);
        assert.equal(cb.headers.get('location'), '/');
        const exchange = app.calls.find((c) => c.url.endsWith('/oauth/token'));
        assert.equal(exchange.body.get('code'), 'code-1');
        const home = await fetch(`${app.origin}/`, { headers: { cookie: cb.headers.get('set-cookie').split(';')[0] } });
        assert.equal((await home.json()).user.email, 'ada@example.com');
    } finally {
        await app.close();
    }
});

test('a plain code is refused when a signed response was asked for', async () => {
    const app = await startApp();
    try {
        const { location, cookie } = await login(app);
        const cb = await fetch(`${app.origin}/auth/callback?code=code-1&state=${location.searchParams.get('state')}`, { redirect: 'manual', headers: { cookie } });
        assert.equal(cb.status, 400);
        assert.equal((await cb.json()).error, 'invalid_request');
        assert.equal(app.calls.some((c) => c.url.endsWith('/oauth/token')), false, 'no code was exchanged');
    } finally {
        await app.close();
    }
});

test('a response signed with another key, or with another state, is refused', async () => {
    const app = await startApp();
    try {
        const { location, cookie } = await login(app);
        const state = location.searchParams.get('state');
        const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
        const forged = await fetch(`${app.origin}/auth/callback?response=${await response({ code: 'c', state }, other)}`, { redirect: 'manual', headers: { cookie } });
        assert.equal(forged.status, 400);
        assert.equal((await forged.json()).error, 'invalid_response');
        const wrongState = await fetch(`${app.origin}/auth/callback?response=${await response({ code: 'c', state: 'other' })}`, { redirect: 'manual', headers: { cookie } });
        assert.equal(wrongState.status, 400);
        assert.equal((await wrongState.json()).error, 'invalid_state');
        assert.equal(app.calls.some((c) => c.url.endsWith('/oauth/token')), false);
    } finally {
        await app.close();
    }
});

test('a signed error response is reported like a plain one', async () => {
    const app = await startApp();
    try {
        const { location, cookie } = await login(app);
        const jwt = await response({ error: 'access_denied', error_description: 'The user declined', state: location.searchParams.get('state') });
        const cb = await fetch(`${app.origin}/auth/callback?response=${jwt}`, { redirect: 'manual', headers: { cookie } });
        assert.equal(cb.status, 400);
        assert.deepEqual(await cb.json(), { error: 'access_denied', error_description: 'The user declined' });
    } finally {
        await app.close();
    }
});

test('responseMode query.jwt is sent as it is; modes that cannot reach the callback are refused', async () => {
    const app = await startApp({ responseMode: 'query.jwt' });
    try {
        const { location } = await login(app);
        assert.equal(location.searchParams.get('response_mode'), 'query.jwt');
    } finally {
        await app.close();
    }
    for (const mode of ['form_post.jwt', 'fragment.jwt', 'form_post', 'fragment', 'other']) {
        assert.throws(() => lumoAuthMiddleware({ baseUrl: BASE, organization: 'acme', clientId: 'a', responseMode: mode }), LumoAuthConfigError, mode);
    }
    assert.throws(() => lumoAuthMiddleware({ baseUrl: BASE, organization: 'acme', clientId: 'a', authorizationParams: { response_mode: 'jwt' } }), LumoAuthConfigError, 'response_mode stays reserved');
});

test('without responseMode, the callback reads code and state as before', async () => {
    const app = await startApp({ responseMode: undefined });
    try {
        const { location, cookie } = await login(app);
        assert.equal(location.searchParams.has('response_mode'), false);
        const cb = await fetch(`${app.origin}/auth/callback?code=code-1&state=${location.searchParams.get('state')}`, { redirect: 'manual', headers: { cookie } });
        assert.equal(cb.status, 302);
    } finally {
        await app.close();
    }
});

test("the organization's keys out of reach: 503, nothing exchanged", async () => {
    const app = await startApp({
        logger: false,
        fetch: async (url) => (String(url).includes('/.well-known/') ? Promise.reject(new Error('connect ECONNREFUSED')) : json({}, 404)),
    });
    try {
        const { location, cookie } = await login(app);
        const cb = await fetch(`${app.origin}/auth/callback?response=${await response({ code: 'c', state: location.searchParams.get('state') })}`, { redirect: 'manual', headers: { cookie } });
        assert.equal(cb.status, 503);
        assert.deepEqual(await cb.json(), { error: 'temporarily_unavailable' });
    } finally {
        await app.close();
    }
});
