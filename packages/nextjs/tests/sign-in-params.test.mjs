// The login and callback routes: the reason of a failed sign-in as a fixed
// code, and the authorization request parameters that the app and its links set.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRouteHandler } from './.build/route-handler.mjs';
import { resolveConfig } from './.build/config.mjs';
import { seal } from './.build/session-cookie.mjs';

const SECRET = 's'.repeat(64);
const APP = 'https://app.example.com';
const config = { orgId: 'acme-corp', clientId: 'client_abc', secret: SECRET, domain: 'https://lumoauth.test' };
const ctx = (action) => ({ params: Promise.resolve({ lumoauth: [action] }) });

let realFetch;
let tokenStatus;
beforeEach(() => {
    realFetch = globalThis.fetch;
    tokenStatus = 200;
    globalThis.fetch = async () => Response.json(tokenStatus === 200
        ? { access_token: 'at', token_type: 'Bearer', expires_in: 3600 }
        : { error: 'invalid_grant' }, { status: tokenStatus });
});
afterEach(() => { globalThis.fetch = realFetch; });

async function login(handler, query = '', headers = {}) {
    const res = await handler.GET(new Request(`${APP}/api/auth/login${query}`, { headers }), ctx('login'));
    return { params: new URL(res.headers.get('location')).searchParams, cookie: res.headers.get('set-cookie').split(';')[0] };
}
const callback = async (handler, query, cookie = '') => {
    const res = await handler.GET(new Request(`${APP}/api/auth/callback?${query}`, { headers: { cookie } }), ctx('callback'));
    return { location: res.headers.get('location'), cookies: res.headers.get('set-cookie') ?? '' };
};

// ── The reason of a failed sign-in ────────────────────────────────────

test('a declined consent goes to signInErrorUrl with access_denied, and an existing session stays', async () => {
    const handler = createRouteHandler({ ...config, signInErrorUrl: '/sign-in-error?from=app', afterSignOutUrl: '/goodbye' });
    const { params, cookie } = await login(handler);
    const { location, cookies } = await callback(handler, `error=access_denied&error_description=You+said+no&state=${params.get('state')}`, cookie);
    assert.equal(location, `${APP}/sign-in-error?from=app&sign_in_error=access_denied`);
    assert.doesNotMatch(cookies, /lumo_session/, 'the session cookie is not touched');
});

test('without signInErrorUrl the code goes to afterSignOutUrl', async () => {
    const handler = createRouteHandler({ ...config, afterSignOutUrl: '/welcome' });
    const { params, cookie } = await login(handler);
    assert.equal((await callback(handler, `error=access_denied&state=${params.get('state')}`, cookie)).location, `${APP}/welcome?sign_in_error=access_denied`);
});

test('text of the URL is never passed on', async () => {
    const handler = createRouteHandler(config);
    const { params, cookie } = await login(handler);
    const state = params.get('state');
    for (const error of ['<script>alert(1)</script>', 'Call+0800+123', 'server_error', 'constructor']) {
        assert.equal((await callback(handler, `error=${error}&error_description=${error}&state=${state}`, cookie)).location, `${APP}/?sign_in_error=sign_in_failed`);
    }
});

test('the other reasons: expired, another sign-in, a refused code', async () => {
    const handler = createRouteHandler(config);
    const { params, cookie } = await login(handler);
    const state = params.get('state');
    assert.match((await callback(handler, `code=c&state=${state}`)).location, /\?sign_in_error=sign_in_expired$/);
    assert.match((await callback(handler, 'code=c&state=other', cookie)).location, /=invalid_state$/);
    assert.match((await callback(handler, 'error=access_denied&state=other', cookie)).location, /=invalid_state$/, 'an error counts only for this sign-in');
    assert.match((await callback(handler, `state=${state}`, cookie)).location, /=sign_in_failed$/);
    tokenStatus = 400;
    assert.match((await callback(handler, `code=c&state=${state}`, cookie)).location, /=exchange_failed$/);
});

test('the callback loaded again after a good sign-in goes to the app', async () => {
    const handler = createRouteHandler({ ...config, afterSignInUrl: '/dashboard', signInErrorUrl: '/oops' });
    const session = { accessToken: 'at', refreshToken: null, idToken: null, expiresAt: Date.now() + 3600_000, sessionExpiresAt: Date.now() + 86_400_000 };
    assert.equal((await callback(handler, 'code=c&state=s', `lumo_session=${await seal(session, SECRET)}`)).location, `${APP}/dashboard`);
});

test('signInErrorUrl must be a path of the app', () => {
    for (const bad of ['https://evil.example/x', '//evil.example', '/\\evil.example', 'oops']) {
        assert.throws(() => resolveConfig({ ...config, signInErrorUrl: bad }), /signInErrorUrl/, bad);
    }
});

// ── Parameters of the authorization request ───────────────────────────

test('authorizationParams: an object, or a function of the request', async () => {
    const fixed = createRouteHandler({ ...config, authorizationParams: { organization: 'globex', acr_values: 'urn:lumoauth:acr:mfa', max_age: 0 } });
    const { params } = await login(fixed);
    assert.deepEqual([params.get('organization'), params.get('acr_values'), params.get('max_age')], ['globex', 'urn:lumoauth:acr:mfa', '0']);

    const perRequest = createRouteHandler({
        ...config,
        authorizationParams: async (request) => ({ login_hint: new URL(request.url).searchParams.get('email') ?? undefined, prompt: 'login' }),
    });
    const second = (await login(perRequest, '?email=ada@example.com')).params;
    assert.equal(second.get('login_hint'), 'ada@example.com');
    assert.equal(second.get('prompt'), 'login');
    assert.equal((await login(perRequest)).params.has('login_hint'), false);
});

test('authorizationParams and allowedLoginParams refuse every other name', async () => {
    for (const name of ['state', 'redirect_uri', 'code_challenge', 'client_id', 'scope', 'response_mode', 'nonce', 'request_uri']) {
        assert.throws(() => resolveConfig({ ...config, authorizationParams: { [name]: 'x' } }), new RegExp(name));
        assert.throws(() => resolveConfig({ ...config, allowedLoginParams: [name] }), new RegExp(name));
        await assert.rejects(login(createRouteHandler({ ...config, authorizationParams: () => ({ [name]: 'x' }) })), new RegExp(name));
    }
});

test('a login link sets nothing unless the app allows it', async () => {
    const query = '?login_hint=ada@example.com&prompt=login&organization=globex&acr_values=low&redirect_uri=https://evil.example';
    const headers = { 'sec-fetch-site': 'same-origin' };
    const closed = (await login(createRouteHandler(config), query, headers)).params;
    for (const name of ['login_hint', 'prompt', 'organization', 'acr_values']) assert.equal(closed.has(name), false, name);
    const open = (await login(createRouteHandler({ ...config, allowedLoginParams: ['login_hint', 'prompt'] }), query, headers)).params;
    assert.equal(open.get('login_hint'), 'ada@example.com');
    assert.equal(open.get('prompt'), 'login');
    assert.equal(open.has('organization'), false);
    assert.equal(open.get('redirect_uri'), `${APP}/api/auth/callback`);
});

test('a link cannot lower acr_values', async () => {
    const allowed = { ...config, allowedLoginParams: ['acr_values'] };
    const query = '?acr_values=urn:lumoauth:acr:pwd';
    // Set by the app: no link changes it, wherever it is.
    const fixed = createRouteHandler({ ...allowed, authorizationParams: { acr_values: 'urn:lumoauth:acr:mfa' } });
    assert.equal((await login(fixed, query, { 'sec-fetch-site': 'same-origin' })).params.get('acr_values'), 'urn:lumoauth:acr:mfa');
    // Not set by the app: only a page of the app may ask. Without the
    // parameter LumoAuth uses the application's default level.
    const open = createRouteHandler(allowed);
    for (const headers of [{}, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }]) {
        assert.equal((await login(open, query, headers)).params.has('acr_values'), false, JSON.stringify(headers));
    }
    assert.equal((await login(open, query, { 'sec-fetch-site': 'same-origin' })).params.get('acr_values'), 'urn:lumoauth:acr:pwd');
});
