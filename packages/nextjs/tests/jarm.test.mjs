// `responseMode: 'jwt'` (JARM) in createRouteHandler(): the login asks for a
// signed response, the sealed PKCE cookie remembers it, and the callback
// accepts only a verified `response`. A plain code, a forged or a
// mismatched response ends with a fixed error code and without a session.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createRouteHandler } from './.build/route-handler.mjs';
import { resolveConfig } from './.build/config.mjs';
import { signJws } from '@lumoauth/shared';

const ISSUER = 'https://app.lumoauth.dev/orgs/acme-corp/api/v1';
const signing = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PUBLIC = { ...signing.publicKey.export({ format: 'jwk' }), kid: 'org-key', alg: 'ES256' };
const PRIVATE = signing.privateKey.export({ format: 'jwk' });
const ENV_KEYS = ['NEXT_PUBLIC_LUMOAUTH_DOMAIN', 'NEXT_PUBLIC_LUMOAUTH_ORG_ID', 'NEXT_PUBLIC_LUMOAUTH_CLIENT_ID', 'LUMOAUTH_SECRET', 'LUMOAUTH_CLIENT_SECRET', 'NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN'];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let saved;
let realFetch;
let calls;

beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.NEXT_PUBLIC_LUMOAUTH_ORG_ID = 'acme-corp';
    process.env.NEXT_PUBLIC_LUMOAUTH_CLIENT_ID = 'client_abc';
    process.env.LUMOAUTH_SECRET = 's'.repeat(64);
    realFetch = globalThis.fetch;
    calls = [];
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        calls.push({ url: u, body: init?.body ? new URLSearchParams(String(init.body)) : undefined });
        if (u.endsWith('/.well-known/openid-configuration')) return json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
        if (u.endsWith('/.well-known/jwks.json')) return json({ keys: [PUBLIC] });
        if (u.endsWith('/oauth/token')) return json({ access_token: 'at', token_type: 'Bearer', expires_in: 3600 });
        return json({}, 404);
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
const now = () => Math.floor(Date.now() / 1000);
const response = (claims, key = PRIVATE) => signJws({ kid: 'org-key' }, { iss: ISSUER, aud: 'client_abc', exp: now() + 600, ...claims }, key, 'ES256');

async function login(handler) {
    const res = await handler.GET(new Request('https://app.example.com/api/auth/login?return_to=/docs'), ctx('login'));
    const location = new URL(res.headers.get('location'));
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return { location, cookie };
}
const callback = (handler, query, cookie) =>
    handler.GET(new Request(`https://app.example.com/api/auth/callback?${query}`, { headers: { cookie } }), ctx('callback'));

test('a verified signed response signs the user in', async () => {
    const handler = createRouteHandler({ responseMode: 'jwt' });
    const { location, cookie } = await login(handler);
    assert.equal(location.searchParams.get('response_mode'), 'jwt');
    const res = await callback(handler, `response=${await response({ code: 'code-1', state: location.searchParams.get('state') })}`, cookie);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://app.example.com/docs');
    assert.match(res.headers.get('set-cookie'), /lumo_session=/);
    assert.equal(calls.find((c) => c.url.endsWith('/oauth/token')).body.get('code'), 'code-1');
});

test('a plain code, a forged response and another state end without a session', async () => {
    const handler = createRouteHandler({ responseMode: 'query.jwt' });
    const { location, cookie } = await login(handler);
    assert.equal(location.searchParams.get('response_mode'), 'query.jwt');
    const state = location.searchParams.get('state');
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
    for (const [query, code] of [
        [`code=code-1&state=${state}`, 'invalid_response'],
        [`error=access_denied&state=${state}`, 'invalid_response'],
        [`response=${await response({ code: 'c', state }, other)}`, 'invalid_response'],
        [`response=${await response({ code: 'c', state: 'other' })}`, 'invalid_state'],
        [`response=${await response({ error: 'access_denied', state })}`, 'access_denied'],
    ]) {
        const res = await callback(handler, query, cookie);
        assert.equal(res.status, 302, query);
        assert.equal(res.headers.get('location'), `https://app.example.com/?sign_in_error=${code}`, query);
        assert.doesNotMatch(res.headers.get('set-cookie') ?? '', /lumo_session=[^;]/, query);
    }
    assert.equal(calls.some((c) => c.url.endsWith('/oauth/token')), false, 'no code was exchanged');
});

test('responseMode accepts query, jwt and query.jwt only', () => {
    for (const mode of ['form_post.jwt', 'fragment.jwt', 'fragment', 'x']) {
        assert.throws(() => resolveConfig({ responseMode: mode }), /responseMode/, mode);
    }
    assert.equal(resolveConfig({}).responseMode, 'query');
});
