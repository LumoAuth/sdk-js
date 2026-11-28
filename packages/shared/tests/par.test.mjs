// RFC 9126 pushed authorization requests: auth.pushAuthorizationRequest()
// pushes the parameters with the client authentication and returns the
// request_uri; buildAuthorizationUrl({ requestUri }) gives an authorization
// URL with only client_id and request_uri; buildAuthorizationUrl({ usePar })
// pushes the PKCE request first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AuthModule, LumoAuthApiError, LumoAuthAuthenticationError, LumoAuthConfigError, LumoAuthValidationError } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const REQUEST_URI = 'urn:ietf:params:oauth:request_uri:abc123';
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function auth(answers, config = {}) {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url: String(url), init, body: new URLSearchParams(String(init.body)), headers: init.headers });
        return answers[Math.min(calls.length - 1, answers.length - 1)];
    };
    return { mod: new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'spa', fetch, ...config }), calls };
}

test('pushAuthorizationRequest() posts the parameters with client_id and returns the request_uri', async () => {
    const { mod, calls } = auth([json(201, { request_uri: REQUEST_URI, expires_in: 600 })]);
    const pushed = await mod.pushAuthorizationRequest({
        response_type: 'code',
        redirect_uri: 'https://app.example.com/cb',
        scope: 'openid',
        state: 's1',
        prompt: undefined,
    });
    assert.deepEqual(pushed, { requestUri: REQUEST_URI, expiresIn: 600 });
    assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/oauth/par`);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(calls[0].body), {
        response_type: 'code',
        redirect_uri: 'https://app.example.com/cb',
        scope: 'openid',
        state: 's1',
        client_id: 'spa',
    }, 'undefined values are left out; a public client sends client_id only');
});

test('pushAuthorizationRequest() authenticates a confidential client', async () => {
    const { mod, calls } = auth([json(201, { request_uri: REQUEST_URI, expires_in: 60 })]);
    await mod.pushAuthorizationRequest({ response_type: 'code' }, { clientAuth: { method: 'client_secret_basic', clientSecret: 'pw' } });
    assert.equal(calls[0].headers.Authorization, `Basic ${btoa('spa:pw')}`);
    assert.equal(calls[0].body.has('client_secret'), false);
});

test('pushAuthorizationRequest() refuses request_uri and credentials in the parameters', async () => {
    const { mod, calls } = auth([]);
    for (const name of ['request_uri', 'client_secret', 'client_assertion', 'client_assertion_type']) {
        await assert.rejects(mod.pushAuthorizationRequest({ response_type: 'code', [name]: 'x' }), LumoAuthConfigError, name);
    }
    await assert.rejects(mod.pushAuthorizationRequest({ client_id: 'another' }), LumoAuthConfigError);
    assert.equal(calls.length, 0);
});

test('pushAuthorizationRequest(): refusals and a malformed answer', async () => {
    const refused = auth([json(401, { error: 'invalid_client', error_description: 'Client authentication failed' })]);
    await assert.rejects(refused.mod.pushAuthorizationRequest({ response_type: 'code' }), LumoAuthAuthenticationError);
    const badRedirect = auth([json(400, { error: 'invalid_request', error_description: 'redirect_uri not registered for this client' })]);
    await assert.rejects(badRedirect.mod.pushAuthorizationRequest({ response_type: 'code' }), (e) => e.constructor === LumoAuthApiError && e.code === 'invalid_request');
    const odd = auth([json(201, { expires_in: 600 })]);
    await assert.rejects(odd.mod.pushAuthorizationRequest({ response_type: 'code' }), LumoAuthValidationError);
});

test('buildAuthorizationUrl({ requestUri }) carries only client_id and request_uri', async () => {
    const { mod, calls } = auth([]);
    const { url } = await mod.buildAuthorizationUrl({ requestUri: REQUEST_URI });
    const parsed = new URL(url);
    assert.equal(`${parsed.origin}${parsed.pathname}`, `${BASE}/orgs/acme/api/v1/oauth/authorize`);
    assert.deepEqual(Object.fromEntries(parsed.searchParams), { client_id: 'spa', request_uri: REQUEST_URI });
    assert.equal(calls.length, 0);
});

test('buildAuthorizationUrl({ usePar }) pushes the PKCE request and returns the short URL', async () => {
    const { mod, calls } = auth([json(201, { request_uri: REQUEST_URI, expires_in: 600 })]);
    const result = await mod.buildAuthorizationUrl({
        redirectUri: 'https://app.example.com/cb',
        scope: 'openid profile',
        extraParams: { login_hint: 'ada@example.com' },
        usePar: true,
    });
    const pushed = Object.fromEntries(calls[0].body);
    assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/oauth/par`);
    assert.equal(pushed.response_type, 'code');
    assert.equal(pushed.client_id, 'spa');
    assert.equal(pushed.redirect_uri, 'https://app.example.com/cb');
    assert.equal(pushed.scope, 'openid profile');
    assert.equal(pushed.code_challenge_method, 'S256');
    assert.equal(pushed.state, result.state);
    assert.equal(pushed.login_hint, 'ada@example.com');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(result.codeVerifier)));
    assert.equal(pushed.code_challenge, btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));

    assert.deepEqual(Object.fromEntries(new URL(result.url).searchParams), { client_id: 'spa', request_uri: REQUEST_URI });
    assert.equal(result.requestUri, REQUEST_URI);
    assert.equal(result.expiresIn, 600);
});

test('buildAuthorizationUrl() without usePar is unchanged and pushes nothing', async () => {
    const { mod, calls } = auth([]);
    const { url, state } = await mod.buildAuthorizationUrl({ redirectUri: 'https://app.example.com/cb' });
    const params = new URL(url).searchParams;
    assert.deepEqual([...params.keys()], ['response_type', 'client_id', 'redirect_uri', 'scope', 'code_challenge', 'code_challenge_method', 'state']);
    assert.equal(params.get('state'), state);
    assert.equal(calls.length, 0);
});

test('a custom domain pushes to and redirects on the domain', async () => {
    const { mod, calls } = auth([json(201, { request_uri: REQUEST_URI, expires_in: 600 })], { customDomain: 'auth.acme.com', orgId: undefined });
    const { url } = await mod.buildAuthorizationUrl({ redirectUri: 'https://app.example.com/cb', usePar: true });
    assert.equal(calls[0].url, 'https://auth.acme.com/api/v1/oauth/par');
    assert.ok(url.startsWith('https://auth.acme.com/api/v1/oauth/authorize?'));
});
