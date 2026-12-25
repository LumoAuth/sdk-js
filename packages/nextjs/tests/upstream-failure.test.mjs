// What the caller of a Next.js application gets when LumoAuth gave no
// decision (sdk-contract/vectors/upstream-failure.json). This package asks
// LumoAuth at request time in three places: the renewal of a session's
// tokens (middleware and session route), the sign-in callback, and the key
// set of the bearer guard (bearer.test.mjs has that one). An outage is 503
// and the session stays; a refused refresh token ends the session; the
// callback never passes LumoAuth's status or words on.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { NextRequest } from 'next/server.js';
import { createRouteHandler } from './.build/route-handler.mjs';
import { lumoAuthMiddleware } from './.build/middleware.mjs';
import { renewServerSession } from './.build/refresh.mjs';
import { seal, unseal } from './.build/session-cookie.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/upstream-failure.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/upstream-failure.json'), 'utf8')) : { cases: [] };

const SECRET = 's'.repeat(64);
const WORDS = 'the words of LumoAuth';
const config = { orgId: 'acme-corp', clientId: 'client_abc', clientSecret: 'shh_client_secret', secret: SECRET };
const ctx = (action) => ({ params: Promise.resolve({ lumoauth: [action] }) });
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

let realFetch;
let upstream;
let calls;
let lines;

beforeEach((t) => {
    realFetch = globalThis.fetch;
    calls = [];
    lines = [];
    upstream = () => json({});
    globalThis.fetch = async (url, init) => {
        calls.push(String(url));
        return upstream(String(url), init);
    };
    t.mock.method(console, 'warn', (line) => lines.push(String(line)));
});
afterEach(() => {
    globalThis.fetch = realFetch;
});

/** The vector's upstream as an answer of the token endpoint. */
function answerOf(u) {
    return async (_url, init) => {
        if (u.network_error) throw new TypeError('fetch failed');
        if (u.timeout) throw new DOMException('The operation timed out', 'TimeoutError');
        const body = u.body === undefined ? { error: 'error_of_lumoauth', error_description: WORDS } : u.body;
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
            status: u.status,
            headers: { 'Content-Type': 'application/json', ...(u.headers ?? {}) },
        });
    };
}

const staleSession = (extra = {}) => ({
    accessToken: 'at-old',
    refreshToken: 'rt-secret',
    idToken: 'idt-secret',
    expiresAt: Date.now() - 1000,
    sessionExpiresAt: Date.now() + 86_400_000,
    ...extra,
});
const cookieOf = async (session) => `lumo_session=${await seal(session, SECRET)}`;

function assertNothingOfLumoAuth(text) {
    for (const secret of [WORDS, 'error_of_lumoauth', 'rt-secret', 'idt-secret', 'at-old', 'shh_client_secret']) {
        assert.ok(!text.includes(secret), `${secret} in ${text}`);
    }
}
function assertLoggedOnce(where) {
    assert.equal(lines.length, 1, lines.join(' | '));
    assert.ok(lines[0].startsWith(`[lumoauth] ${where}: answered `), lines[0]);
    for (const secret of ['rt-secret', 'idt-secret', 'at-old', 'shh_client_secret', 'the-code']) assert.ok(!lines[0].includes(secret), lines[0]);
}

// ── The renewal of a session's tokens ─────────────────────────────────

const outages = vector.cases.filter((c) => c.caller_status === 503);

for (const c of outages) {
    test(`session route, ${c.name}: 503, and the session stays`, { skip }, async () => {
        upstream = answerOf(c.upstream);
        const { GET } = createRouteHandler(config);
        const res = await GET(new Request('http://localhost:3000/api/auth/session', { headers: { cookie: await cookieOf(staleSession()) } }), ctx('session'));
        assert.equal(res.status, 503);
        const text = await res.text();
        assert.deepEqual(JSON.parse(text), { error: 'temporarily_unavailable' });
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('set-cookie'), null, 'the session cookie is not touched');
        assert.equal(res.headers.get('retry-after'), c.caller_headers?.['Retry-After'] ?? null);
        assertNothingOfLumoAuth(text);
        assertLoggedOnce('session renewal');
    });

    test(`middleware, ${c.name}: a protected route answers 503, another route renders, and the session stays`, { skip }, async () => {
        upstream = answerOf(c.upstream);
        const middleware = lumoAuthMiddleware({ ...config, protect: ['/dashboard/:path*'] });
        const cookie = await cookieOf(staleSession());

        const guarded = await middleware(new NextRequest('http://localhost:3000/dashboard/reports', { headers: { cookie } }));
        assert.equal(guarded.status, 503);
        const text = await guarded.text();
        assert.deepEqual(JSON.parse(text), { error: 'temporarily_unavailable' });
        assert.equal(guarded.headers.get('cache-control'), 'no-store');
        assert.equal(guarded.headers.get('location'), null, 'no redirect to sign-in: the person is still signed in');
        assert.equal(guarded.headers.get('set-cookie'), null, 'the session cookie is not deleted');
        assert.equal(guarded.headers.get('retry-after'), c.caller_headers?.['Retry-After'] ?? null);
        assertNothingOfLumoAuth(text);
        assertLoggedOnce('session renewal');

        const open = await middleware(new NextRequest('http://localhost:3000/pricing', { headers: { cookie } }));
        assert.equal(open.status, 200);
        assert.equal(open.headers.get('x-middleware-next'), '1');
        assert.equal(open.headers.get('set-cookie'), null);
    });
}

test('a refused refresh token ends the session: the session route reports none, and the middleware sends the person to sign-in', async () => {
    {
        upstream = () => json({ error: 'invalid_grant', error_description: WORDS }, 400);
        const cookie = await cookieOf(staleSession());
        const { GET } = createRouteHandler(config);
        const res = await GET(new Request('http://localhost:3000/api/auth/session', { headers: { cookie } }), ctx('session'));
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { accessToken: null, expiresAt: null });
        assert.match(res.headers.get('set-cookie'), /^lumo_session=;/);

        const middleware = lumoAuthMiddleware({ ...config, protect: ['/dashboard/:path*'] });
        const guarded = await middleware(new NextRequest('http://localhost:3000/dashboard', { headers: { cookie } }));
        assert.equal(guarded.status, 307);
        assert.equal(new URL(guarded.headers.get('location')).pathname, '/api/auth/login');
        assert.match(guarded.headers.get('set-cookie'), /lumo_session=;/);
    }
    assert.equal(lines.length, 0, 'a refusal is no failure of LumoAuth');
});

test('a refused client secret or an answer without a token is 502, and the session stays', async () => {
    for (const failure of [
        () => json({ error: 'invalid_client', error_description: WORDS }, 401),
        () => json({ error: 'unauthorized_client', error_description: WORDS }, 400),
        () => json({ error: 'not_found', error_description: WORDS }, 404),
        () => new Response('<html>', { status: 200 }),
        () => json({ token_type: 'Bearer', expires_in: 3600 }),
    ]) {
        upstream = failure;
        const cookie = await cookieOf(staleSession());
        const { GET } = createRouteHandler(config);
        const middleware = lumoAuthMiddleware({ ...config, protect: ['/dashboard/:path*'] });
        for (const ask of [
            () => GET(new Request('http://localhost:3000/api/auth/session', { headers: { cookie } }), ctx('session')),
            () => middleware(new NextRequest('http://localhost:3000/dashboard', { headers: { cookie } })),
        ]) {
            lines.length = 0;
            const res = await ask();
            assert.equal(res.status, 502);
            assert.equal(res.headers.get('set-cookie'), null);
            assert.equal(res.headers.get('location'), null);
            const text = await res.text();
            assert.deepEqual(JSON.parse(text), { error: 'server_error' });
            assertNothingOfLumoAuth(text);
            assertLoggedOnce('session renewal');
        }
    }
});

test('renewServerSession says which of the three things happened, and a later renewal works with the same session', async () => {
    const session = staleSession();
    // The function takes the resolved configuration, with the address of LumoAuth.
    const resolved = { domain: 'https://app.lumoauth.dev', ...config };
    upstream = () => json({ error: 'server_error' }, 500);
    const down = await renewServerSession(resolved,session);
    assert.deepEqual(Object.keys(down), ['failure']);
    assert.equal(down.failure.status, 503);

    upstream = () => json({ error: 'invalid_grant' }, 400);
    assert.deepEqual(await renewServerSession(resolved,session), { refused: true });
    assert.deepEqual(await renewServerSession(resolved,{ ...session, refreshToken: null }), { refused: true });

    upstream = () => json({ access_token: 'at-new', token_type: 'Bearer', expires_in: 3600 });
    const renewed = await renewServerSession(resolved,session);
    assert.equal(renewed.session.accessToken, 'at-new');
    assert.equal(renewed.session.refreshToken, 'rt-secret');
});

// ── The sign-in callback ──────────────────────────────────────────────

async function startSignIn(handler) {
    const res = await handler.GET(new Request('https://app.example.com/api/auth/login?return_to=/docs'), ctx('login'));
    const location = new URL(res.headers.get('location'));
    return { state: location.searchParams.get('state'), cookie: res.headers.get('set-cookie').split(';')[0] };
}

test('the sign-in callback ends with a fixed code, never with the status or the words of LumoAuth', async () => {
    const cases = [
        ['a refused code', () => json({ error: 'invalid_grant', error_description: WORDS }, 400), 'exchange_failed', false],
        ['a wrong client secret', () => json({ error: 'invalid_client', error_description: WORDS }, 401), 'exchange_failed', true],
        ['another refusal', () => json({ error: 'invalid_request', error_description: WORDS }, 400), 'exchange_failed', true],
        ['an answer that is not JSON', () => new Response('<html>', { status: 200 }), 'exchange_failed', true],
        ['an answer without a token', () => json({ token_type: 'Bearer' }), 'exchange_failed', true],
        ['an error of LumoAuth', () => json({ error: 'server_error', error_description: WORDS }, 500), 'temporarily_unavailable', true],
        ['a rate limit', () => json({ error: 'rate_limited' }, 429, { 'Retry-After': '9' }), 'temporarily_unavailable', true],
        ['no connection', () => { throw new TypeError('fetch failed'); }, 'temporarily_unavailable', true],
    ];
    for (const [name, tokenAnswer, code, logged] of cases) {
        lines.length = 0;
        const handler = createRouteHandler(config);
        const { state, cookie } = await startSignIn(handler);
        upstream = tokenAnswer;
        const res = await handler.GET(new Request(`https://app.example.com/api/auth/callback?code=the-code&state=${state}`, { headers: { cookie } }), ctx('callback'));
        assert.equal(res.status, 302, name);
        assert.equal(res.headers.get('location'), `https://app.example.com/?sign_in_error=${code}`, name);
        assert.doesNotMatch(res.headers.get('set-cookie') ?? '', /lumo_session=[^;]/, name);
        assertNothingOfLumoAuth(`${res.headers.get('location')} ${await res.text()}`);
        if (logged) assertLoggedOnce('sign-in callback');
        else assert.equal(lines.length, 0, name);
    }
});

test('a session cookie is what the session route reads: an outage leaves it readable', async () => {
    // The same cookie signs the person in again as soon as LumoAuth answers.
    const cookie = await cookieOf(staleSession());
    upstream = () => { throw new TypeError('fetch failed'); };
    const { GET } = createRouteHandler(config);
    assert.equal((await GET(new Request('http://localhost:3000/api/auth/session', { headers: { cookie } }), ctx('session'))).status, 503);
    upstream = () => json({ access_token: 'at-new', token_type: 'Bearer', expires_in: 3600 });
    const res = await GET(new Request('http://localhost:3000/api/auth/session', { headers: { cookie } }), ctx('session'));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).accessToken, 'at-new');
    const sealed = res.headers.get('set-cookie').split(';')[0].slice('lumo_session='.length);
    assert.equal((await unseal(sealed, SECRET)).refreshToken, 'rt-secret');
});
