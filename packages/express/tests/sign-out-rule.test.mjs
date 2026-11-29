// The sign-out rule (pass 3) on a real Express app: another site cannot sign
// the person out. A GET of /auth/logout signs out at once only when the
// browser says it is not cross-site (Sec-Fetch-Site same-origin or none);
// otherwise it answers with a confirmation page whose button POSTs to the
// same route. A POST signs out only from the app's own origin.
import { test } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import express from 'express';
import session from 'express-session';
import { lumoAuthMiddleware, LumoAuthConfigError } from '../dist/index.mjs';

const BASE = 'https://auth.example.com';

async function startApp({ trustProxy, ...options } = {}) {
    const calls = [];
    const app = express();
    if (trustProxy !== undefined) app.set('trust proxy', trustProxy);
    app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false, name: 'sid' }));
    app.get('/seed', (req, res) => {
        req.session.__lumoAuth = {
            user: { sub: 'u-1' },
            tokens: { access_token: 'at-1', refresh_token: 'rt-1', id_token: 'idt-1', token_type: 'Bearer', expires_at: Math.floor(Date.now() / 1000) + 3600 },
        };
        res.json({ ok: true });
    });
    app.use(lumoAuthMiddleware({
        baseUrl: BASE,
        organization: 'acme',
        clientId: 'app-1',
        clientSecret: 'shh',
        postLogoutRedirect: '/bye',
        fetch: async (url) => {
            calls.push(String(url));
            return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
        ...options,
    }));
    app.get('/me', (req, res) => res.json({ user: req.user ?? null }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const seed = async () => (await fetch(`${origin}/seed`)).headers.get('set-cookie').split(';')[0];
    const me = async (cookie) => (await (await fetch(`${origin}/me`, { headers: { cookie } })).json()).user;
    const logout = (cookie, { method = 'GET', headers = {}, query = '' } = {}) =>
        fetch(`${origin}/auth/logout${query}`, { method, redirect: 'manual', headers: { cookie, ...headers } });
    return { origin, calls, seed, me, logout, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

function assertSignedOutTo(res, origin) {
    assert.equal(res.status, 302);
    const end = new URL(res.headers.get('location'));
    assert.equal(`${end.origin}${end.pathname}`, `${BASE}/orgs/acme/api/v1/oauth/logout`);
    assert.equal(end.searchParams.get('id_token_hint'), 'idt-1');
    assert.equal(end.searchParams.get('post_logout_redirect_uri'), `${origin}/bye`);
}

test('a same-origin GET (or one typed into the address bar) signs out at once', async () => {
    const app = await startApp();
    try {
        for (const site of ['same-origin', 'none']) {
            const cookie = await app.seed();
            const res = await app.logout(cookie, { headers: { 'sec-fetch-site': site } });
            assertSignedOutTo(res, app.origin);
            assert.equal(await app.me(cookie), null, site);
        }
        assert.equal(app.calls.filter((u) => u.endsWith('/oauth/revoke')).length, 2);
    } finally {
        await app.close();
    }
});

test('a cross-site, same-site or unlabelled GET gets the confirmation page and changes nothing', async () => {
    const app = await startApp();
    try {
        const cookie = await app.seed();
        for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, {}]) {
            const res = await app.logout(cookie, { headers });
            assert.equal(res.status, 200, JSON.stringify(headers));
            assert.equal(res.headers.get('location'), null);
            assert.equal(res.headers.get('set-cookie'), null);
            assert.match(res.headers.get('content-type'), /^text\/html/);
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assert.equal(res.headers.get('x-frame-options'), 'DENY');
            assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
            // Chromium checks form-action on the redirect after the POST: it would stop the end-session redirect.
            assert.doesNotMatch(res.headers.get('content-security-policy'), /form-action/);
            assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
            const html = await res.text();
            assert.match(html, /<form method="post">/);
            assert.match(html, /Sign out<\/button>/);
        }
        assert.deepEqual(await app.me(cookie), { sub: 'u-1' }, 'still signed in');
        assert.equal(app.calls.length, 0, 'nothing revoked');
    } finally {
        await app.close();
    }
});

test("the page's POST (same origin) signs out; so does a POST without Origin but with Sec-Fetch-Site same-origin", async () => {
    const app = await startApp();
    try {
        let cookie = await app.seed();
        // What a browser sends for the page's button.
        let res = await app.logout(cookie, { method: 'POST', headers: { origin: app.origin, 'sec-fetch-site': 'same-origin' } });
        assertSignedOutTo(res, app.origin);
        assert.equal(await app.me(cookie), null);

        cookie = await app.seed();
        res = await app.logout(cookie, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } });
        assertSignedOutTo(res, app.origin);
        assert.equal(await app.me(cookie), null);

        // A page of the app with Referrer-Policy: no-referrer sends Origin: null.
        cookie = await app.seed();
        res = await app.logout(cookie, { method: 'POST', headers: { origin: 'null', 'sec-fetch-site': 'same-origin' } });
        assertSignedOutTo(res, app.origin);
        assert.equal(await app.me(cookie), null);
    } finally {
        await app.close();
    }
});

test('a cross-site POST, or one with no Origin and no Sec-Fetch-Site, is refused with 403', async () => {
    const app = await startApp();
    try {
        const cookie = await app.seed();
        for (const headers of [
            { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
            { origin: 'https://evil.example' },
            { origin: 'null' },
            { origin: 'null', 'sec-fetch-site': 'cross-site' },
            {},
        ]) {
            const res = await app.logout(cookie, { method: 'POST', headers });
            assert.equal(res.status, 403, JSON.stringify(headers));
            assert.equal(res.headers.get('location'), null);
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assert.equal((await res.json()).error, 'forbidden');
        }
        assert.deepEqual(await app.me(cookie), { sub: 'u-1' }, 'still signed in');
        assert.equal(app.calls.length, 0);
    } finally {
        await app.close();
    }
});

test('behind a trusted proxy, the public origin is the app origin for the POST check', async () => {
    const app = await startApp({ trustProxy: true });
    try {
        const cookie = await app.seed();
        const proxy = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'app.example.com' };
        assert.equal((await app.logout(cookie, { method: 'POST', headers: { ...proxy, origin: app.origin } })).status, 403);
        const res = await app.logout(cookie, { method: 'POST', headers: { ...proxy, origin: 'https://app.example.com' } });
        assertSignedOutTo(res, 'https://app.example.com');
    } finally {
        await app.close();
    }
});

test('logoutAllowedOrigins lets a listed origin POST a sign-out; off by default; checked at setup', async () => {
    const app = await startApp({ logoutAllowedOrigins: ['https://portal.example.com'] });
    try {
        let cookie = await app.seed();
        assert.equal((await app.logout(cookie, { method: 'POST', headers: { origin: 'https://other.example.com' } })).status, 403);
        const res = await app.logout(cookie, { method: 'POST', headers: { origin: 'https://portal.example.com', 'sec-fetch-site': 'same-site' } });
        assertSignedOutTo(res, app.origin);
        // A GET from that site still needs the button: a link carries no Origin.
        cookie = await app.seed();
        assert.equal((await app.logout(cookie, { headers: { 'sec-fetch-site': 'same-site' } })).status, 200);
    } finally {
        await app.close();
    }
    assert.throws(
        () => lumoAuthMiddleware({ baseUrl: BASE, organization: 'acme', clientId: 'app-1', clientSecret: 'shh', logoutAllowedOrigins: ['https://portal.example.com/path'] }),
        LumoAuthConfigError,
    );
});

// The app's origin for the POST check (coordinator, found by recipes4): Express
// reads Host, and X-Forwarded-Host / X-Forwarded-Proto only from a proxy that
// `trust proxy` trusts. A page of another site cannot set those headers.
// node:http, not fetch: fetch replaces the Host header.
function rawPost(app, cookie, headers) {
    const { hostname, port } = new URL(app.origin);
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname, port, path: '/auth/logout', method: 'POST', headers: { cookie, 'content-length': 0, ...headers } }, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode, headers: { get: (n) => res.headers[n.toLowerCase()] ?? null } }));
        });
        req.on('error', reject);
        req.end();
    });
}

test('a different Host than the listening address: the Host origin counts', async () => {
    const app = await startApp();
    try {
        const cookie = await app.seed();
        const port = new URL(app.origin).port;
        const host = { host: `localhost:${port}` };
        assert.equal((await rawPost(app, cookie, { ...host, origin: app.origin })).status, 403, 'the listening address is not the browser origin');
        assert.deepEqual(await app.me(cookie), { sub: 'u-1' });
        const res = await rawPost(app, cookie, { ...host, origin: `http://localhost:${port}` });
        assertSignedOutTo(res, `http://localhost:${port}`);
        assert.equal(await app.me(cookie), null);
    } finally {
        await app.close();
    }
});

test('without trust proxy, forwarded headers do not count; behind a trusted proxy a cross-site Origin is still refused', async () => {
    const plain = await startApp();
    try {
        const cookie = await plain.seed();
        const forged = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'app.example.com', origin: 'https://app.example.com' };
        assert.equal((await rawPost(plain, cookie, forged)).status, 403);
        assert.deepEqual(await plain.me(cookie), { sub: 'u-1' });
    } finally {
        await plain.close();
    }
    const proxied = await startApp({ trustProxy: true });
    try {
        const cookie = await proxied.seed();
        const proxy = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'app.example.com' };
        for (const origin of ['https://evil.example', 'http://app.example.com', proxied.origin]) {
            assert.equal((await rawPost(proxied, cookie, { ...proxy, origin, 'sec-fetch-site': 'cross-site' })).status, 403, origin);
        }
        assert.deepEqual(await proxied.me(cookie), { sub: 'u-1' });
        assertSignedOutTo(await rawPost(proxied, cookie, { ...proxy, origin: 'https://app.example.com' }), 'https://app.example.com');
    } finally {
        await proxied.close();
    }
});
