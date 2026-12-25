// What the caller of an Express application gets when LumoAuth gave no
// decision (sdk-contract/vectors/upstream-failure.json). The cases run
// against the real `requireAuth({ authorize })` guard in a real Express
// application, with a real `LumoAuthBackend` whose `fetch` answers as the
// case says. No decision is never a pass, and never LumoAuth's own status.
//
// The Express tests are skipped when `express` is not installed, and the
// vector cases when the contract is not checked out next to sdk-js.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
    LumoAuthApiError,
    LumoAuthBackend,
    LumoAuthConfigError,
    lumoAuthErrorHandler,
    lumoAuthMiddleware,
    requireAuth,
} from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/upstream-failure.json')));
const vector = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/upstream-failure.json'), 'utf8')) : { cases: [], error_bodies: {} };

const express = await import('express').then((m) => m.default, () => null);
const skipExpress = !express && 'express is not installed';
const skip = skipExpress || (!CONTRACT && 'sdk-contract not found');

const WORDS = 'the words of LumoAuth';
const KEY = 'lmk_key_of_the_application';
const TOKEN = 'tok_of_the_caller';

/** A `fetch` that answers as the case says LumoAuth answered. */
function upstreamFetch(upstream) {
    return async (_url, init) => {
        if (upstream.network_error) throw new TypeError('fetch failed');
        if (upstream.timeout) {
            await new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
            });
        }
        let body = upstream.body === undefined ? { error: 'error_of_lumoauth', error_description: WORDS } : upstream.body;
        // LumoAuth's decision also names the permission; the vector writes only `allowed`.
        if (typeof body === 'object' && typeof body.allowed === 'boolean') body = { permission: 'document.edit', ...body };
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
            status: upstream.status,
            headers: { 'Content-Type': 'application/json', ...(upstream.headers ?? {}) },
        });
    };
}

const servers = [];
after(() => Promise.all(servers.map((server) => new Promise((done) => server.close(done)))));

/** Start an Express application on a local port, and return a function that requests a path. */
async function serve(build) {
    const app = express();
    build(app);
    const server = await new Promise((done) => {
        const s = app.listen(0, '127.0.0.1', () => done(s));
    });
    servers.push(server);
    const { port } = server.address();
    return async (path = '/', init = {}) => {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
        const text = await res.text();
        let body;
        try {
            body = JSON.parse(text);
        } catch {
            body = text;
        }
        return { status: res.status, headers: res.headers, body, text };
    };
}

const signedIn = (req, _res, next) => {
    req.user = { sub: 'u-1' };
    next();
};

/** The answer holds one error code and nothing of LumoAuth's answer. */
function assertNothingOfLumoAuth(out) {
    assert.ok(!out.text.includes(WORDS) && !out.text.includes('error_of_lumoauth'), out.text);
    assert.ok(!out.text.includes(KEY) && !out.text.includes(TOKEN), out.text);
    assert.ok(!/LumoAuth[A-Za-z]*Error|statusCode|at .*\.m?js/.test(out.text), out.text);
}

// ── The vector, against requireAuth({ authorize }) ────────────────────

for (const c of vector.cases) {
    test(`requireAuth: ${c.name} (${c.credential}'s credential): the caller gets ${c.caller_status ?? c.caller_status_one_of.join(' or ')}`, { skip }, async () => {
        const lumo = new LumoAuthBackend({
            baseUrl: 'https://app.lumoauth.dev',
            secretKey: c.credential === 'caller' ? TOKEN : KEY,
            timeout: 20,
            fetch: upstreamFetch(c.upstream),
        });
        const lines = [];
        let handlerRan = false;
        const request = await serve((app) => {
            app.get(
                '/reports',
                signedIn,
                requireAuth({
                    authorize: () => lumo.permissions.check('document.edit'),
                    credential: c.credential,
                    logger: (line) => lines.push(line),
                }),
                (_req, res) => {
                    handlerRan = true;
                    res.json({ ok: true });
                },
            );
            // No error handler of the application: Express's own one is the last.
        });
        const out = await request('/reports');
        const expected = c.caller_status_one_of ?? [c.caller_status === 'pass' ? 200 : c.caller_status];
        assert.ok(expected.includes(out.status), `status ${out.status}, body ${out.text}`);
        assert.equal(handlerRan, c.caller_status === 'pass');
        if (c.caller_status === 'pass') return;

        assertNothingOfLumoAuth(out);
        if (vector.error_bodies[String(out.status)]) {
            assert.deepEqual(out.body, vector.error_bodies[String(out.status)]);
            assert.equal(out.headers.get('cache-control'), 'no-store');
        }
        for (const [name, value] of Object.entries(c.caller_headers ?? {})) assert.equal(out.headers.get(name), value);
        if (!c.caller_headers) assert.equal(out.headers.get('retry-after'), null);

        // A decision (allowed: false) is no failure. A failure is in the log once, without a credential.
        const failure = c.upstream.status !== 200 || typeof c.upstream.body !== 'object' || c.upstream.body.allowed === undefined;
        assert.equal(lines.length, failure ? 1 : 0, lines.join('\n'));
        for (const line of lines) {
            assert.match(line, /^\[lumoauth\] requireAuth GET \/reports: answered \d{3} /);
            assert.ok(!line.includes(KEY) && !line.includes(TOKEN));
        }
    });
}

test('requireAuth: a configuration error and an error of the application go to the error handler, and the request does not pass', { skip: skipExpress }, async () => {
    for (const error of [new LumoAuthConfigError('No API key'), new Error('database down')]) {
        let handlerRan = false;
        let seen;
        const request = await serve((app) => {
            app.get('/reports', signedIn, requireAuth({ authorize: () => { throw error; }, logger: false }), (_req, res) => {
                handlerRan = true;
                res.json({ ok: true });
            });
            app.use(lumoAuthErrorHandler({ logger: false }));
            app.use((err, _req, res, _next) => {
                seen = err;
                res.status(500).json({ error: 'internal' });
            });
        });
        const out = await request('/reports');
        assert.equal(out.status, 500);
        assert.equal(seen, error);
        assert.equal(handlerRan, false);
    }
});

// ── lumoAuthErrorHandler ──────────────────────────────────────────────

test('a handler that throws a LumoAuth 401: Express alone answers 401, and with lumoAuthErrorHandler the caller gets 502', { skip: skipExpress }, async () => {
    const refusedKey = () => new LumoAuthApiError(WORDS, 'invalid_token', 401, { error: 'invalid_token', error_description: WORDS });
    const routes = (app) => {
        // Express 5 sends the rejection of an async handler to the error handlers.
        app.get('/reports', async () => {
            throw refusedKey();
        });
    };

    // The defect: Express copies `err.statusCode`, so LumoAuth's 401 for the
    // application's key looks like the caller's own 401.
    const without = await serve(routes);
    assert.equal((await without('/reports')).status, 401);

    const lines = [];
    const withHandler = await serve((app) => {
        routes(app);
        app.use(lumoAuthErrorHandler({ logger: (line) => lines.push(line) }));
    });
    const out = await withHandler('/reports');
    assert.equal(out.status, 502);
    assert.deepEqual(out.body, { error: 'server_error' });
    assert.equal(out.headers.get('cache-control'), 'no-store');
    assert.equal(out.headers.get('www-authenticate'), null);
    assertNothingOfLumoAuth(out);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[lumoauth\] GET \/reports: answered 502 server_error\. LumoAuthApiError invalid_token \(LumoAuth status 401\)/);
});

for (const c of vector.cases.filter((c) => c.caller_status !== 'pass' && c.upstream.status !== 200)) {
    test(`lumoAuthErrorHandler: ${c.name} (${c.credential}'s credential): the caller gets ${c.caller_status}`, { skip }, async () => {
        const lumo = new LumoAuthBackend({
            baseUrl: 'https://app.lumoauth.dev',
            secretKey: c.credential === 'caller' ? TOKEN : KEY,
            timeout: 20,
            fetch: upstreamFetch(c.upstream),
        });
        const request = await serve((app) => {
            // The README example: a check inside a handler, without a catch.
            app.get('/documents/:id', async (req, res) => {
                const allowed = await lumo.permissions.check('document.edit', { resource_id: req.params.id });
                res.status(allowed ? 200 : 403).json({ allowed });
            });
            app.use(lumoAuthErrorHandler({ credential: c.credential, logger: false }));
        });
        const out = await request('/documents/doc-1?code=SECRET', { headers: c.credential === 'caller' ? { Authorization: `Bearer ${TOKEN}` } : {} });
        assert.equal(out.status, c.caller_status, out.text);
        assertNothingOfLumoAuth(out);
        for (const [name, value] of Object.entries(c.caller_headers ?? {})) assert.equal(out.headers.get(name), value);
        // The caller's own refused bearer token gets the usual challenge.
        assert.equal(out.headers.get('www-authenticate'), out.status === 401 ? 'Bearer error="invalid_token"' : null);
    });
}

test('lumoAuthErrorHandler passes every other error on, and an answer that has begun', { skip: skipExpress }, async () => {
    const seen = [];
    const request = await serve((app) => {
        app.get('/bug', () => {
            throw Object.assign(new Error('not ours'), { statusCode: 418 });
        });
        app.get('/config', () => {
            throw new LumoAuthConfigError('No API key');
        });
        app.use(lumoAuthErrorHandler({ logger: false }));
        app.use((err, _req, res, _next) => {
            seen.push(err.name);
            res.status(500).json({ error: 'internal' });
        });
    });
    assert.equal((await request('/bug')).status, 500);
    assert.equal((await request('/config')).status, 500);
    assert.deepEqual(seen, ['Error', 'LumoAuthConfigError']);

    // Unit: headers already sent → next(err), nothing written.
    const error = new LumoAuthApiError('x', 'server_error', 500);
    let passed;
    lumoAuthErrorHandler({ logger: false })(error, { method: 'GET', url: '/x' }, { headersSent: true }, (err) => (passed = err));
    assert.equal(passed, error);
    assert.throws(() => lumoAuthErrorHandler({ credential: 'user' }), TypeError);
});

test('the log line of the error handler has the path without the query, and no credential', { skip: skipExpress }, async () => {
    const lines = [];
    const request = await serve((app) => {
        app.get('/cb', () => {
            throw new LumoAuthApiError(`refused Bearer ${TOKEN} and ${KEY}`, 'invalid_request', 400);
        });
        app.use(lumoAuthErrorHandler({ logger: (line) => lines.push(line) }));
    });
    const out = await request('/cb?code=SplxlOBeZQQYbYS6WxSbIA&state=xyz');
    assert.equal(out.status, 502);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith('[lumoauth] GET /cb: answered 502 server_error.'), lines[0]);
    for (const secret of ['SplxlOBeZQQYbYS6WxSbIA', TOKEN, KEY]) assert.ok(!lines[0].includes(secret), lines[0]);
});

// ── The sign-in callback and the session renewal ──────────────────────

const now = () => Math.floor(Date.now() / 1000);
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function middleware(tokenAnswer, lines = []) {
    const calls = [];
    const mw = lumoAuthMiddleware({
        baseUrl: 'https://auth.example.com',
        organization: 'acme',
        clientId: 'app-1',
        clientSecret: 'shh_client_secret',
        logger: (line) => lines.push(line),
        fetch: async (url, init) => {
            calls.push(String(url));
            if (String(url).endsWith('/userinfo')) return json({ sub: 'u-1' });
            return tokenAnswer(String(url), init);
        },
    });
    return { mw, calls, lines };
}

async function run(mw, req) {
    const out = { status: 200, body: null, headers: {}, redirect: null, nextCalled: false, nextError: undefined };
    const res = {
        redirect(url) { out.redirect = url; },
        status(code) { out.status = code; return res; },
        json(payload) { out.body = payload; },
        send(payload) { out.body = payload; },
        setHeader(name, value) { out.headers[name] = value; },
    };
    await mw(req, res, (err) => {
        if (err === undefined) out.nextCalled = true;
        else out.nextError = err;
    });
    return out;
}

const callbackRequest = () => ({
    url: '/auth/callback?code=the-code&state=st-1',
    path: '/auth/callback',
    method: 'GET',
    query: { code: 'the-code', state: 'st-1' },
    headers: {},
    session: {
        regenerate(done) { done(); },
        __lumoAuth: { flow: { state: 'st-1', codeVerifier: 'v'.repeat(43), redirectUri: 'https://app.example.com/auth/callback', returnTo: '/' } },
    },
});

test('the sign-in callback never copies the status of LumoAuth', async () => {
    const cases = [
        ['a refused code', () => json({ error: 'invalid_grant', error_description: WORDS }, 400), 400, 'invalid_grant'],
        ['a wrong client secret', () => json({ error: 'invalid_client', error_description: WORDS }, 401), 502, 'server_error'],
        ['a forbidden client', () => json({ error: 'unauthorized_client', error_description: WORDS }, 403), 502, 'server_error'],
        ['another refusal', () => json({ error: 'invalid_request', error_description: WORDS }, 400), 502, 'server_error'],
        ['an unknown address', () => json({ error: 'not_found', error_description: WORDS }, 404), 502, 'server_error'],
        ['an answer without a token', () => json({ token_type: 'Bearer' }), 502, 'server_error'],
        ['a rate limit', () => json({ error: 'rate_limited', error_description: WORDS }, 429, { 'Retry-After': '9' }), 503, 'temporarily_unavailable'],
        ['an error of LumoAuth', () => json({ error: 'server_error', error_description: WORDS }, 500), 503, 'temporarily_unavailable'],
        ['a gateway page', () => new Response('<html>', { status: 502 }), 503, 'temporarily_unavailable'],
        ['no connection', () => { throw new TypeError('fetch failed'); }, 503, 'temporarily_unavailable'],
        ['an answer that is not JSON', () => new Response('<html>', { status: 200 }), 502, 'server_error'],
    ];
    for (const [name, tokenAnswer, status, code] of cases) {
        const { mw, lines } = middleware(tokenAnswer);
        const req = callbackRequest();
        const out = await run(mw, req);
        assert.equal(out.status, status, name);
        assert.equal(out.body.error, code, name);
        assert.equal(out.headers['Cache-Control'], 'no-store', name);
        assert.equal(out.redirect, null, name);
        assert.equal(out.nextCalled, false, name);
        // Nobody is signed in.
        assert.equal(req.session.__lumoAuth.tokens, undefined, name);
        assert.equal(req.user, undefined, name);
        const sent = JSON.stringify(out);
        assert.ok(!sent.includes(WORDS) && !sent.includes('shh_client_secret') && !sent.includes('the-code'), `${name}: ${sent}`);
        // A refused code is the caller's matter; every other failure is in the log once.
        assert.equal(lines.length, status === 400 ? 0 : 1, `${name}: ${lines.join(' | ')}`);
        for (const line of lines) {
            assert.ok(line.startsWith(`[lumoauth] sign-in callback /auth/callback: answered ${status} ${code}.`), line);
            assert.ok(!line.includes('the-code') && !line.includes('shh_client_secret'), line);
        }
        if (name === 'a rate limit') assert.equal(out.headers['Retry-After'], '9');
    }
});

test('the sign-in callback: a failed UserInfo request signs nobody in', async () => {
    const cases = [
        ['no connection', () => { throw new TypeError('fetch failed'); }, 503, 'temporarily_unavailable'],
        ['an error of LumoAuth', () => json({ error: 'server_error', error_description: WORDS }, 500, { 'Retry-After': '6' }), 503, 'temporarily_unavailable'],
        ['a refused token', () => json({ error: 'invalid_token', error_description: WORDS }, 401), 502, 'server_error'],
        ['an answer that names nobody', () => json({ email: 'a@acme.com' }), 502, 'server_error'],
    ];
    for (const [name, answer, status, code] of cases) {
        const lines = [];
        const mw = lumoAuthMiddleware({
            baseUrl: 'https://auth.example.com', organization: 'acme', clientId: 'app-1', clientSecret: 'shh_client_secret',
            logger: (line) => lines.push(line),
            fetch: async (url) => (String(url).endsWith('/userinfo') ? answer() : json({ access_token: 'at-secret', token_type: 'Bearer', expires_in: 3600 })),
        });
        const req = callbackRequest();
        const out = await run(mw, req);
        assert.equal(out.status, status, name);
        assert.equal(out.body.error, code, name);
        assert.equal(out.redirect, null, name);
        assert.equal(req.session.__lumoAuth.tokens, undefined, name);
        assert.equal(req.session.__lumoAuth.user, undefined, name);
        assert.ok(!JSON.stringify(out).includes(WORDS), name);
        assert.equal(lines.length, 1, name);
        assert.ok(!lines[0].includes('at-secret'), lines[0]);
        if (name === 'an error of LumoAuth') assert.equal(out.headers['Retry-After'], '6');
    }
});

const sessionWith = (expiresAt) => ({
    __lumoAuth: {
        user: { sub: 'u-1' },
        tokens: { access_token: 'at-old', refresh_token: 'rt-old', token_type: 'Bearer', expires_at: expiresAt, scope: 'openid' },
    },
});
const pageRequest = (session) => ({ url: '/app', path: '/app', method: 'GET', query: {}, headers: {}, session });

test('session renewal: a refused refresh token ends the session, and the caller gets 401', async () => {
    {
        const { mw, lines } = middleware(() => json({ error: 'invalid_grant' }, 400));
        const req = pageRequest(sessionWith(now() - 10));
        const out = await run(mw, req);
        assert.equal(out.nextCalled, true);
        assert.equal(req.user, undefined);
        assert.equal(req.session.__lumoAuth.tokens, undefined);
        assert.equal(req.session.__lumoAuth.user, undefined);
        assert.equal(lines.length, 0);
        const guarded = await run(requireAuth(), req);
        assert.equal(guarded.status, 401);
        assert.deepEqual(guarded.body, { error: 'unauthenticated' });
    }
});

test('session renewal: a refused client secret or an answer without a token is 502, and the session stays', async () => {
    const failures = [
        () => json({ error: 'invalid_client', error_description: WORDS }, 401),
        () => json({ error: 'unauthorized_client', error_description: WORDS }, 400),
        () => json({ error: 'not_found', error_description: WORDS }, 404),
        () => new Response('<html>', { status: 200 }),
        () => json({ token_type: 'Bearer', expires_in: 3600 }),
    ];
    for (const [index, failure] of failures.entries()) {
        const { mw, lines } = middleware(failure);
        const session = sessionWith(now() - 10);
        const req = pageRequest(session);
        await run(mw, req);
        assert.equal(req.user, undefined, `case ${index}`);
        assert.equal(session.__lumoAuth.tokens.refresh_token, 'rt-old', `case ${index}`);
        assert.equal(lines.length, 1, `case ${index}`);
        const guarded = await run(requireAuth(), req);
        assert.equal(guarded.status, 502, `case ${index}`);
        assert.deepEqual(guarded.body, { error: 'server_error' });
        assert.equal(guarded.nextCalled, false);
    }
});

test('session renewal: an outage is 503 and the session stays', async () => {
    const outages = [
        () => json({ error: 'server_error', error_description: WORDS }, 500),
        () => new Response('down', { status: 503 }),
        () => json({ error: 'rate_limited' }, 429, { 'Retry-After': '4' }),
        () => { throw new TypeError('fetch failed'); },
    ];
    for (const outage of outages) {
        // The access token has expired: this request has no user, and the guard answers 503.
        const { mw, lines } = middleware(outage);
        const session = sessionWith(now() - 10);
        const req = pageRequest(session);
        const out = await run(mw, req);
        assert.equal(out.nextCalled, true, 'a page without a guard is still served');
        assert.equal(req.user, undefined);
        assert.equal(req.lumoAuth, undefined);
        assert.equal(session.__lumoAuth.tokens.refresh_token, 'rt-old', 'the session stays');
        assert.deepEqual(session.__lumoAuth.user, { sub: 'u-1' });
        assert.equal(lines.length, 1);
        assert.match(lines[0], /^\[lumoauth\] session renewal GET \/app: answered 503 temporarily_unavailable\./);
        assert.ok(!lines[0].includes('rt-old') && !lines[0].includes('at-old') && !lines[0].includes('shh_client_secret'));

        let hookAsked = false;
        const guarded = await run(requireAuth({ authorize: () => { hookAsked = true; return true; } }), req);
        assert.equal(guarded.status, 503);
        assert.deepEqual(guarded.body, { error: 'temporarily_unavailable' });
        assert.equal(guarded.headers['Cache-Control'], 'no-store');
        assert.equal(guarded.nextCalled, false);
        assert.equal(hookAsked, false);

        // LumoAuth answers again: the same session is renewed and the person is signed in.
        const back = middleware(() => json({ access_token: 'at-new', token_type: 'Bearer', expires_in: 3600 }));
        const next = pageRequest(session);
        await run(back.mw, next);
        assert.deepEqual(next.user, { sub: 'u-1' });
        assert.equal(session.__lumoAuth.tokens.access_token, 'at-new');
        assert.equal((await run(requireAuth(), next)).nextCalled, true);
    }

    // The access token is still valid for some seconds: the request goes on with it.
    const { mw, lines } = middleware(outages[0]);
    const req = pageRequest(sessionWith(now() + 30));
    await run(mw, req);
    assert.deepEqual(req.user, { sub: 'u-1' });
    assert.equal(req.session.__lumoAuth.tokens.access_token, 'at-old');
    assert.equal((await run(requireAuth(), req)).nextCalled, true);
    assert.equal(lines.length, 1);
});
