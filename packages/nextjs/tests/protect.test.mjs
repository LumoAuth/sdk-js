// lumoAuthMiddleware({ protect }): a pattern either works or stops the start
// of the application, and an answer that touches the session cookie is never
// kept by a cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { LumoAuthConfigError } from '@lumoauth/shared';
import { lumoAuthMiddleware } from './.build/middleware.mjs';
import { seal, unseal } from './.build/session-cookie.mjs';

const { NextRequest } = createRequire(import.meta.url)('next/server');
const SECRET = 's'.repeat(64);
const config = { domain: 'https://app.lumoauth.dev', orgId: 'acme-corp', clientId: 'client_abc', secret: SECRET };

const visit = (middleware, path, { origin = 'http://localhost:3000', cookie } = {}) =>
    middleware(new NextRequest(`${origin}${path}`, { headers: cookie ? { cookie } : {} }));
const isOpen = (res) => res.headers.get('x-middleware-next') === '1';

test('the parameters of a pattern match path segments', async () => {
    const cases = [
        ['/users/:id/settings', ['/users/5/settings', '/users/john.doe/settings', '/users/5/settings/'], ['/users/settings', '/users/5/6/settings', '/users/5']],
        ['/docs/:slug*', ['/docs', '/docs/a', '/docs/a/b.pdf'], ['/docsx', '/doc']],
        ['/docs/:slug+', ['/docs/a', '/docs/a/b'], ['/docs']],
        ['/docs/:slug?', ['/docs', '/docs/a'], ['/docs/a/b']],
        ['/dashboard/:path*', ['/dashboard', '/dashboard/a', '/dash%62oard/a'], ['/dashboards']],
        ['/files/report-:id', ['/files/report-7'], ['/files/7']],
        ['/admin/*', ['/admin/a', '/admin/a/b'], ['/administrator']],
        ['/a.b', ['/a.b'], ['/axb']],
        ['/', ['/'], ['/a']],
        ['*', ['/', '/a/b'], []],
    ];
    for (const [pattern, closed, open] of cases) {
        const middleware = lumoAuthMiddleware({ ...config, protect: [pattern] });
        for (const path of closed) assert.equal(isOpen(await visit(middleware, path)), false, `${pattern} protects ${path}`);
        for (const path of open) assert.equal(isOpen(await visit(middleware, path)), true, `${pattern} leaves ${path}`);
    }
});

test('a pattern that can match no path is refused when the middleware is created', () => {
    for (const pattern of ['dashboard', '', '/docs/(.*)', '/docs/{:id}', '/docs/:', '/docs/[id]', '/a//b', '/x?y=1', undefined, 7]) {
        assert.throws(() => lumoAuthMiddleware({ ...config, protect: [pattern] }), LumoAuthConfigError, String(pattern));
    }
    assert.throws(() => lumoAuthMiddleware({ ...config, protect: '/dashboard' }), LumoAuthConfigError);
});

test('a regular expression with the g or y flag protects every request', async () => {
    for (const expression of [/^\/rx/g, /\/rx/y]) {
        const middleware = lumoAuthMiddleware({ ...config, protect: [expression] });
        for (let i = 0; i < 4; i++) assert.equal(isOpen(await visit(middleware, '/rx')), false, `${expression} ${i}`);
    }
});

function assertNotCached(res) {
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('cdn-cache-control'), 'no-store');
}
const session = (extra = {}) => ({ accessToken: 'at-0', refreshToken: 'rt-0', idToken: 'idt', expiresAt: Date.now() - 1000, sessionExpiresAt: Date.now() + 86_400_000, ...extra });
async function withTokenAnswer(answer, run) {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => answer();
    try { return await run(); } finally { globalThis.fetch = realFetch; }
}

test('an answer that renews, deletes or needs the session cookie is not cached', async () => {
    const middleware = lumoAuthMiddleware({ ...config, protect: ['/dashboard'] });
    const cookie = `lumo_session=${await seal(session(), SECRET)}`;
    await withTokenAnswer(() => Response.json({ access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer', expires_in: 3600 }), async () => {
        const res = await visit(middleware, '/pricing', { cookie });
        assert.ok(res.headers.getSetCookie().some((c) => c.startsWith('lumo_session=')));
        assertNotCached(res);
    });
    await withTokenAnswer(() => Response.json({ error: 'invalid_grant' }, { status: 400 }), async () => assertNotCached(await visit(middleware, '/pricing', { cookie })));
    assertNotCached(await visit(middleware, '/pricing', { cookie: 'lumo_session=broken' }));
    assertNotCached(await visit(middleware, '/dashboard'));
    assert.equal((await visit(middleware, '/pricing')).headers.get('cache-control'), null, 'a public page without a session keeps its own headers');
});

test('on https the session moves to the __Host- cookie at the next renewal', async () => {
    const middleware = lumoAuthMiddleware({ ...config, protect: ['/dashboard'] });
    const origin = 'https://app.example.com';
    const old = `lumo_session=${await seal(session(), SECRET)}`;
    const res = await withTokenAnswer(
        () => Response.json({ access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer', expires_in: 3600 }),
        () => visit(middleware, '/dashboard', { origin, cookie: old }),
    );
    assert.equal(isOpen(res), true, 'a session of the earlier version stays');
    const cookies = res.headers.getSetCookie();
    const renewed = cookies.find((c) => c.startsWith('__Host-lumo_session='));
    assert.match(renewed, /; Path=\//i);
    assert.match(renewed, /; Secure/i);
    assert.doesNotMatch(renewed, /Domain=/i);
    assert.ok(cookies.some((c) => c.startsWith('lumo_session=;')), 'the old cookie is deleted');
    const value = renewed.split(';')[0].split('=').slice(1).join('=');
    assert.equal((await unseal(value, SECRET)).accessToken, 'at-1');

    // A session of this version under the plain name was not put there by the app.
    const planted = await visit(middleware, '/dashboard', { origin, cookie: `lumo_session=${value}` });
    assert.equal(isOpen(planted), false);
    assert.equal(isOpen(await visit(middleware, '/dashboard', { origin, cookie: `__Host-lumo_session=${value}` })), true);
});
