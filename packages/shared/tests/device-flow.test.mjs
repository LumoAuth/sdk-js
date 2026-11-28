// RFC 8628 device authorization grant: auth.deviceAuthorization() starts the
// flow, auth.pollDeviceToken() polls the token endpoint with the server's
// interval (+5 s on slow_down) until tokens, access_denied
// (LumoAuthApprovalDeniedError), expired_token or the deadline
// (LumoAuthApprovalTimeoutError). The clock is injected, so the timings are
// exact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    AuthModule,
    LumoAuthApiError,
    LumoAuthAuthenticationError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthConfigError,
    LumoAuthPermissionDeniedError,
} from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** An AuthModule whose fetch answers from a list, recording every request. */
function auth(answers, config = {}) {
    const calls = [];
    const queue = [...answers];
    const fetch = async (url, init) => {
        calls.push({ url: String(url), init, body: new URLSearchParams(String(init.body)), headers: init.headers });
        const next = queue.shift();
        if (!next) throw new Error('no answer left');
        return typeof next === 'function' ? next() : next;
    };
    return { mod: new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'tv-app', fetch, ...config }), calls };
}

/** A fake clock: sleep() moves time forward and records the wait. */
function clock() {
    let t = 1_700_000_000_000;
    const sleeps = [];
    return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}

const START = {
    device_code: 'dc-123',
    user_code: 'WDJB-MJHT',
    verification_uri: `${BASE}/orgs/acme/api/v1/oauth/device`,
    verification_uri_complete: `${BASE}/orgs/acme/api/v1/oauth/device?user_code=WDJB-MJHT`,
    expires_in: 600,
    interval: 5,
};
const TOKENS = { access_token: 'at', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt', scope: 'openid' };

test('deviceAuthorization() posts client_id, scope and resource, and maps the answer', async () => {
    const { mod, calls } = auth([json(200, START)]);
    const started = await mod.deviceAuthorization({ scope: ['openid', 'profile'], resource: 'https://api.example.com' });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/oauth/device_authorization`);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(calls[0].body.get('client_id'), 'tv-app');
    assert.equal(calls[0].body.get('scope'), 'openid profile');
    assert.equal(calls[0].body.get('resource'), 'https://api.example.com');
    assert.equal(calls[0].body.has('client_secret'), false, 'a public client sends client_id only');
    assert.equal(calls[0].headers.Authorization, undefined);

    assert.equal(started.deviceCode, 'dc-123');
    assert.equal(started.userCode, 'WDJB-MJHT');
    assert.equal(started.verificationUri, START.verification_uri);
    assert.equal(started.verificationUriComplete, START.verification_uri_complete);
    assert.equal(started.expiresIn, 600);
    assert.equal(started.interval, 5);
    assert.deepEqual(started.raw, START, 'the server answer is kept as it is');
});

test('deviceAuthorization() takes another client id, and defaults the interval to 5 s', async () => {
    const { device_code, user_code, verification_uri, expires_in } = START;
    const { mod, calls } = auth([json(200, { device_code, user_code, verification_uri, expires_in })]);
    const started = await mod.deviceAuthorization({ clientId: 'other-cli', scope: 'openid' });
    assert.equal(calls[0].body.get('client_id'), 'other-cli');
    assert.equal(calls[0].body.get('scope'), 'openid');
    assert.equal(started.interval, 5);
    assert.equal(started.verificationUriComplete, undefined);
});

test('a confidential client authenticates as at the token endpoint', async () => {
    const { mod, calls } = auth([json(200, START), json(200, START)]);
    await mod.deviceAuthorization({ clientAuth: { method: 'client_secret_basic', clientSecret: 's3cr:t' } });
    assert.equal(calls[0].headers.Authorization, `Basic ${btoa('tv-app:s3cr:t')}`);
    assert.equal(calls[0].body.get('client_id'), 'tv-app', 'the device endpoint reads client_id from the body');
    assert.equal(calls[0].body.has('client_secret'), false);

    let n = 0;
    await mod.deviceAuthorization({ clientAuth: { method: 'private_key_jwt', clientAssertion: () => `assertion-${++n}` } });
    assert.equal(calls[1].body.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    assert.equal(calls[1].body.get('client_assertion'), 'assertion-1');
    assert.equal(calls[1].body.get('client_id'), 'tv-app');
});

test('invalid_client on 401 (and on 400 from an older server) is the authentication error', async () => {
    for (const status of [400, 401]) {
        const body = { error: 'invalid_client', error_description: 'Client authentication failed' };
        const { mod } = auth([json(status, body)]);
        await assert.rejects(mod.deviceAuthorization(), (e) => {
            assert.ok(e instanceof LumoAuthAuthenticationError, `status ${status}`);
            assert.ok(e instanceof LumoAuthApiError, 'still an API error');
            assert.equal(e.code, 'AUTHENTICATION_ERROR');
            assert.equal(e.statusCode, status);
            assert.equal(e.message, 'Client authentication failed');
            assert.deepEqual(e.body, body, "the server's code stays in the body");
            return true;
        });
    }
});

test('unauthorized_client on 400 and on 403 is the permission-denied error', async () => {
    for (const status of [400, 403]) {
        const { mod } = auth([json(status, { error: 'unauthorized_client', error_description: 'no device grant' })]);
        await assert.rejects(mod.deviceAuthorization(), (e) => {
            assert.ok(e instanceof LumoAuthPermissionDeniedError, `status ${status}`);
            assert.equal(e.statusCode, status);
            assert.equal(e.body.error, 'unauthorized_client');
            return true;
        });
    }
});

test('pollDeviceToken() waits the interval, keeps polling while pending, adds 5 s on slow_down', async () => {
    const c = clock();
    const { mod, calls } = auth([
        json(400, { error: 'authorization_pending' }),
        json(400, { error: 'slow_down', error_description: 'Polling too frequently.' }),
        json(400, { error: 'authorization_pending' }),
        json(200, TOKENS),
    ]);
    const tokens = await mod.pollDeviceToken('dc-123', { interval: 5, expiresIn: 600, now: c.now, sleep: c.sleep });

    assert.deepEqual(tokens, TOKENS);
    assert.deepEqual(c.sleeps, [5000, 5000, 10000, 10000], 'a wait before every request; slow_down adds 5 s for good');
    assert.equal(calls.length, 4);
    for (const call of calls) {
        assert.equal(call.url, `${BASE}/orgs/acme/api/v1/oauth/token`);
        assert.equal(call.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
        assert.equal(call.body.get('device_code'), 'dc-123');
        assert.equal(call.body.get('client_id'), 'tv-app');
    }
});

test('pollDeviceToken() defaults to 5 s and accepts the deviceAuthorization() result', async () => {
    const c = clock();
    const { mod } = auth([json(400, { error: 'authorization_pending' }), json(200, TOKENS)]);
    const { raw, ...started } = { ...(await auth([json(200, START)]).mod.deviceAuthorization()) };
    assert.ok(raw);
    await mod.pollDeviceToken(started.deviceCode, { now: c.now, sleep: c.sleep });
    assert.deepEqual(c.sleeps, [5000, 5000]);
});

test('access_denied is LumoAuthApprovalDeniedError; expired_token is LumoAuthApprovalTimeoutError', async () => {
    const c = clock();
    const denied = auth([json(400, { error: 'access_denied', error_description: 'The user denied the authorization request' })]);
    await assert.rejects(denied.mod.pollDeviceToken('dc', { now: c.now, sleep: c.sleep }), (e) => {
        assert.ok(e instanceof LumoAuthApprovalDeniedError);
        assert.equal(e.code, 'APPROVAL_DENIED');
        assert.equal(e.message, 'The user denied the authorization request');
        return true;
    });
    const expired = auth([json(400, { error: 'expired_token', error_description: 'The device code has expired' })]);
    await assert.rejects(expired.mod.pollDeviceToken('dc', { now: c.now, sleep: c.sleep }), (e) => {
        assert.ok(e instanceof LumoAuthApprovalTimeoutError);
        assert.equal(e.code, 'APPROVAL_TIMEOUT');
        return true;
    });
});

test('pollDeviceToken() stops at the deadline without another request', async () => {
    const c = clock();
    const { mod, calls } = auth([
        json(400, { error: 'authorization_pending' }),
        json(400, { error: 'authorization_pending' }),
        json(400, { error: 'authorization_pending' }),
    ]);
    await assert.rejects(mod.pollDeviceToken('dc', { interval: 5, expiresIn: 12, now: c.now, sleep: c.sleep }), LumoAuthApprovalTimeoutError);
    assert.equal(calls.length, 2, 'polls at 5 s and 10 s; a third wait would pass the 12 s deadline');
    assert.deepEqual(c.sleeps, [5000, 5000]);
});

test('another error answer is the normal API error, with the server code', async () => {
    const c = clock();
    const { mod } = auth([json(400, { error: 'invalid_grant', error_description: 'Invalid device code' })]);
    await assert.rejects(mod.pollDeviceToken('dc', { now: c.now, sleep: c.sleep }), (e) => {
        assert.equal(e.constructor, LumoAuthApiError);
        assert.equal(e.code, 'invalid_grant');
        assert.equal(e.statusCode, 400);
        return true;
    });
});

test('a fresh client assertion is signed for every poll', async () => {
    const c = clock();
    const { mod, calls } = auth([json(400, { error: 'authorization_pending' }), json(200, TOKENS)]);
    let n = 0;
    await mod.pollDeviceToken('dc', {
        now: c.now,
        sleep: c.sleep,
        clientAuth: { method: 'private_key_jwt', clientAssertion: async () => `assertion-${++n}` },
    });
    assert.deepEqual(calls.map((x) => x.body.get('client_assertion')), ['assertion-1', 'assertion-2']);
});

test('an aborted signal stops the polling with the abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('user pressed cancel');
    const c = clock();
    const { mod, calls } = auth([() => { controller.abort(reason); return json(400, { error: 'authorization_pending' }); }]);
    await assert.rejects(mod.pollDeviceToken('dc', { now: c.now, sleep: c.sleep, signal: controller.signal }), (e) => e === reason);
    assert.equal(calls.length, 1);
});

test('missing values are configuration errors, before any request', async () => {
    const { mod, calls } = auth([]);
    await assert.rejects(mod.pollDeviceToken(''), LumoAuthConfigError);
    const noClient = auth([], { clientId: '' });
    await assert.rejects(noClient.mod.deviceAuthorization(), LumoAuthConfigError);
    await assert.rejects(mod.deviceAuthorization({ clientAuth: { method: 'client_secret_post' } }), LumoAuthConfigError);
    assert.equal(calls.length + noClient.calls.length, 0);
});

test('a custom domain serves the device endpoint without the /orgs segment', async () => {
    const { mod, calls } = auth([json(200, START)], { customDomain: 'auth.acme.com', orgId: undefined });
    await mod.deviceAuthorization();
    assert.equal(calls[0].url, 'https://auth.acme.com/api/v1/oauth/device_authorization');
});
