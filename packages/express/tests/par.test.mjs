// `usePar` (RFC 9126): /auth/login pushes the authorization request with the
// application's client authentication and redirects to an authorization URL
// that carries only client_id and request_uri. Off by default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import session from 'express-session';
import { lumoAuthMiddleware } from '../dist/index.mjs';

const BASE = 'https://auth.example.com';
const REQUEST_URI = 'urn:ietf:params:oauth:request_uri:pushed-1';

async function startApp(options, answer = () => ({ status: 201, body: { request_uri: REQUEST_URI, expires_in: 600 } })) {
    const calls = [];
    const app = express();
    app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false, name: 'sid' }));
    app.use(lumoAuthMiddleware({
        baseUrl: BASE,
        organization: 'acme',
        clientId: 'app-1',
        fetch: async (url, init) => {
            calls.push({ url: String(url), headers: init.headers, body: new URLSearchParams(String(init.body)) });
            const { status, body } = answer(String(url));
            return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        },
        ...options,
    }));
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => res.status(500).json({ error: err.name, code: err.code, message: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    return { origin, calls, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

test('usePar pushes the request with the client secret and redirects with request_uri only', async () => {
    const app = await startApp({ usePar: true, clientSecret: 'app-secret', authorizationParams: { login_hint: 'ada@example.com' } });
    try {
        const res = await fetch(`${app.origin}/auth/login`, { redirect: 'manual' });
        assert.equal(res.status, 302);
        const location = new URL(res.headers.get('location'));
        assert.equal(`${location.origin}${location.pathname}`, `${BASE}/orgs/acme/api/v1/oauth/authorize`);
        assert.deepEqual(Object.fromEntries(location.searchParams), { client_id: 'app-1', request_uri: REQUEST_URI });

        assert.equal(app.calls.length, 1);
        const pushed = app.calls[0];
        assert.equal(pushed.url, `${BASE}/orgs/acme/api/v1/oauth/par`);
        assert.equal(pushed.body.get('client_id'), 'app-1');
        assert.equal(pushed.body.get('client_secret'), 'app-secret');
        assert.equal(pushed.body.get('redirect_uri'), `${app.origin}/auth/callback`);
        assert.equal(pushed.body.get('response_type'), 'code');
        assert.equal(pushed.body.get('code_challenge_method'), 'S256');
        assert.ok(pushed.body.get('code_challenge'));
        assert.ok(pushed.body.get('state'));
        assert.equal(pushed.body.get('login_hint'), 'ada@example.com');
    } finally {
        await app.close();
    }
});

test('usePar for a public client sends client_id only', async () => {
    const app = await startApp({ usePar: true });
    try {
        await fetch(`${app.origin}/auth/login`, { redirect: 'manual' });
        assert.equal(app.calls[0].body.get('client_id'), 'app-1');
        assert.equal(app.calls[0].body.has('client_secret'), false);
    } finally {
        await app.close();
    }
});

test('a refused push starts no sign-in, and the visitor gets 502, not the 401 of LumoAuth', async () => {
    const app = await startApp({ usePar: true, clientSecret: 'wrong', logger: false }, () => ({ status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed' } }));
    try {
        const res = await fetch(`${app.origin}/auth/login`, { redirect: 'manual' });
        // The application's client secret is wrong: the visitor cannot repair that.
        assert.equal(res.status, 502);
        const body = await res.json();
        assert.deepEqual(body, { error: 'server_error' });
        assert.equal(res.headers.get('location'), null);
        assert.equal(res.headers.get('set-cookie'), null, 'no flow was stored');
    } finally {
        await app.close();
    }
});

test('without usePar nothing is pushed (the default)', async () => {
    const app = await startApp({ clientSecret: 'app-secret' });
    try {
        const res = await fetch(`${app.origin}/auth/login`, { redirect: 'manual' });
        const location = new URL(res.headers.get('location'));
        assert.equal(location.searchParams.get('response_type'), 'code');
        assert.equal(location.searchParams.has('request_uri'), false);
        assert.equal(app.calls.length, 0);
    } finally {
        await app.close();
    }
});
