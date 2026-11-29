// RFC 9396 authorization_details in @lumoauth/express (pass 3): the
// `authorizationDetails` option (a list, or a function of the request) goes
// into each sign-in (URL, pushed request or request object), and the details
// that LumoAuth granted are kept in the session and shown as
// `req.lumoAuth.authorizationDetails` (a refresh without them keeps them).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import session from 'express-session';
import { generateKeyPairSync } from 'node:crypto';
import { decodeJws } from '@lumoauth/shared';
import { lumoAuthMiddleware, LumoAuthConfigError } from '../dist/index.mjs';

const BASE = 'https://auth.example.com';
const PAYMENT = [{ type: 'payment_initiation', instructedAmount: { currency: 'EUR', amount: '42.00' }, creditorName: 'Bakery' }];
const GRANTED = [{ ...PAYMENT[0], 'x-approved-by': 'push' }];

async function startApp(options = {}, { tokenAnswers = [] } = {}) {
    const calls = [];
    const app = express();
    app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false, name: 'sid' }));
    app.use(lumoAuthMiddleware({
        baseUrl: BASE,
        organization: 'acme',
        clientId: 'app-1',
        clientSecret: 'app-secret',
        fetch: async (url, init) => {
            const call = { url: String(url), body: new URLSearchParams(String(init?.body ?? '')) };
            calls.push(call);
            let body = {};
            if (call.url.endsWith('/oauth/par')) body = { request_uri: 'urn:ietf:params:oauth:request_uri:p1', expires_in: 60 };
            else if (call.url.endsWith('/oauth/token')) body = tokenAnswers.shift() ?? {};
            else if (call.url.endsWith('/oauth/userinfo')) body = { sub: 'u-1' };
            return new Response(JSON.stringify(body), { status: call.url.endsWith('/oauth/par') ? 201 : 200, headers: { 'Content-Type': 'application/json' } });
        },
        ...options,
    }));
    app.get('/details', (req, res) => res.json({ details: req.lumoAuth?.authorizationDetails ?? null }));
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => res.status(500).json({ error: err.name, message: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    return { origin, calls, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

const login = (app, query = '') => fetch(`${app.origin}/auth/login${query}`, { redirect: 'manual' });

test('a fixed list goes into the authorization URL as a JSON string', async () => {
    const app = await startApp({ authorizationDetails: PAYMENT });
    try {
        const location = new URL((await login(app)).headers.get('location'));
        assert.deepEqual(JSON.parse(location.searchParams.get('authorization_details')), PAYMENT);
    } finally {
        await app.close();
    }
});

test('a function of the request picks the details of each sign-in; undefined sends none', async () => {
    const app = await startApp({
        authorizationDetails: (req) => (req.query.amount ? [{ type: 'payment_initiation', instructedAmount: { currency: 'EUR', amount: String(req.query.amount) } }] : undefined),
    });
    try {
        let location = new URL((await login(app, '?amount=9.99')).headers.get('location'));
        assert.deepEqual(JSON.parse(location.searchParams.get('authorization_details')), [{ type: 'payment_initiation', instructedAmount: { currency: 'EUR', amount: '9.99' } }]);
        location = new URL((await login(app)).headers.get('location'));
        assert.equal(location.searchParams.has('authorization_details'), false);
    } finally {
        await app.close();
    }
});

test('with usePar the details are pushed; with a request object they are an array claim', async () => {
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const par = await startApp({ authorizationDetails: PAYMENT, usePar: true });
    try {
        await login(par);
        assert.deepEqual(JSON.parse(par.calls[0].body.get('authorization_details')), PAYMENT);
    } finally {
        await par.close();
    }
    const jar = await startApp({ authorizationDetails: PAYMENT, requestObject: { key: pem, kid: 'k1' } });
    try {
        const location = new URL((await login(jar)).headers.get('location'));
        assert.equal(location.searchParams.has('authorization_details'), false);
        assert.deepEqual(decodeJws(location.searchParams.get('request')).payload.authorization_details, PAYMENT);
    } finally {
        await jar.close();
    }
});

test('the granted details are kept in the session; a refresh without them keeps them, one with them replaces them', async () => {
    const replaced = [{ type: 'payment_initiation', instructedAmount: { currency: 'EUR', amount: '1.00' } }];
    const app = await startApp({ authorizationDetails: PAYMENT }, {
        tokenAnswers: [
            { access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer', expires_in: 1, authorization_details: GRANTED },
            { access_token: 'at-2', token_type: 'Bearer', expires_in: 1 },
            { access_token: 'at-3', token_type: 'Bearer', expires_in: 3600, authorization_details: replaced },
        ],
    });
    try {
        const start = await login(app);
        const state = new URL(start.headers.get('location')).searchParams.get('state');
        const cookie = start.headers.get('set-cookie').split(';')[0];
        const cb = await fetch(`${app.origin}/auth/callback?code=c1&state=${state}`, { redirect: 'manual', headers: { cookie } });
        assert.equal(cb.status, 302);
        const session = (cb.headers.get('set-cookie') ?? '').split(';')[0] || cookie;
        // expires_in 1: each request refreshes first.
        assert.deepEqual((await (await fetch(`${app.origin}/details`, { headers: { cookie: session } })).json()).details, GRANTED);
        assert.deepEqual((await (await fetch(`${app.origin}/details`, { headers: { cookie: session } })).json()).details, replaced);
        assert.equal(app.calls.filter((c) => c.body.get('grant_type') === 'refresh_token').length, 2);
    } finally {
        await app.close();
    }
});

test('a wrong list is refused at setup; a wrong function result, or two sources, go to the error handler', async () => {
    for (const bad of [{ type: 'x' }, [{}], [{ type: '' }], ['payment']]) {
        assert.throws(() => lumoAuthMiddleware({ baseUrl: BASE, organization: 'acme', clientId: 'app-1', authorizationDetails: bad }), LumoAuthConfigError, JSON.stringify(bad));
    }
    const wrong = await startApp({ authorizationDetails: () => [{ actions: ['read'] }] });
    try {
        const res = await login(wrong);
        assert.equal(res.status, 500);
        assert.equal((await res.json()).error, 'LumoAuthConfigError');
    } finally {
        await wrong.close();
    }
    const twice = await startApp({ authorizationDetails: PAYMENT, authorizationParams: () => ({ authorization_details: '[]' }) });
    try {
        assert.equal((await login(twice)).status, 500);
    } finally {
        await twice.close();
    }
});
