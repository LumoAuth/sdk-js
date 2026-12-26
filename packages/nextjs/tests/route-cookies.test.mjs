// The cookies and redirects of the route handler: names with the __Host-
// prefix on https, a `return_to` that cannot break the redirect, a sign-out
// that revokes the renewed token, and one DPoP signer per key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouteHandler } from './.build/route-handler.mjs';
import { dpopOf } from './.build/client-auth.mjs';
import { seal, unseal } from './.build/session-cookie.mjs';

const SECRET = 's'.repeat(64);
const config = { domain: 'https://app.lumoauth.dev', orgId: 'acme-corp', clientId: 'client_abc', secret: SECRET };
const ctx = (action) => ({ params: Promise.resolve({ lumoauth: [action] }) });
const APP = 'https://app.example.com';

const forms = [];
globalThis.fetch = async (url, init) => {
    forms.push({ url: String(url), form: new URLSearchParams(String(init?.body ?? '')) });
    if (String(url).endsWith('/oauth/token')) return Response.json({ access_token: 'at-1', refresh_token: 'rt-1', id_token: 'idt', token_type: 'Bearer', expires_in: 3600 });
    return Response.json({ sub: 'u-1' });
};
const cookieOf = (res, name) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0].slice(name.length + 1);

async function signIn(returnTo) {
    const handler = createRouteHandler(config);
    const start = await handler.GET(new Request(`${APP}/api/auth/login${returnTo === undefined ? '' : `?return_to=${encodeURIComponent(returnTo)}`}`), ctx('login'));
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const pkce = cookieOf(start, '__Host-lumo_pkce');
    const callback = await handler.GET(new Request(`${APP}/api/auth/callback?code=c&state=${state}`, { headers: { cookie: `__Host-lumo_pkce=${pkce}` } }), ctx('callback'));
    return { handler, start, callback, state, pkce };
}

test('on https both cookies have the __Host- prefix, and the redirects are not cached', async () => {
    const { handler, start, callback, state, pkce } = await signIn();
    assert.ok(pkce);
    assert.ok(cookieOf(callback, '__Host-lumo_session'));
    for (const res of [start, callback]) assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const planted = await handler.GET(new Request(`${APP}/api/auth/callback?code=c&state=${state}`, { headers: { cookie: `lumo_pkce=${pkce}` } }), ctx('callback'));
    assert.equal(cookieOf(planted, '__Host-lumo_session'), undefined, 'a sign-in under the plain name is not continued');
});

test('a return_to with a line break or a character outside ASCII does not stop the sign-in', async () => {
    for (const [value, expected] of [
        ['/a\r\nX-Other: 1', '/'],
        ['/\t/evil.example', '/'],
        ['/\\evil.example', '/'],
        ['//evil.example', '/'],
        ['/.//evil.example', '/'],
        ['/caf\u00e9?q=\u20ac#x', '/caf%C3%A9?q=%E2%82%AC#x'],
        ['/ledger?a=1', '/ledger?a=1'],
    ]) {
        const { callback } = await signIn(value);
        assert.equal(callback.headers.get('location'), APP + expected, JSON.stringify(value));
        assert.ok(cookieOf(callback, '__Host-lumo_session'));
    }
});

test('sign-out revokes the token that the middleware renewed for this request, and deletes both cookies', async () => {
    const base = { accessToken: 'a', idToken: 'idt', expiresAt: Date.now() - 1, sessionExpiresAt: Date.now() + 86_400_000 };
    const handler = createRouteHandler(config);
    forms.length = 0;
    const res = await handler.GET(new Request(`${APP}/api/auth/logout`, {
        headers: {
            'sec-fetch-site': 'same-origin',
            cookie: `lumo_session=${await seal({ ...base, refreshToken: 'rt-old' }, SECRET)}`,
            'x-lumo-session': await seal({ ...base, refreshToken: 'rt-new' }, SECRET),
        },
    }), ctx('logout'));
    assert.deepEqual(forms.filter((f) => f.url.endsWith('/oauth/revoke')).map((f) => f.form.get('token')), ['rt-new']);
    const cleared = res.headers.getSetCookie();
    for (const name of ['__Host-lumo_session', 'lumo_session']) assert.ok(cleared.some((c) => c.startsWith(`${name}=;`) && /Max-Age=0/.test(c) && /Secure/.test(c)), name);
});

test('a session of the earlier cookie name still signs in on https', async () => {
    const session = { accessToken: 'at-old', refreshToken: 'rt', idToken: null, expiresAt: Date.now() + 3600_000, sessionExpiresAt: Date.now() + 86_400_000 };
    const res = await createRouteHandler(config).GET(new Request(`${APP}/api/auth/session`, { headers: { cookie: `lumo_session=${await seal(session, SECRET)}` } }), ctx('session'));
    assert.equal((await res.json()).accessToken, 'at-old');
    assert.equal(await unseal('x', SECRET), null);
});

test('two configurations with different DPoP keys do not share a signer', async () => {
    const pair = () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = async () => crypto.subtle.exportKey('jwk', (await pair()).privateKey);
    const [a, b] = [await jwk(), await jwk()];
    assert.notEqual(await dpopOf({ dpopPrivateKey: a }), await dpopOf({ dpopPrivateKey: b }));
    assert.equal(await dpopOf({ dpopPrivateKey: a }), await dpopOf({ dpopPrivateKey: { ...a } }));
    // Keys of the runtime have no JSON form: `{}` for each of them.
    const [c, d] = [(await pair()).privateKey, (await pair()).privateKey];
    const signerOf = (key) => dpopOf({ dpopPrivateKey: key }).catch((error) => error);
    assert.notEqual(await signerOf(c), await signerOf(d));
});
