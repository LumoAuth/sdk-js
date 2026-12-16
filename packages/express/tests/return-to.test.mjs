// `?return_to=` of /auth/login: a path of this app, and nothing that a
// browser reads as another host. A backslash counts as a slash in a browser,
// and tabs and line breaks are dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import session from 'express-session';
import { lumoAuthMiddleware } from '../dist/index.mjs';

async function landsOn(returnTo) {
    const app = express();
    app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false }));
    app.use(lumoAuthMiddleware({
        baseUrl: 'https://lumoauth.test',
        organization: 'acme',
        clientId: 'app-1',
        postLoginRedirect: '/home',
        fetch: async (url) => Response.json(String(url).endsWith('/oauth/token') ? { access_token: 'at', token_type: 'Bearer', expires_in: 3600 } : { sub: 'u-1' }),
    }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        const start = await fetch(`${origin}/auth/login?return_to=${encodeURIComponent(returnTo)}`, { redirect: 'manual' });
        const state = new URL(start.headers.get('location')).searchParams.get('state');
        const done = await fetch(`${origin}/auth/callback?code=c&state=${state}`, { redirect: 'manual', headers: { cookie: start.headers.get('set-cookie').split(';')[0] } });
        assert.equal(done.status, 302);
        return new URL(done.headers.get('location'), origin).href.replace(origin, '');
    } finally {
        await new Promise((r) => { server.close(r); server.closeAllConnections(); });
    }
}

test('a path of the app is used, with its query', async () => {
    assert.equal(await landsOn('/orders?id=7#top'), '/orders?id=7#top');
});

test('an address that a browser reads as another host is not', async () => {
    for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', '/\\/evil.example', '/\t/evil.example', '/\n/evil.example']) {
        assert.equal(await landsOn(bad), '/home', JSON.stringify(bad));
    }
});
