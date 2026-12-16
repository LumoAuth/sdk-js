// signOut(): the refresh token stops working, and nothing about the
// revocation keeps the person signed in here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { memoryStorageAdapter } from '@lumoauth/client';
import { LumoAuthProvider, useLumoAuthContext } from './.build/provider.mjs';

const HOUR = 3600_000;

/** Sign out with the given tokens and revocation answer; report what happened, in order. */
async function signOut(tokens, answer, { times = 1 } = {}) {
    const storage = memoryStorageAdapter();
    storage.set({ accessToken: 'at', refreshToken: 'rt', idToken: 'idt', expiresAt: Date.now() + HOUR, ...tokens });
    const requests = [];
    const navigations = [];
    const realFetch = globalThis.fetch;
    // Before the render: the SDK takes the fetch that it finds then.
    globalThis.fetch = (url, init) => {
        requests.push({ url: String(url), init, body: new URLSearchParams(String(init.body)), stored: storage.get().accessToken });
        return answer(init);
    };
    let ctx;
    function Probe() { ctx = useLumoAuthContext(); return null; }
    renderToString(createElement(LumoAuthProvider, { domain: 'https://lumoauth.test', orgId: 'acme-corp', clientId: 'spa-1', redirectUri: 'https://app.example.com/auth/callback', crossTab: false, storage }, createElement(Probe)));
    globalThis.window = { location: { origin: 'https://app.example.com', replace: (u) => navigations.push(new URL(u)) } };
    try {
        for (let i = 0; i < times; i++) void ctx.signOut({ afterSignOutUrl: '/bye' });
        for (let i = 0; i < 800 && navigations.length < times; i++) await new Promise((r) => setTimeout(r, 5));
        return { requests, navigations, stored: await storage.get() };
    } finally {
        globalThis.fetch = realFetch;
        delete globalThis.window;
    }
}

const ok = async () => new Response('{}', { status: 200 });

test('the refresh token is revoked, also when the access token has run out', async () => {
    for (const tokens of [{}, { expiresAt: Date.now() - HOUR }]) {
        const { requests, navigations, stored } = await signOut(tokens, ok);
        assert.equal(requests.length, 1);
        const [{ url, body, init }] = requests;
        assert.equal(url, 'https://lumoauth.test/orgs/acme-corp/api/v1/oauth/revoke');
        assert.equal(body.get('token'), 'rt');
        assert.equal(body.get('token_type_hint'), 'refresh_token');
        assert.equal(body.get('client_id'), 'spa-1');
        assert.equal(new Headers(init.headers).get('authorization'), null, 'an expired access token cannot get it refused');
        assert.equal(init.keepalive, true);
        assert.equal(stored.refreshToken, null);
        assert.equal(navigations[0].pathname, '/orgs/acme-corp/api/v1/oauth/logout');
        assert.equal(navigations[0].searchParams.get('id_token_hint'), 'idt');
        assert.equal(navigations[0].searchParams.get('post_logout_redirect_uri'), 'https://app.example.com/bye');
    }
});

test('a revocation that is refused, fails or never answers does not stop the sign-out', async () => {
    const answers = [
        async () => new Response('{"error":"server_error"}', { status: 500 }),
        async () => { throw new TypeError('Failed to fetch'); },
        () => new Promise(() => {}),
    ];
    for (const answer of answers) {
        const { navigations, stored } = await signOut({}, answer);
        assert.equal(navigations.length, 1, 'the browser goes to the logout endpoint');
        assert.equal(stored.accessToken, null);
        assert.equal(stored.refreshToken, null);
    }
});

test('a second call (a double click) keeps the ID token hint', async () => {
    const { requests, navigations } = await signOut({}, ok, { times: 2 });
    assert.equal(requests.length, 1);
    assert.deepEqual(navigations.map((u) => u.searchParams.get('id_token_hint')), ['idt', 'idt']);
});
