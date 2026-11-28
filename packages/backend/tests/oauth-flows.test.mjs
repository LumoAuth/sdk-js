// lumo.auth of @lumoauth/backend for a confidential application: the device
// grant and PAR authenticate with the configured client secret unless a call
// names another client authentication.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    LumoAuthBackend,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthAuthenticationError,
    LumoAuthConfigError,
    LumoAuthPermissionDeniedError,
} from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** A backend whose fetch answers from a list (the last answer repeats). */
export function backend(answers = [], config = {}) {
    const calls = [];
    const lumo = new LumoAuthBackend({
        baseUrl: BASE,
        secretKey: 'lmk_test',
        orgId: 'acme',
        clientId: 'client_app',
        clientSecret: 'app-secret',
        fetch: async (url, init) => {
            const raw = init.body === undefined ? undefined : String(init.body);
            calls.push({ url: String(url), method: init.method, headers: init.headers ?? {}, raw, body: new URLSearchParams(raw ?? '') });
            const next = answers[Math.min(calls.length - 1, answers.length - 1)];
            // A clone: the last answer may be handed out more than once.
            return typeof next === 'function' ? next() : next?.clone() ?? json(200, {});
        },
        ...config,
    });
    return { lumo, calls };
}

export function clock() {
    let t = 1_700_000_000_000;
    const sleeps = [];
    return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}

const START = { device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri: `${BASE}/orgs/acme/api/v1/oauth/device`, expires_in: 600, interval: 5 };

test('device flow: the configured client secret authenticates the start and every poll', async () => {
    const c = clock();
    const { lumo, calls } = backend([json(200, START), json(400, { error: 'authorization_pending' }), json(200, { access_token: 'at', token_type: 'Bearer', expires_in: 60 })]);
    const start = await lumo.auth.deviceAuthorization({ scope: 'openid' });
    await lumo.auth.pollDeviceToken(start.deviceCode, { ...start, now: c.now, sleep: c.sleep });
    assert.equal(calls.length, 3);
    for (const call of calls) {
        assert.equal(call.body.get('client_id'), 'client_app');
        assert.equal(call.body.get('client_secret'), 'app-secret');
        assert.equal(call.headers['X-API-Key'], undefined, 'the API key never goes to an OAuth endpoint');
        assert.equal(call.headers.Authorization, undefined);
    }
    assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/oauth/device_authorization`);
    assert.equal(calls[1].body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
});

test('device flow: a backend without a client secret starts as a public client; clientAuth wins', async () => {
    const { lumo, calls } = backend([json(200, START)], { clientSecret: undefined });
    await lumo.auth.deviceAuthorization();
    assert.equal(calls[0].body.get('client_id'), 'client_app');
    assert.equal(calls[0].body.has('client_secret'), false);

    const other = backend([json(200, START)]);
    await other.lumo.auth.deviceAuthorization({ clientAuth: { method: 'client_secret_basic', clientSecret: 'other' } });
    assert.equal(other.calls[0].headers.Authorization, `Basic ${Buffer.from('client_app:other').toString('base64')}`);
    assert.equal(other.calls[0].body.has('client_secret'), false);
});

test('device flow: a client authentication without its value fails before any request', async () => {
    const { lumo, calls } = backend([]);
    await assert.rejects(lumo.auth.pollDeviceToken('dc', { clientAuth: { method: 'private_key_jwt' } }), LumoAuthConfigError);
    assert.equal(calls.length, 0);
});

const REQUEST_URI = 'urn:ietf:params:oauth:request_uri:xyz';

test('PAR: the pushed request authenticates with the configured client secret', async () => {
    const { lumo, calls } = backend([json(201, { request_uri: REQUEST_URI, expires_in: 600 })]);
    const result = await lumo.auth.buildAuthorizationUrl({ redirectUri: 'https://app.example.com/cb', usePar: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/oauth/par`);
    assert.equal(calls[0].body.get('client_id'), 'client_app');
    assert.equal(calls[0].body.get('client_secret'), 'app-secret');
    assert.equal(calls[0].body.get('code_challenge_method'), 'S256');
    assert.equal(calls[0].headers['X-API-Key'], undefined);
    assert.deepEqual(Object.fromEntries(new URL(result.url).searchParams), { client_id: 'client_app', request_uri: REQUEST_URI });
});

test('PAR: private_key_jwt with a fresh assertion', async () => {
    const { lumo, calls } = backend([json(201, { request_uri: REQUEST_URI, expires_in: 600 })]);
    await lumo.auth.pushAuthorizationRequest(
        { response_type: 'code', redirect_uri: 'https://app.example.com/cb' },
        { clientAuth: { method: 'private_key_jwt', clientAssertion: () => 'signed-assertion' } },
    );
    assert.equal(calls[0].body.get('client_assertion'), 'signed-assertion');
    assert.equal(calls[0].body.has('client_secret'), false);
});

// ── CIBA (poll mode) ─────────────────────────────────────────────────────

const CIBA_START = { auth_req_id: 'arid-1', expires_in: 300, interval: 5 };
const TOKENS = { access_token: 'at', token_type: 'Bearer', expires_in: 3600, id_token: 'idt' };

test('backchannelAuthorize() posts the hint, scope and options with the client secret', async () => {
    const { lumo, calls } = backend([json(200, CIBA_START)]);
    const started = await lumo.auth.backchannelAuthorize({
        loginHint: 'ada@example.com',
        scope: ['openid', 'payments:approve'],
        bindingMessage: 'Pay 42 EUR to Acme',
        requestedExpiry: 120,
        acrValues: 'urn:lumoauth:acr:mfa',
    });
    assert.deepEqual(started, { authReqId: 'arid-1', expiresIn: 300, interval: 5, raw: CIBA_START });
    const [call] = calls;
    assert.equal(call.url, `${BASE}/orgs/acme/api/v1/oauth/bc-authorize`);
    assert.deepEqual(Object.fromEntries(call.body), {
        login_hint: 'ada@example.com',
        scope: 'openid payments:approve',
        binding_message: 'Pay 42 EUR to Acme',
        requested_expiry: '120',
        acr_values: 'urn:lumoauth:acr:mfa',
        client_id: 'client_app',
        client_secret: 'app-secret',
    });
    assert.equal(call.headers['X-API-Key'], undefined);
});

test('backchannelAuthorize() takes id_token_hint or login_hint_token, and defaults the interval to 5 s', async () => {
    const { lumo, calls } = backend([json(200, { auth_req_id: 'a', expires_in: 60 })]);
    const a = await lumo.auth.backchannelAuthorize({ idTokenHint: 'idt', scope: 'openid' });
    assert.equal(a.interval, 5);
    await lumo.auth.backchannelAuthorize({ loginHintToken: 'lht', scope: 'openid' });
    assert.equal(calls[0].body.get('id_token_hint'), 'idt');
    assert.equal(calls[1].body.get('login_hint_token'), 'lht');
    assert.equal(calls[1].body.has('login_hint'), false);
});

test('backchannelAuthorize() checks its input before any request', async () => {
    const { lumo, calls } = backend([]);
    await assert.rejects(lumo.auth.backchannelAuthorize({ scope: 'openid' }), LumoAuthConfigError, 'no hint');
    await assert.rejects(lumo.auth.backchannelAuthorize({ loginHint: 'a', idTokenHint: 'b', scope: 'openid' }), LumoAuthConfigError, 'two hints');
    await assert.rejects(lumo.auth.backchannelAuthorize({ loginHint: 'a' }), LumoAuthConfigError, 'no scope');
    await assert.rejects(lumo.auth.backchannelAuthorize({ loginHint: 'a', scope: 'openid', requestedExpiry: -1 }), LumoAuthConfigError, 'bad expiry');
    await assert.rejects(lumo.auth.backchannelAuthorize({ loginHint: 'a', scope: 'openid' }, { clientAuth: { method: 'none' } }), LumoAuthConfigError, 'public client');
    const noSecret = backend([], { clientSecret: undefined });
    await assert.rejects(noSecret.lumo.auth.backchannelAuthorize({ loginHint: 'a', scope: 'openid' }), LumoAuthConfigError, 'no secret');
    assert.equal(calls.length + noSecret.calls.length, 0);
});

test('pollBackchannelToken() polls with the CIBA grant, the interval and slow_down', async () => {
    const c = clock();
    const { lumo, calls } = backend([
        json(400, { error: 'authorization_pending' }),
        json(400, { error: 'slow_down' }),
        json(200, TOKENS),
    ]);
    const tokens = await lumo.auth.pollBackchannelToken('arid-1', { interval: 5, expiresIn: 300, now: c.now, sleep: c.sleep });
    assert.deepEqual(tokens, TOKENS);
    assert.deepEqual(c.sleeps, [5000, 5000, 10000]);
    for (const call of calls) {
        assert.equal(call.url, `${BASE}/orgs/acme/api/v1/oauth/token`);
        assert.equal(call.body.get('grant_type'), 'urn:openid:params:grant-type:ciba');
        assert.equal(call.body.get('auth_req_id'), 'arid-1');
        assert.equal(call.body.get('client_secret'), 'app-secret');
    }
});

test('pollBackchannelToken(): access_denied, expired_token and the deadline', async () => {
    const c = clock();
    const denied = backend([json(400, { error: 'access_denied', error_description: 'The user denied the authentication request' })]);
    await assert.rejects(denied.lumo.auth.pollBackchannelToken('a', { now: c.now, sleep: c.sleep }), LumoAuthApprovalDeniedError);
    const expired = backend([json(400, { error: 'expired_token' })]);
    await assert.rejects(expired.lumo.auth.pollBackchannelToken('a', { now: c.now, sleep: c.sleep }), LumoAuthApprovalTimeoutError);
    const pending = backend([json(400, { error: 'authorization_pending' })]);
    await assert.rejects(pending.lumo.auth.pollBackchannelToken('a', { interval: 5, expiresIn: 9, now: c.now, sleep: c.sleep }), LumoAuthApprovalTimeoutError);
    assert.equal(pending.calls.length, 1);
    const unknown = backend([json(400, { error: 'invalid_grant', error_description: 'Invalid or unknown auth_req_id' })]);
    await assert.rejects(unknown.lumo.auth.pollBackchannelToken('a', { now: c.now, sleep: c.sleep }), (e) => e.code === 'invalid_grant');
    await assert.rejects(unknown.lumo.auth.pollBackchannelToken(''), LumoAuthConfigError);
});

test('backchannelAuthorize(): a plan or client without CIBA is the permission error', async () => {
    const { lumo } = backend([json(400, { error: 'unauthorized_client', error_description: 'This client is not configured for CIBA' })]);
    await assert.rejects(lumo.auth.backchannelAuthorize({ loginHint: 'a', scope: 'openid' }), (e) => e instanceof LumoAuthPermissionDeniedError && e.statusCode === 400);
});

// ── Introspection (RFC 7662) ─────────────────────────────────────────────

test('introspect() posts token and hint with the client secret; { active: false } is a result', async () => {
    const { lumo, calls } = backend([json(200, { active: true, client_id: 'client_app', scope: 'openid', sub: 'u-1' }), json(200, { active: false })]);
    const info = await lumo.auth.introspect('at-1', { tokenTypeHint: 'access_token' });
    assert.equal(info.active, true);
    assert.equal(info.sub, 'u-1');
    assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/oauth/introspect`);
    assert.deepEqual(Object.fromEntries(calls[0].body), { token: 'at-1', token_type_hint: 'access_token', client_id: 'client_app', client_secret: 'app-secret' });
    assert.deepEqual(await lumo.auth.introspect('gone'), { active: false });
});

test('introspect() takes another client authentication', async () => {
    const { lumo, calls } = backend([json(200, { active: false })]);
    await lumo.auth.introspect('at', { clientAuth: { method: 'private_key_jwt', clientAssertion: () => 'assertion' } });
    assert.equal(calls[0].body.get('client_assertion'), 'assertion');
    assert.equal(calls[0].body.has('client_secret'), false);
    const basic = backend([json(200, { active: false })]);
    await basic.lumo.auth.introspect('at', { clientAuth: { method: 'client_secret_basic', clientSecret: 'pw' } });
    assert.equal(basic.calls[0].headers.Authorization, `Basic ${Buffer.from('client_app:pw').toString('base64')}`);
});

test('introspect() needs a token and a confidential client; a refused client is the authentication error', async () => {
    const { lumo, calls } = backend([]);
    await assert.rejects(lumo.auth.introspect(''), LumoAuthConfigError);
    await assert.rejects(lumo.auth.introspect('at', { clientAuth: { method: 'none' } }), LumoAuthConfigError);
    assert.equal(calls.length, 0);
    const refused = backend([json(401, { error: 'invalid_client', error_description: 'Client authentication failed' })]);
    await assert.rejects(refused.lumo.auth.introspect('at'), (e) => e instanceof LumoAuthAuthenticationError && e.statusCode === 401);
});

// ── Dynamic client registration (RFC 7591 / 7592 read) ────────────────────

const METADATA = { client_name: 'Inventory agent', redirect_uris: ['https://agent.example.com/cb'], grant_types: ['authorization_code'], token_endpoint_auth_method: 'client_secret_basic' };
const REGISTERED = { client_id: 'lumo_1', client_secret: 'shown-once', registration_access_token: 'rat-1', registration_client_uri: `${BASE}/orgs/acme/api/v1/connect/register/lumo_1`, ...METADATA };

test('registerClient() posts the metadata as JSON with the initial access token', async () => {
    const { lumo, calls } = backend([json(201, REGISTERED)]);
    const answer = await lumo.auth.registerClient(METADATA, { initialAccessToken: 'iat_abc' });
    assert.deepEqual(answer, REGISTERED);
    const [call] = calls;
    assert.equal(call.url, `${BASE}/orgs/acme/api/v1/connect/register`);
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.headers.Authorization, 'Bearer iat_abc');
    assert.equal(call.headers['X-API-Key'], undefined, 'the backend API key is not sent');
    assert.deepEqual(JSON.parse(call.raw), METADATA);
});

test('registerClient() without an initial access token sends no credential', async () => {
    const { lumo, calls } = backend([json(201, REGISTERED)]);
    await lumo.auth.registerClient(METADATA);
    assert.equal(calls[0].headers.Authorization, undefined);
});

test('registerClient(): the server refusals', async () => {
    const off = backend([json(403, { error: 'access_denied', error_description: 'Dynamic client registration is not enabled for this organization.' })]);
    await assert.rejects(off.lumo.auth.registerClient(METADATA), (e) => e instanceof LumoAuthPermissionDeniedError && e.statusCode === 403);
    const needsToken = backend([json(401, { error: 'access_denied', error_description: 'Initial access token required' })]);
    await assert.rejects(needsToken.lumo.auth.registerClient(METADATA), (e) => e instanceof LumoAuthPermissionDeniedError && e.statusCode === 401);
    const bad = backend([json(400, { error: 'invalid_client_metadata', error_description: 'grant_types: password is not allowed' })]);
    await assert.rejects(bad.lumo.auth.registerClient(METADATA), (e) => e.constructor.name === 'LumoAuthApiError' && e.code === 'invalid_client_metadata' && e.message === 'grant_types: password is not allowed');
    const { lumo, calls } = backend([]);
    await assert.rejects(lumo.auth.registerClient(null), LumoAuthConfigError);
    await assert.rejects(lumo.auth.registerClient(['x']), LumoAuthConfigError);
    assert.equal(calls.length, 0);
});

test('getClientConfiguration() reads the metadata with the registration access token', async () => {
    const { client_secret, registration_access_token, ...stored } = REGISTERED;
    assert.ok(client_secret && registration_access_token);
    const { lumo, calls } = backend([json(200, stored), json(401, { error: 'invalid_token', error_description: 'Invalid token' })]);
    assert.deepEqual(await lumo.auth.getClientConfiguration('lumo_1', 'rat-1'), stored);
    assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/connect/register/lumo_1`);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].headers.Authorization, 'Bearer rat-1');
    assert.equal(calls[0].raw, undefined, 'a GET has no body');
    await assert.rejects(lumo.auth.getClientConfiguration('lumo_1', 'wrong'), (e) => e instanceof LumoAuthAuthenticationError && e.body.error === 'invalid_token' && e.statusCode === 401);
    await assert.rejects(lumo.auth.getClientConfiguration('', 'rat'), LumoAuthConfigError);
    await assert.rejects(lumo.auth.getClientConfiguration('lumo_1', ''), LumoAuthConfigError);
});

test('registration on a custom domain', async () => {
    const { lumo, calls } = backend([json(201, REGISTERED), json(200, {})], { baseUrl: undefined, orgId: undefined, customDomain: 'auth.acme.com' });
    await lumo.auth.registerClient(METADATA);
    await lumo.auth.getClientConfiguration('lumo 1', 'rat');
    assert.equal(calls[0].url, 'https://auth.acme.com/api/v1/connect/register');
    assert.equal(calls[1].url, 'https://auth.acme.com/api/v1/connect/register/lumo%201');
});

// ── Attestation-based client authentication on the server ────────────────

test('clientAttestationAuth() with a PEM instance key: client credentials and introspection', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { signJws, decodeJws } = await import('@lumoauth/shared');
    const instance = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const attester = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
    const attestation = await signJws(
        { typ: 'oauth-client-attestation+jwt', kid: 'a1' },
        { iss: 'https://attester.example', sub: 'client_app', exp: Math.floor(Date.now() / 1000) + 600, cnf: { jwk: instance.publicKey.export({ format: 'jwk' }) } },
        attester,
        'ES256',
    );
    const { lumo, calls } = backend([json(200, { access_token: 'at', token_type: 'Bearer', expires_in: 60 }), json(200, { active: true })]);
    const clientAuth = lumo.auth.clientAttestationAuth({ attestation, instanceKey: instance.privateKey.export({ type: 'pkcs8', format: 'pem' }) });
    await lumo.auth.clientCredentials({ scope: 'reports:send', clientAuth });
    await lumo.auth.introspect('at', { clientAuth });
    for (const call of calls) {
        assert.equal(call.headers['OAuth-Client-Attestation'], attestation);
        assert.equal(decodeJws(call.headers['OAuth-Client-Attestation-PoP']).header.typ, 'oauth-client-attestation-pop+jwt');
        assert.equal(call.body.get('client_id'), 'client_app');
        assert.equal(call.body.has('client_secret'), false, 'the configured secret is not sent next to the attestation');
    }
    assert.equal(calls[0].body.get('grant_type'), 'client_credentials');
    assert.equal(calls[0].body.get('scope'), 'reports:send');
    const headers = await lumo.auth.clientAttestationHeaders({ attestation, instanceKey: instance.privateKey });
    assert.equal(decodeJws(headers['OAuth-Client-Attestation-PoP']).payload.iss, 'client_app', 'a KeyObject works too');
    await assert.rejects(lumo.auth.clientCredentials({ clientAuth, clientSecret: 'x' }), LumoAuthConfigError);
});
