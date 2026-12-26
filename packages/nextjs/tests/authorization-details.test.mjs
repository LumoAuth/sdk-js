// RFC 9396 authorization_details in createRouteHandler() (pass 3): the
// `authorizationDetails` option (a list, or a function of the request) goes
// into each sign-in (URL or pushed request), the granted details are kept in
// the sealed session (auth().authorizationDetails), and a refresh without
// them keeps them.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRouteHandler } from './.build/route-handler.mjs';
import { resolveConfig } from './.build/config.mjs';
import { refreshServerSession } from './.build/refresh.mjs';
import { unseal } from './.build/session-cookie.mjs';

const SECRET = 's'.repeat(64);
const config = { orgId: 'acme-corp', clientId: 'client_abc', secret: SECRET, clientSecret: 'app-secret' };
const PAYMENT = [{ type: 'payment_initiation', instructedAmount: { currency: 'EUR', amount: '42.00' }, creditorName: 'Bakery' }];
const GRANTED = [{ ...PAYMENT[0], 'x-approved-by': 'push' }];
const ctx = (action) => ({ params: Promise.resolve({ lumoauth: [action] }) });

let realFetch;
let calls;
let tokenAnswers;
beforeEach(() => {
    realFetch = globalThis.fetch;
    calls = [];
    tokenAnswers = [];
    globalThis.fetch = async (url, init) => {
        const call = { url: String(url), body: new URLSearchParams(String(init?.body ?? '')) };
        calls.push(call);
        const par = call.url.endsWith('/oauth/par');
        const body = par ? { request_uri: 'urn:ietf:params:oauth:request_uri:n1', expires_in: 60 } : tokenAnswers.shift() ?? {};
        return new Response(JSON.stringify(body), { status: par ? 201 : 200, headers: { 'Content-Type': 'application/json' } });
    };
});
afterEach(() => { globalThis.fetch = realFetch; });

const login = (handler, query = '') => handler.GET(new Request(`https://app.example.com/api/auth/login${query}`), ctx('login'));
const cookieOf = (res, name) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0].slice(name.length + 1);

test('a fixed list goes into the authorization URL as a JSON string', async () => {
    const location = new URL((await login(createRouteHandler({ ...config, authorizationDetails: PAYMENT }))).headers.get('location'));
    assert.deepEqual(JSON.parse(location.searchParams.get('authorization_details')), PAYMENT);
});

test('a function of the request picks the details of each sign-in; with usePar they are pushed', async () => {
    const handler = createRouteHandler({
        ...config,
        usePar: true,
        authorizationDetails: async (request) => {
            const amount = new URL(request.url).searchParams.get('amount');
            return amount ? [{ type: 'payment_initiation', instructedAmount: { currency: 'EUR', amount } }] : undefined;
        },
    });
    await login(handler, '?amount=9.99');
    assert.deepEqual(JSON.parse(calls[0].body.get('authorization_details')), [{ type: 'payment_initiation', instructedAmount: { currency: 'EUR', amount: '9.99' } }]);
    await login(handler);
    assert.equal(calls[1].body.has('authorization_details'), false);
});

test('the granted details are sealed into the session; a refresh without them keeps them', async () => {
    const handler = createRouteHandler({ ...config, authorizationDetails: PAYMENT });
    const start = await login(handler);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    tokenAnswers.push({ access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer', expires_in: 300, authorization_details: GRANTED });
    const cb = await handler.GET(
        new Request(`https://app.example.com/api/auth/callback?code=c1&state=${state}`, { headers: { cookie: `__Host-lumo_pkce=${cookieOf(start, '__Host-lumo_pkce')}` } }),
        ctx('callback'),
    );
    assert.equal(cb.status, 302);
    const session = await unseal(cookieOf(cb, '__Host-lumo_session'), SECRET);
    assert.deepEqual(session.authorizationDetails, GRANTED);

    const cfg = resolveConfig(config);
    tokenAnswers.push({ access_token: 'at-2', token_type: 'Bearer', expires_in: 300 });
    assert.deepEqual((await refreshServerSession(cfg, session)).authorizationDetails, GRANTED);
    const replaced = [{ type: 'payment_initiation', instructedAmount: { currency: 'EUR', amount: '1.00' } }];
    tokenAnswers.push({ access_token: 'at-3', token_type: 'Bearer', expires_in: 300, authorization_details: replaced });
    assert.deepEqual((await refreshServerSession(cfg, session)).authorizationDetails, replaced);
});

test('without details the session carries none', async () => {
    const handler = createRouteHandler(config);
    const start = await login(handler);
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    tokenAnswers.push({ access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer', expires_in: 300 });
    const cb = await handler.GET(
        new Request(`https://app.example.com/api/auth/callback?code=c1&state=${state}`, { headers: { cookie: `__Host-lumo_pkce=${cookieOf(start, '__Host-lumo_pkce')}` } }),
        ctx('callback'),
    );
    assert.equal('authorizationDetails' in (await unseal(cookieOf(cb, '__Host-lumo_session'), SECRET)), false);
});

test('a wrong list is refused by the config; a wrong function result throws on the sign-in', async () => {
    for (const bad of [{ type: 'x' }, [{}], [{ type: '' }], ['payment']]) {
        assert.throws(() => resolveConfig({ ...config, authorizationDetails: bad }), /authorizationDetails/, JSON.stringify(bad));
    }
    await assert.rejects(login(createRouteHandler({ ...config, authorizationDetails: () => [{ actions: ['read'] }] })), /authorizationDetails/);
});
