// afterSignInUrl / afterSignUpUrl of one sign-in: kept in the tab, returned
// by the callback, and only ever an address of this app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { memoryStorageAdapter } from '@lumoauth/client';
import { LumoAuthProvider, useLumoAuthContext } from './.build/provider.mjs';
import { sanitizeRedirectUrl } from './.build/url.mjs';

const ORIGIN = 'https://app.example.com';

function renderContext(props = {}) {
    let ctx;
    function Probe() { ctx = useLumoAuthContext(); return null; }
    renderToString(createElement(LumoAuthProvider, { domain: 'https://lumoauth.test', orgId: 'acme-corp', clientId: 'spa-1', redirectUri: `${ORIGIN}/auth/callback`, crossTab: false, storage: memoryStorageAdapter(), ...props }, createElement(Probe)));
    return ctx;
}

/** Start a sign-in with `start`, come back with a code, and return what handleCallback() says. */
async function roundTrip(start, { props, tamper } = {}) {
    const store = new Map();
    const realFetch = globalThis.fetch;
    globalThis.sessionStorage = { setItem: (k, v) => store.set(k, String(v)), getItem: (k) => store.get(k) ?? null, removeItem: (k) => store.delete(k) };
    globalThis.window = { location: { origin: ORIGIN, search: '' } };
    globalThis.fetch = async (url) => Response.json(String(url).includes('/oauth/token')
        ? { access_token: 'at', token_type: 'Bearer', expires_in: 3600 }
        : { sub: 'u-1', email: 'ada@example.com' });
    // After the fetch is in place: the SDK takes the one that it finds then.
    const ctx = renderContext(props);
    try {
        start(ctx);
        for (let i = 0; i < 100 && !globalThis.window.location.href; i++) await new Promise((r) => setTimeout(r, 5));
        const authorize = new URL(globalThis.window.location.href);
        tamper?.(store);
        globalThis.window.location.search = `?code=c&state=${authorize.searchParams.get('state')}`;
        const result = await ctx.handleCallback();
        assert.equal(store.size, 0, 'nothing of the sign-in stays in the tab');
        return { authorize, result };
    } finally {
        globalThis.fetch = realFetch;
        delete globalThis.window;
        delete globalThis.sessionStorage;
    }
}

test('a sign-in with afterSignInUrl gets it back from the callback, and LumoAuth does not see it', async () => {
    for (const start of [
        (ctx) => ctx.signInWithRedirect({ afterSignInUrl: '/reports?tab=2' }),
        (ctx) => ctx.signInWithSocial('google', { afterSignInUrl: '/reports?tab=2' }),
    ]) {
        const { authorize, result } = await roundTrip(start);
        assert.deepEqual(result, { afterSignInUrl: '/reports?tab=2' });
        assert.doesNotMatch(authorize.href, /reports/);
    }
});

test('a sign-in without one leaves the choice to the callback page', async () => {
    const { result } = await roundTrip((ctx) => ctx.signInWithRedirect(), { props: { afterSignInUrl: '/dashboard' } });
    assert.deepEqual(result, {});
});

test('signUp: the page of the call, else the afterSignUpUrl of the provider', async () => {
    const empty = { email: '', password: '' };
    const props = { afterSignUpUrl: '/welcome' };
    assert.deepEqual((await roundTrip((ctx) => ctx.signUp(empty, { afterSignUpUrl: '/onboarding' }), { props })).result, { afterSignInUrl: '/onboarding' });
    const { authorize, result } = await roundTrip((ctx) => ctx.signUp(empty), { props });
    assert.deepEqual(result, { afterSignInUrl: '/welcome' });
    assert.equal(authorize.searchParams.get('prompt'), 'create');
});

test('an address of another origin is never used, also when a script wrote it into the storage', async () => {
    for (const url of ['https://evil.example/x', '//evil.example', '/\\evil.example', '/\t/evil.example', 'javascript:alert(1)']) {
        assert.deepEqual((await roundTrip((ctx) => ctx.signInWithRedirect({ afterSignInUrl: url }))).result, {}, url);
        const { result } = await roundTrip((ctx) => ctx.signInWithRedirect({ afterSignInUrl: '/ok' }), {
            tamper: (store) => { for (const [k, v] of store) if (v === '/ok') store.set(k, url); },
        });
        assert.deepEqual(result, {}, `${url} from the storage`);
    }
});

test('sanitizeRedirectUrl reads a backslash as the browser does', () => {
    globalThis.window = { location: { origin: ORIGIN } };
    try {
        assert.equal(sanitizeRedirectUrl('/\\evil.example'), '/');
        assert.equal(sanitizeRedirectUrl('/a?b=1#c'), '/a?b=1#c');
        assert.equal(sanitizeRedirectUrl(`${ORIGIN}/a`), `${ORIGIN}/a`);
    } finally {
        delete globalThis.window;
    }
});
