// The sign-out rule (pass 3) for the route handler's logout route: another
// site cannot sign the person out. A GET signs out at once only when the
// browser says it is not cross-site (Sec-Fetch-Site same-origin or none);
// otherwise it answers with a confirmation page whose button POSTs to the
// same address (return_to kept). A POST signs out only from the app's origin.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRouteHandler } from './.build/route-handler.mjs';
import { seal } from './.build/session-cookie.mjs';
import { resolveConfig } from './.build/config.mjs';

const SECRET = 's'.repeat(64);
const config = { orgId: 'acme-corp', clientId: 'client_abc', secret: SECRET };
const ctx = (action) => ({ params: Promise.resolve({ lumoauth: [action] }) });
const APP = 'http://localhost:3000';

let realFetch;
let revoked;
beforeEach(() => {
    realFetch = globalThis.fetch;
    revoked = [];
    globalThis.fetch = async (url, init) => {
        revoked.push(new URLSearchParams(String(init?.body)).get('token'));
        return new Response('{}', { status: 200 });
    };
});
afterEach(() => { globalThis.fetch = realFetch; });

async function sessionCookie() {
    const session = { accessToken: 'at-1', refreshToken: 'rt-1', idToken: 'idt-1', expiresAt: Date.now() + 3600_000, sessionExpiresAt: Date.now() + 86_400_000 };
    return `lumo_session=${await seal(session, SECRET)}`;
}

async function logout(handler, { method = 'GET', headers = {}, query = '', base = APP } = {}) {
    const request = new Request(`${base}/api/auth/logout${query}`, { method, headers: { cookie: await sessionCookie(), ...headers } });
    return handler[method](request, ctx('logout'));
}

function assertSignedOut(res, postLogout = `${APP}/`) {
    assert.equal(res.status, 302);
    const end = new URL(res.headers.get('location'));
    assert.equal(end.origin + end.pathname, 'https://app.lumoauth.dev/orgs/acme-corp/api/v1/oauth/logout');
    assert.equal(end.searchParams.get('id_token_hint'), 'idt-1');
    assert.equal(end.searchParams.get('post_logout_redirect_uri'), postLogout);
    assert.match(res.headers.get('set-cookie'), /lumo_session=; Path=\/; Max-Age=0/);
}

test('a same-origin GET (or one typed into the address bar) signs out at once', async () => {
    const handler = createRouteHandler(config);
    for (const site of ['same-origin', 'none']) {
        assertSignedOut(await logout(handler, { headers: { 'sec-fetch-site': site } }));
    }
    assert.deepEqual(revoked, ['rt-1', 'rt-1']);
});

test('a cross-site, same-site or unlabelled GET gets the confirmation page and changes nothing', async () => {
    const handler = createRouteHandler(config);
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, {}]) {
        const res = await logout(handler, { headers, query: '?return_to=/goodbye' });
        assert.equal(res.status, 200, JSON.stringify(headers));
        assert.equal(res.headers.get('location'), null);
        assert.equal(res.headers.get('set-cookie'), null, 'the session cookie stays');
        assert.match(res.headers.get('content-type'), /^text\/html/);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
        // Chromium checks form-action on the redirect after the POST: it would stop the end-session redirect.
        assert.doesNotMatch(res.headers.get('content-security-policy'), /form-action/);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const html = await res.text();
        assert.match(html, /<form method="post">/, 'posts to the same address, return_to included');
        assert.match(html, /Sign out<\/button>/);
    }
    assert.deepEqual(revoked, [], 'nothing revoked');
});

test("the page's POST (same origin) signs out and keeps return_to; a POST without Origin needs Sec-Fetch-Site same-origin", async () => {
    const handler = createRouteHandler(config);
    assertSignedOut(
        await logout(handler, { method: 'POST', query: '?return_to=/goodbye', headers: { origin: APP, 'sec-fetch-site': 'same-origin' } }),
        `${APP}/goodbye`,
    );
    assertSignedOut(await logout(handler, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } }));
    // What the browser provider's clear() sends: a same-origin fetch POST.
    assertSignedOut(await logout(handler, { method: 'POST', headers: { origin: APP } }));
    // A page of the app with Referrer-Policy: no-referrer sends Origin: null.
    assertSignedOut(await logout(handler, { method: 'POST', headers: { origin: 'null', 'sec-fetch-site': 'same-origin' } }));
    assert.deepEqual(revoked, ['rt-1', 'rt-1', 'rt-1', 'rt-1']);
});

test('a cross-site POST, or one with no Origin and no Sec-Fetch-Site, is refused with 403', async () => {
    const handler = createRouteHandler(config);
    for (const headers of [
        { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
        { origin: 'https://evil.example' },
        { origin: 'null' },
        { origin: 'null', 'sec-fetch-site': 'cross-site' },
        {},
    ]) {
        const res = await logout(handler, { method: 'POST', headers });
        assert.equal(res.status, 403, JSON.stringify(headers));
        assert.equal(res.headers.get('location'), null);
        assert.equal(res.headers.get('set-cookie'), null);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal((await res.json()).error, 'forbidden');
    }
    assert.deepEqual(revoked, []);
});

test('behind a proxy, the public origin is the app origin; a pinned redirectUri origin counts too', async () => {
    const proxy = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'preview-123.example.net' };
    const handler = createRouteHandler(config);
    assert.equal((await logout(handler, { method: 'POST', headers: { ...proxy, origin: APP } })).status, 403);
    assertSignedOut(await logout(handler, { method: 'POST', headers: { ...proxy, origin: 'https://preview-123.example.net' } }), 'https://preview-123.example.net/');
    const pinned = createRouteHandler({ ...config, redirectUri: 'https://app.example.com/api/auth/callback' });
    assertSignedOut(await logout(pinned, { method: 'POST', headers: { origin: 'https://app.example.com' } }), 'https://app.example.com/');
});

test('signOutAllowedOrigins lets a listed origin POST a sign-out; off by default; checked at setup', async () => {
    const handler = createRouteHandler({ ...config, signOutAllowedOrigins: ['https://portal.example.com'] });
    assert.equal((await logout(handler, { method: 'POST', headers: { origin: 'https://other.example.com' } })).status, 403);
    assertSignedOut(await logout(handler, { method: 'POST', headers: { origin: 'https://portal.example.com', 'sec-fetch-site': 'cross-site' } }));
    assert.equal((await logout(handler, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 200, 'a GET still needs the button');
    assert.throws(() => resolveConfig({ ...config, signOutAllowedOrigins: ['portal.example.com'] }), /signOutAllowedOrigins/);
});

// The app's origin for the POST check (coordinator, found by recipes4 on Next.js 16):
// request.url holds the address that Next.js listens on, so the check reads the
// configured origin, else Host / X-Forwarded-Host / X-Forwarded-Proto. A page of
// another site cannot set those headers.
test('a different Host than request.url: the Host origin counts, not the listening address', async () => {
    const handler = createRouteHandler(config);
    const headers = { host: '127.0.0.1:4313' };
    assertSignedOut(
        await logout(handler, { method: 'POST', base: 'http://localhost:4313', headers: { ...headers, origin: 'http://127.0.0.1:4313' } }),
        'http://127.0.0.1:4313/',
    );
    const res = await logout(handler, { method: 'POST', base: 'http://localhost:4313', headers: { ...headers, origin: 'http://localhost:4313' } });
    assert.equal(res.status, 403, 'the listening address is not the origin that the browser used');
});

test('proxy headers name the origin; a cross-site Origin is still refused behind the proxy', async () => {
    const handler = createRouteHandler(config);
    const proxy = { host: 'localhost:3000', 'x-forwarded-host': 'shop.example.com', 'x-forwarded-proto': 'https' };
    assertSignedOut(await logout(handler, { method: 'POST', headers: { ...proxy, origin: 'https://shop.example.com' } }), 'https://shop.example.com/');
    for (const origin of ['https://evil.example', 'http://shop.example.com', 'http://localhost:3000']) {
        assert.equal((await logout(handler, { method: 'POST', headers: { ...proxy, origin, 'sec-fetch-site': 'cross-site' } })).status, 403, origin);
    }
});

test('a configured origin (redirectUri) wins over the headers', async () => {
    const pinned = createRouteHandler({ ...config, redirectUri: 'https://app.example.com/api/auth/callback' });
    const proxy = { 'x-forwarded-host': 'preview-7.example.net', 'x-forwarded-proto': 'https' };
    assertSignedOut(await logout(pinned, { method: 'POST', headers: { ...proxy, origin: 'https://app.example.com' } }), 'https://app.example.com/');
    assert.equal((await logout(pinned, { method: 'POST', headers: { ...proxy, origin: 'https://preview-7.example.net' } })).status, 403);
    assert.equal((await logout(pinned, { method: 'POST', headers: { origin: APP } })).status, 403, 'nor the listening address');
});
