// A request that is still running when the person signs out does not sign
// them in again. Real Express and express-session, and a LumoAuth on loopback
// whose renewal waits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import session from 'express-session';
import { lumoAuthMiddleware } from '../dist/index.mjs';

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

async function startApp() {
    const log = [];
    let release;
    const renewal = new Promise((resolve) => { release = resolve; });
    let started;
    const renewing = new Promise((resolve) => { started = resolve; });
    const app = express();
    app.use(session({ secret: 'x', resave: false, saveUninitialized: false, name: 'sid' }));
    app.use(lumoAuthMiddleware({
        baseUrl: 'https://auth.example.com', organization: 'acme', clientId: 'app-1', clientSecret: 's', postLogoutRedirect: '/bye',
        fetch: async (url, init) => {
            const form = new URLSearchParams(String(init?.body ?? ''));
            if (String(url).endsWith('/oauth/userinfo')) return json({ sub: 'alice' });
            if (String(url).endsWith('/oauth/revoke')) { log.push(`revoke ${form.get('token')}`); return json({}); }
            if (form.get('grant_type') !== 'refresh_token') return json({ access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer', expires_in: 30 });
            started();
            await renewal;
            return json({ access_token: 'at-2', refresh_token: 'rt-2', token_type: 'Bearer', expires_in: 3600 });
        },
    }));
    app.get('/cart', (req, res) => { req.session.cart = ['book']; res.json({}); });
    app.get('/me', (req, res) => res.json({ user: req.user ?? null, cart: req.session.cart ?? null }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const jar = { cookie: '' };
    const go = async (path, init = {}) => {
        const cookie = init.cookie ?? jar.cookie;
        const res = await fetch(origin + path, { redirect: 'manual', ...init, headers: { cookie, ...init.headers } });
        const set = res.headers.getSetCookie().find((c) => c.startsWith('sid='));
        if (set && init.cookie === undefined) jar.cookie = set.split(';')[0];
        return res;
    };
    return { origin, go, jar, log, renewing, release, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

async function signIn(app) {
    const login = await app.go('/auth/login');
    assert.equal(login.headers.get('cache-control'), 'no-store');
    const callback = await app.go(`/auth/callback?code=c&state=${new URL(login.headers.get('location')).searchParams.get('state')}`);
    assert.equal(callback.status, 302);
}

test('a renewal that ends after the sign-out does not bring the session back, and its token is revoked', async () => {
    const race = await startApp();
    try {
        await signIn(race);
        const before = race.jar.cookie;
        const running = race.go('/me', { cookie: before });
        await race.renewing;
        const logout = await race.go('/auth/logout', { method: 'POST', headers: { origin: race.origin, 'sec-fetch-site': 'same-origin' } });
        assert.equal(logout.status, 302);
        assert.equal(logout.headers.get('cache-control'), 'no-store');
        race.release();
        const body = await (await running).json();
        assert.equal(body.user, null, 'the running request itself has no user');
        for (const cookie of [before, race.jar.cookie]) {
            assert.equal((await (await race.go('/me', { cookie })).json()).user, null);
        }
        assert.deepEqual(race.log, ['revoke rt-1', 'revoke rt-2']);
    } finally {
        race.release();
        await race.close();
    }
});

test('sign-out gives the session a new ID and keeps the data of the application', async () => {
    const app = await startApp();
    try {
        app.release();
        await signIn(app);
        await app.go('/cart');
        const before = app.jar.cookie;
        await app.go('/auth/logout', { method: 'POST', headers: { origin: app.origin, 'sec-fetch-site': 'same-origin' } });
        assert.notEqual(app.jar.cookie, before);
        assert.deepEqual(await (await app.go('/me')).json(), { user: null, cart: ['book'] });
        assert.deepEqual(await (await app.go('/me', { cookie: before })).json(), { user: null, cart: null });
    } finally {
        await app.close();
    }
});
