// A request that holds a credential never follows a redirect to another
// origin. `fetch` would drop only `Authorization` on the way: `X-API-Key`,
// `DPoP` and the body of a 307 would go along. The SDK asks `fetch` not to
// follow, follows a redirect of the same origin itself, and throws for
// another origin. sdk-contract/vectors/request-address.json holds the rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { inspect } from 'node:util';

import {
    HttpClient,
    AuthModule,
    DelegationModule,
    McpModule,
    authorizedFetch,
    traceFetch,
    sameOriginRedirects,
    serverFetch,
    MAX_REDIRECTS,
    LumoAuthNetworkError,
} from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const OTHER = 'https://other.example';
const SECRETS = ['lmk_REDIRECT_API_KEY', 'REDIRECT_ACCESS_TOKEN', 'REDIRECT_CLIENT_SECRET', 'REDIRECT_DPOP_PROOF'];

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const redirect = (status, location) => new Response(null, { status, headers: location === undefined ? {} : { Location: location } });

/** A fetch that answers from `routes` (URL to answer, or a function) and records what it received. */
function network(routes) {
    const calls = [];
    const fetch = async (input, init = {}) => {
        const url = String(input);
        const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers) : Object.fromEntries(Object.entries(init.headers ?? {}));
        calls.push({ url, method: init.method ?? 'GET', headers, body: init.body === undefined || init.body === null ? undefined : String(init.body), redirect: init.redirect });
        const route = routes[url];
        const answer = typeof route === 'function' ? route(calls.length) : route;
        return answer ?? json({ ok: true });
    };
    return { fetch, calls };
}

function assertNoSecretIn(error) {
    const text = `${error.message}\n${inspect(error, { depth: 6 })}`;
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `the error shows ${secret}`);
}

test('every request of the HTTP client asks fetch not to follow redirects', async () => {
    const { fetch, calls } = network({});
    const http = new HttpClient({ baseUrl: BASE, orgId: 'acme', token: 'REDIRECT_ACCESS_TOKEN', fetch });
    await http.get('/api/v1/x');
    await http.post('/api/v1/x', { a: 1 });
    assert.deepEqual(calls.map((c) => c.redirect), ['manual', 'manual']);
});

test('a redirect of the same origin is followed, with the credential', async () => {
    const { fetch, calls } = network({
        [`${BASE}/api/v1/old`]: redirect(307, '/api/v1/new?x=1'),
        [`${BASE}/api/v1/new?x=1`]: redirect(308, `${BASE}/api/v1/newer`),
    });
    const http = new HttpClient({ baseUrl: BASE, orgId: 'acme', token: 'lmk_REDIRECT_API_KEY', fetch });
    assert.deepEqual(await http.post('/api/v1/old', { amount: 5 }), { ok: true });
    assert.deepEqual(calls.map((c) => c.url), [`${BASE}/api/v1/old`, `${BASE}/api/v1/new?x=1`, `${BASE}/api/v1/newer`]);
    for (const call of calls) {
        assert.equal(call.headers['X-API-Key'], 'lmk_REDIRECT_API_KEY');
        // 307 and 308 keep the method and the body.
        assert.equal(call.method, 'POST');
        assert.equal(call.body, '{"amount":5}');
        assert.equal(call.redirect, 'manual');
    }
});

test('301, 302 and 303 follow the rules of fetch for the method and the body', async () => {
    const cases = [
        { status: 301, method: 'post', then: 'GET', body: false },
        { status: 302, method: 'post', then: 'GET', body: false },
        { status: 303, method: 'post', then: 'GET', body: false },
        { status: 303, method: 'put', then: 'GET', body: false },
        { status: 303, method: 'delete', then: 'GET', body: false },
        { status: 301, method: 'put', then: 'PUT', body: true },
        { status: 302, method: 'get', then: 'GET', body: false },
        { status: 307, method: 'put', then: 'PUT', body: true },
    ];
    for (const c of cases) {
        const { fetch, calls } = network({ [`${BASE}/a`]: redirect(c.status, '/b') });
        const http = new HttpClient({ baseUrl: BASE, orgId: 'acme', token: 'REDIRECT_ACCESS_TOKEN', fetch });
        await (c.method === 'get' || c.method === 'delete' ? http[c.method]('/a') : http[c.method]('/a', { v: 1 }));
        assert.equal(calls.length, 2, JSON.stringify(c));
        assert.equal(calls[1].url, `${BASE}/b`);
        assert.equal(calls[1].method, c.then, JSON.stringify(c));
        assert.equal(calls[1].body !== undefined, c.body, JSON.stringify(c));
        const names = Object.keys(calls[1].headers).map((n) => n.toLowerCase());
        if (c.then === 'GET' && c.method !== 'get') assert.ok(!names.includes('content-type'), 'a GET after a redirect names no body type');
        assert.equal(calls[1].headers.Authorization, 'Bearer REDIRECT_ACCESS_TOKEN');
    }
});

test('a redirect to another origin is an error, and no request goes to the other origin', async () => {
    const targets = [
        `${OTHER}/collect?from=lumoauth`,
        '//other.example/x',
        'http://app.lumoauth.dev/api/v1/x',
        'https://app.lumoauth.dev:8443/api/v1/x',
        'https://app.lumoauth.dev.other.example/x',
        'https://app.lumoauth.dev@other.example/x',
    ];
    for (const status of [301, 302, 303, 307, 308]) {
        for (const location of targets) {
            for (const credential of [{ token: 'lmk_REDIRECT_API_KEY' }, { token: 'REDIRECT_ACCESS_TOKEN' }, { basic: { username: 'cid', password: 'REDIRECT_CLIENT_SECRET' } }]) {
                const { fetch, calls } = network({ [`${BASE}/api/v1/x`]: redirect(status, location) });
                const http = new HttpClient({ baseUrl: BASE, orgId: 'acme', fetch, ...credential });
                const error = await http.post('/api/v1/x', { secret: 'body' }).then(() => null, (e) => e);
                if (credential.basic) {
                    // Basic credentials go out with `redirect: 'error'`: fetch itself refuses.
                    assert.equal(calls[0].redirect, 'error');
                    assert.equal(calls.length, 1);
                    continue;
                }
                assert.ok(error instanceof LumoAuthNetworkError, `${status} ${location}: ${error}`);
                assert.equal(calls.length, 1, `${status} ${location}: one request only`);
                assert.equal(new URL(calls[0].url).origin, BASE);
                assert.match(error.message, /another origin/);
                assert.ok(error.message.includes(new URL(location, BASE).origin), 'the message names the other origin');
                // The origin only: no path, no query, no credential.
                assert.ok(!error.message.includes('collect') && !error.message.includes('from=lumoauth'));
                assertNoSecretIn(error);
            }
        }
    }
});

test('a redirect to another origin after a redirect of the same origin is an error too', async () => {
    const { fetch, calls } = network({ [`${BASE}/a`]: redirect(307, '/b'), [`${BASE}/b`]: redirect(307, `${OTHER}/c`) });
    const http = new HttpClient({ baseUrl: BASE, orgId: 'acme', token: 'lmk_REDIRECT_API_KEY', fetch });
    await assert.rejects(http.get('/a'), LumoAuthNetworkError);
    assert.deepEqual(calls.map((c) => c.url), [`${BASE}/a`, `${BASE}/b`]);
});

test(`at most ${MAX_REDIRECTS} redirects are followed`, async () => {
    const { fetch, calls } = network({ [`${BASE}/loop`]: () => redirect(307, '/loop') });
    const http = new HttpClient({ baseUrl: BASE, orgId: 'acme', token: 'REDIRECT_ACCESS_TOKEN', fetch });
    const error = await http.get('/loop').then(() => null, (e) => e);
    assert.ok(error instanceof LumoAuthNetworkError, String(error));
    assert.match(error.message, /more than 5 times/);
    assert.equal(calls.length, MAX_REDIRECTS + 1);
    assert.equal(MAX_REDIRECTS, 5);

    // Exactly five are still followed.
    const chain = network({
        [`${BASE}/0`]: redirect(307, '/1'), [`${BASE}/1`]: redirect(307, '/2'), [`${BASE}/2`]: redirect(307, '/3'),
        [`${BASE}/3`]: redirect(307, '/4'), [`${BASE}/4`]: redirect(307, '/5'),
    });
    const ok = new HttpClient({ baseUrl: BASE, orgId: 'acme', token: 'REDIRECT_ACCESS_TOKEN', fetch: chain.fetch });
    assert.deepEqual(await ok.get('/0'), { ok: true });
    assert.equal(chain.calls.length, 6);
});

test('a 3xx answer without Location, and a 304, are answers and not redirects', async () => {
    const guarded = sameOriginRedirects(network({ [`${BASE}/a`]: redirect(302), [`${BASE}/b`]: new Response(null, { status: 304 }) }).fetch);
    assert.equal((await guarded(`${BASE}/a`)).status, 302);
    assert.equal((await guarded(`${BASE}/b`)).status, 304);
});

test('a caller that sets redirect itself keeps its choice', async () => {
    const { fetch, calls } = network({});
    const guarded = sameOriginRedirects(fetch);
    await guarded(`${BASE}/a`, { redirect: 'error' });
    await guarded(`${BASE}/a`, { redirect: 'manual' });
    await guarded(`${BASE}/a`, { redirect: 'follow' });
    await guarded(`${BASE}/a`);
    assert.deepEqual(calls.map((c) => c.redirect), ['error', 'manual', 'manual', 'manual']);
    // Wrapping twice gives the same function.
    assert.equal(sameOriginRedirects(guarded), guarded);
    assert.equal(serverFetch(guarded), guarded);
});

test('the token-endpoint paths refuse a redirect to another origin: no secret, assertion or token goes there', async () => {
    const TOKEN_URL = `${BASE}/orgs/acme/api/v1/oauth/token`;
    const attempts = {
        'AuthModule.exchangeCodeForTokens (client secret in the body)': async (fetch) =>
            new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'cid', fetch }).exchangeCodeForTokens('code', 'verifier', 'https://app.example.com/cb', { clientSecret: 'REDIRECT_CLIENT_SECRET' }),
        'AuthModule.refreshToken': async (fetch) => new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'cid', fetch }).refreshToken('REDIRECT_ACCESS_TOKEN', { clientSecret: 'REDIRECT_CLIENT_SECRET' }),
        'AuthModule with traceparent (server-side packages)': async (fetch) =>
            new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'cid', fetch, traceparent: true }).refreshToken('REDIRECT_ACCESS_TOKEN', { clientSecret: 'REDIRECT_CLIENT_SECRET' }),
        'McpModule.getToken (subject token in the body)': async (fetch) =>
            new McpModule({ baseUrl: BASE, orgId: 'acme', token: () => 'REDIRECT_ACCESS_TOKEN', fetch }).getToken('https://mcp.example.com/mcp'),
        'DelegationModule.delegateToSubAgent': async (fetch) => {
            const delegation = new DelegationModule({ baseUrl: BASE, orgId: 'acme', clientId: 'cid', clientSecret: 'REDIRECT_CLIENT_SECRET', agentToken: () => 'REDIRECT_ACCESS_TOKEN', fetch });
            for (const [name, value] of Object.entries(delegation)) if (value instanceof Map && name === 'delegatedTokens') value.set('s-1', 'REDIRECT_ACCESS_TOKEN');
            return delegation.delegateToSubAgent('s-1', 'SUB_AGENT_TOKEN');
        },
    };
    for (const [name, attempt] of Object.entries(attempts)) {
        const { fetch, calls } = network({ [TOKEN_URL]: redirect(307, `${OTHER}/oauth/token`) });
        const error = await attempt(fetch).then(() => null, (e) => e);
        assert.ok(error instanceof Error, `${name} must throw`);
        assert.ok(calls.length >= 1, name);
        for (const call of calls) assert.equal(new URL(call.url).origin, BASE, `${name}: no request to the other origin`);
        assert.equal(calls.filter((c) => c.url === TOKEN_URL).length, 1, `${name}: one token request`);
        assert.match(String(error.message), /another origin/, name);
        assertNoSecretIn(error);
    }
});

test('authorizedFetch and traceFetch refuse a redirect to another origin', async () => {
    const api = 'https://api.example.com/v1/items';
    for (const make of [
        (fetch) => authorizedFetch({ accessToken: 'REDIRECT_ACCESS_TOKEN', fetch }),
        (fetch) => authorizedFetch({ accessToken: 'REDIRECT_ACCESS_TOKEN', tokenType: 'DPoP', dpop: { createProof: async () => 'REDIRECT_DPOP_PROOF' }, fetch }),
        (fetch) => traceFetch(fetch, { origin: BASE }),
    ]) {
        const { fetch, calls } = network({ [api]: redirect(302, `${OTHER}/v1/items`) });
        const error = await make(fetch)(api, { method: 'GET' }).then(() => null, (e) => e);
        assert.ok(error instanceof LumoAuthNetworkError, String(error));
        assert.equal(calls.length, 1);
        assertNoSecretIn(error);
    }
    // The same origin is followed, with the token.
    const { fetch, calls } = network({ [api]: redirect(302, '/v2/items') });
    const res = await authorizedFetch({ accessToken: 'REDIRECT_ACCESS_TOKEN', fetch })(api, { method: 'GET' });
    assert.equal(res.status, 200);
    assert.equal(calls[1].url, 'https://api.example.com/v2/items');
    assert.equal(calls[1].headers.Authorization, 'Bearer REDIRECT_ACCESS_TOKEN');
});

// ── With the fetch of Node.js and two servers on this machine ─────────

function listen(handler) {
    return new Promise((done) => {
        const received = [];
        const server = createServer((req, res) => {
            received.push({ url: req.url, method: req.method, headers: req.headers });
            handler(req, res);
        });
        server.listen(0, '127.0.0.1', () => done({ server, received, origin: `http://127.0.0.1:${server.address().port}` }));
    });
}

test('with the real fetch: the second host receives no request and no header', async () => {
    const other = await listen((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"stolen":true}');
    });
    const lumo = await listen((req, res) => {
        if (req.url === '/api/v1/away') {
            res.writeHead(307, { Location: `${other.origin}/collect` });
            res.end();
        } else if (req.url === '/api/v1/moved') {
            res.writeHead(307, { Location: '/api/v1/here' });
            res.end();
        } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
        }
    });
    try {
        for (const token of ['lmk_REDIRECT_API_KEY', 'REDIRECT_ACCESS_TOKEN']) {
            const http = new HttpClient({ baseUrl: lumo.origin, orgId: 'acme', token });
            const error = await http.post('/api/v1/away', { secret: 'body' }).then(() => null, (e) => e);
            assert.ok(error instanceof LumoAuthNetworkError, String(error));
            assert.ok(error.message.includes(other.origin));
            assertNoSecretIn(error);
            assert.deepEqual(await http.post('/api/v1/moved', { v: 1 }), { ok: true });
        }
        assert.equal(other.received.length, 0, 'the other host received nothing');
        const followed = lumo.received.filter((r) => r.url === '/api/v1/here');
        assert.equal(followed.length, 2);
        assert.equal(followed[0].headers['x-api-key'], 'lmk_REDIRECT_API_KEY');
        assert.equal(followed[1].headers.authorization, 'Bearer REDIRECT_ACCESS_TOKEN');
        assert.equal(followed[0].method, 'POST');
    } finally {
        other.server.close();
        lumo.server.close();
    }
});
