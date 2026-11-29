// RFC 9396 authorization_details in the user flows (pass 3): every call that
// starts a user authorization takes `authorizationDetails` (a list of objects,
// each with a non-empty `type`), sends it as a JSON string in query and form
// parameters, and as a JSON array claim inside a request object. The SDK
// checks the shape only; the server checks the types.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AuthModule, LumoAuthConfigError, decodeJws } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const DETAILS = [
    { type: 'payment_initiation', actions: ['initiate'], instructedAmount: { currency: 'EUR', amount: '123.50' }, creditorName: 'Merchant A' },
    { type: 'account_information', locations: ['https://accounts.example.com'], 'x-custom': { nested: [1, 2] } },
];
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function auth(answer = () => json(201, { request_uri: 'urn:ietf:params:oauth:request_uri:abc', expires_in: 60 })) {
    const calls = [];
    const mod = new AuthModule({
        baseUrl: BASE,
        orgId: 'acme',
        clientId: 'web-app',
        fetch: async (url, init) => {
            calls.push({ url: String(url), body: new URLSearchParams(String(init.body)) });
            return answer();
        },
    });
    return { mod, calls };
}

const signingKey = async () =>
    (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])).privateKey;

test('buildAuthorizationUrl() sends authorization_details as a JSON string, unknown fields kept', async () => {
    const { mod, calls } = auth();
    const { url } = await mod.buildAuthorizationUrl({ redirectUri: 'https://app.example.com/cb', authorizationDetails: DETAILS });
    const sent = new URL(url).searchParams.get('authorization_details');
    assert.deepEqual(JSON.parse(sent), DETAILS);
    assert.equal(calls.length, 0);
});

test('with usePar the details go into the pushed form', async () => {
    const { mod, calls } = auth();
    const { url } = await mod.buildAuthorizationUrl({ redirectUri: 'https://app.example.com/cb', authorizationDetails: DETAILS, usePar: true });
    assert.equal(new URL(url).searchParams.has('authorization_details'), false);
    assert.deepEqual(JSON.parse(calls[0].body.get('authorization_details')), DETAILS);
});

test('with a request object the details are a JSON array claim, never a parameter outside it', async () => {
    const key = await signingKey();
    for (const usePar of [false, true]) {
        const { mod, calls } = auth();
        const { url } = await mod.buildAuthorizationUrl({
            redirectUri: 'https://app.example.com/cb',
            authorizationDetails: DETAILS,
            usePar,
            requestObject: (params) => mod.createRequestObject(params, { key }),
        });
        const outside = usePar ? calls[0].body : new URL(url).searchParams;
        assert.equal(outside.has('authorization_details'), false);
        const claims = decodeJws(outside.get('request')).payload;
        assert.ok(Array.isArray(claims.authorization_details), 'an array claim');
        assert.deepEqual(claims.authorization_details, DETAILS);
    }
});

test('createRequestObject() takes authorization_details as a list (or its JSON string) and writes an array claim', async () => {
    const { mod } = auth();
    const key = await signingKey();
    for (const value of [DETAILS, JSON.stringify(DETAILS)]) {
        const jwt = await mod.createRequestObject({ response_type: 'code', authorization_details: value }, { key });
        assert.deepEqual(decodeJws(jwt).payload.authorization_details, DETAILS);
    }
    for (const bad of ['not json', '{"type":"x"}', '[{"type":""}]', [{ actions: ['read'] }]]) {
        await assert.rejects(mod.createRequestObject({ authorization_details: bad }, { key }), LumoAuthConfigError, JSON.stringify(bad));
    }
});

test('pushAuthorizationRequest() takes authorizationDetails; not next to a request object or the parameter', async () => {
    const { mod, calls } = auth();
    await mod.pushAuthorizationRequest({ response_type: 'code', redirect_uri: 'https://app.example.com/cb' }, { authorizationDetails: DETAILS });
    assert.deepEqual(JSON.parse(calls[0].body.get('authorization_details')), DETAILS);
    await assert.rejects(mod.pushAuthorizationRequest({ request: 'a.b.c' }, { authorizationDetails: DETAILS }), LumoAuthConfigError);
    await assert.rejects(
        mod.pushAuthorizationRequest({ authorization_details: JSON.stringify(DETAILS) }, { authorizationDetails: DETAILS }),
        LumoAuthConfigError,
    );
    assert.equal(calls.length, 1);
});

test('deviceAuthorization() takes authorizationDetails', async () => {
    const { mod, calls } = auth(() => json(200, { device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri: `${BASE}/device`, expires_in: 600 }));
    await mod.deviceAuthorization({ scope: 'openid', authorizationDetails: DETAILS });
    assert.deepEqual(JSON.parse(calls[0].body.get('authorization_details')), DETAILS);
});

test('the shape is checked (a list of objects with a non-empty type), the types are not; an empty list is left out', async () => {
    const { mod } = auth();
    const options = (authorizationDetails) => ({ redirectUri: 'https://app.example.com/cb', authorizationDetails });
    for (const bad of [{ type: 'x' }, 'payment', [null], ['x'], [[{ type: 'x' }]], [{}], [{ type: '' }], [{ type: 42 }], [{ type: '  ' }]]) {
        await assert.rejects(mod.buildAuthorizationUrl(options(bad)), LumoAuthConfigError, JSON.stringify(bad));
    }
    const { url } = await mod.buildAuthorizationUrl(options([{ type: 'urn:example:anything-goes' }]));
    assert.deepEqual(JSON.parse(new URL(url).searchParams.get('authorization_details')), [{ type: 'urn:example:anything-goes' }]);
    const empty = await mod.buildAuthorizationUrl(options([]));
    assert.equal(new URL(empty.url).searchParams.has('authorization_details'), false);
    await assert.rejects(mod.deviceAuthorization({ authorizationDetails: [{ type: '' }] }), LumoAuthConfigError);
});

test('an authorization_details of extraParams cannot sit next to authorizationDetails', async () => {
    const { mod } = auth();
    await assert.rejects(
        mod.buildAuthorizationUrl({ redirectUri: 'https://app.example.com/cb', authorizationDetails: DETAILS, extraParams: { authorization_details: '[]' } }),
        LumoAuthConfigError,
    );
});

test('token responses keep authorization_details as the server sent it', async () => {
    const granted = [{ ...DETAILS[0], 'x-server-added': true }];
    const { mod } = auth(() => json(200, { access_token: 'at', token_type: 'Bearer', expires_in: 300, authorization_details: granted }));
    const tokens = await mod.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v'.repeat(43), redirectUri: 'https://app.example.com/cb' });
    assert.deepEqual(tokens.authorization_details, granted);
});

test('a token request may ask for a subset of the grant: refreshToken() and exchangeCodeForTokens(); [] asks for none', async () => {
    const { mod, calls } = auth(() => json(200, { access_token: 'at', token_type: 'Bearer', expires_in: 300 }));
    await mod.refreshToken('rt-1', { authorizationDetails: [DETAILS[1]] });
    assert.deepEqual(JSON.parse(calls[0].body.get('authorization_details')), [DETAILS[1]]);
    await mod.refreshToken('rt-1', { authorizationDetails: [] });
    assert.equal(calls[1].body.get('authorization_details'), '[]', 'an empty list is sent: it asks for none');
    await mod.refreshToken('rt-1');
    assert.equal(calls[2].body.has('authorization_details'), false, 'absent: the whole grant');
    await mod.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v'.repeat(43), redirectUri: 'https://app.example.com/cb', authorizationDetails: [DETAILS[0]] });
    assert.deepEqual(JSON.parse(calls[3].body.get('authorization_details')), [DETAILS[0]]);
    await assert.rejects(mod.refreshToken('rt-1', { authorizationDetails: [{ type: '' }] }), LumoAuthConfigError);
    assert.equal(calls.length, 4);
});
