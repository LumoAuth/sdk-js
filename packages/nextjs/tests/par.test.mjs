// `usePar` (RFC 9126) in createRouteHandler(): GET /api/auth/login pushes
// the authorization request with the client secret (or client_id only for a
// public client) and redirects with only client_id and request_uri. The
// sealed PKCE cookie is set as without PAR. Off by default.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRouteHandler } from './.build/route-handler.mjs';

const REQUEST_URI = 'urn:ietf:params:oauth:request_uri:next-1';
const ENV_KEYS = ['NEXT_PUBLIC_LUMOAUTH_DOMAIN', 'NEXT_PUBLIC_LUMOAUTH_ORG_ID', 'NEXT_PUBLIC_LUMOAUTH_CLIENT_ID', 'LUMOAUTH_SECRET', 'LUMOAUTH_CLIENT_SECRET', 'NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN'];
let saved;
let realFetch;
let calls;
let answer;

beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.NEXT_PUBLIC_LUMOAUTH_ORG_ID = 'acme-corp';
    process.env.NEXT_PUBLIC_LUMOAUTH_CLIENT_ID = 'client_abc';
    process.env.LUMOAUTH_SECRET = 's'.repeat(64);
    realFetch = globalThis.fetch;
    calls = [];
    answer = { status: 201, body: { request_uri: REQUEST_URI, expires_in: 600 } };
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), headers: init?.headers ?? {}, body: new URLSearchParams(String(init?.body ?? '')) });
        return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json' } });
    };
});

afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
    }
});

const ctx = (action) => ({ params: Promise.resolve({ lumoauth: [action] }) });
const login = (handler) => handler.GET(new Request('https://app.example.com/api/auth/login?return_to=/docs'), ctx('login'));

test('usePar pushes with the client secret and redirects with request_uri only', async () => {
    process.env.LUMOAUTH_CLIENT_SECRET = 'app-secret';
    const res = await login(createRouteHandler({ usePar: true }));
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get('location'));
    assert.equal(`${location.origin}${location.pathname}`, 'https://app.lumoauth.dev/orgs/acme-corp/api/v1/oauth/authorize');
    assert.deepEqual(Object.fromEntries(location.searchParams), { client_id: 'client_abc', request_uri: REQUEST_URI });
    assert.match(res.headers.get('set-cookie') ?? '', /lumo_pkce=/, 'the PKCE state is sealed as without PAR');

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://app.lumoauth.dev/orgs/acme-corp/api/v1/oauth/par');
    assert.equal(calls[0].body.get('client_id'), 'client_abc');
    assert.equal(calls[0].body.get('client_secret'), 'app-secret');
    assert.equal(calls[0].body.get('redirect_uri'), 'https://app.example.com/api/auth/callback');
    assert.equal(calls[0].body.get('code_challenge_method'), 'S256');
    assert.ok(calls[0].body.get('state'));
});

test('usePar for a public client sends client_id only', async () => {
    await login(createRouteHandler({ usePar: true }));
    assert.equal(calls[0].body.get('client_id'), 'client_abc');
    assert.equal(calls[0].body.has('client_secret'), false);
});

test('a refused push starts no sign-in: the visitor gets 502, not the 401 of LumoAuth, and no cookie is set', async (t) => {
    const lines = [];
    t.mock.method(console, 'warn', (line) => lines.push(line));
    answer = { status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed' } };
    const res = await login(createRouteHandler({ usePar: true, clientSecret: 'wrong' }));
    // The application's client secret is wrong: the visitor cannot repair that.
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: 'server_error' });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('location'), null);
    // The reason is in the log once, without the secret.
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[lumoauth\] sign-in: answered 502 server_error\. LumoAuthAuthenticationError/);
    assert.ok(!lines[0].includes('wrong'));

    // LumoAuth out of reach: 503.
    answer = { status: 503, body: { error: 'server_error' } };
    const down = await login(createRouteHandler({ usePar: true, clientSecret: 's' }));
    assert.equal(down.status, 503);
    assert.deepEqual(await down.json(), { error: 'temporarily_unavailable' });
});

test('without usePar the authorization URL carries the parameters and nothing is pushed', async () => {
    const res = await login(createRouteHandler());
    const location = new URL(res.headers.get('location'));
    assert.deepEqual([...location.searchParams.keys()], ['response_type', 'client_id', 'redirect_uri', 'scope', 'code_challenge', 'code_challenge_method', 'state']);
    assert.equal(calls.length, 0);
});
