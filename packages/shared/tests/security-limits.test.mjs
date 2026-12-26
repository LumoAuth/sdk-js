// Limits and refusals of the shared transport: path parameters that would
// change the route, credentials that cannot travel in a header, answers
// without an end, the lifetime of signing keys and the size of RSA keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { inspect } from 'node:util';

import * as shared from '../dist/index.mjs';

const {
    AbacModule, ApprovalsModule, AuthModule, HttpClient, JitModule, McpModule, PermissionsModule,
    LumoAuthConfigError, LumoAuthNetworkError, LumoAuthValidationError,
    authorizedFetch, signJws, verifyJwsSignature, withoutCredentials,
} = shared;

const BASE = 'https://app.lumoauth.dev';
const ISSUER = `${BASE}/orgs/acme/api/v1`;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** An HttpClient that records its requests. */
function client(answer = () => json({}), options = {}) {
    const calls = [];
    const http = new HttpClient({ baseUrl: BASE, orgId: 'acme', token: 'user-token', fetch: async (url, init) => { calls.push({ url: String(url), init }); return answer(calls.length); }, ...options });
    return { http, calls };
}

test('a path parameter "." or ".." is refused before any request, and the message names it', async () => {
    const { http, calls } = client();
    const approvals = new ApprovalsModule(http, 'acme');
    const abac = new AbacModule(http, 'acme');
    const jit = new JitModule(http, 'acme');
    for (const send of [
        () => approvals.getStatus('..'),
        () => approvals.getStatus('.'),
        () => approvals.redeem('..'),
        () => abac.setUserAttribute('..', 'clearance', 1),
        () => abac.setResourceAttribute('..', '..', 'clearance', 1),
        () => jit.getRequestStatus('..'),
    ]) {
        await assert.rejects(async () => send(), (error) => error instanceof LumoAuthValidationError && error.issues.length === 1 && typeof error.issues[0].field === 'string');
    }
    assert.equal(calls.length, 0);
    await approvals.getStatus('a..b').catch(() => undefined);
    assert.equal(calls.length, 1, 'dots inside a value are allowed');
});

test('a credential with a line break, a control character or a character outside ASCII is refused, without its value', async () => {
    for (const value of ['lmk_SECRETVALUE\n', 'lmk_SECRET\r\nX-Other: 1', 'lmk_SECRET\u0000VALUE', 'lmk_SECRETVALUÉ', 'lmk_SECRET VALUE']) {
        for (const options of [{ token: undefined, apiKey: value }, { token: value }, { token: () => value }, { token: undefined, apiKey: () => value }]) {
            const calls = [];
            const send = async () => {
                const http = new HttpClient({ baseUrl: BASE, orgId: 'acme', fetch: async (...args) => { calls.push(args); return json({}); }, ...options });
                await http.get('/api/v1/x');
            };
            await assert.rejects(send, (error) => {
                assert.ok(error instanceof LumoAuthConfigError, String(error));
                assert.doesNotMatch(inspect(error, { depth: 9 }), /SECRET/);
                return true;
            });
            assert.equal(calls.length, 0);
        }
    }
    const auth = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'app', fetch: async () => assert.fail('a request') });
    await assert.rejects(auth.exchangeCodeForTokens({ code: 'c', codeVerifier: 'v', redirectUri: 'https://a.example/cb', clientSecret: 'app-SECRET\n' }), (error) => error instanceof LumoAuthConfigError && !/SECRET/.test(inspect(error)));
    for (const accessToken of ['', 'at\n']) assert.throws(() => authorizedFetch({ accessToken }), LumoAuthConfigError);
});

test('an empty access token does not fall back to the API key', async () => {
    const { http, calls } = client(undefined, { token: () => '', apiKey: 'lmk_service' });
    await assert.rejects(http.get('/api/v1/x'), /No access token/);
    assert.equal(calls.length, 0);
});

test('an empty subject is refused; a subject that was left out is the signed-in user', async () => {
    const { http, calls } = client(() => json({ allowed: true, permission: 'doc.read' }));
    const permissions = new PermissionsModule(http, 'acme');
    for (const subject of [{ userId: '' }, { userId: '  ' }, { userId: null }, { agentId: '' }, { userId: '', agentId: 'agt_1' }]) {
        await assert.rejects(async () => permissions.check('doc.read', undefined, subject), LumoAuthValidationError, JSON.stringify(subject));
    }
    assert.equal(calls.length, 0);
    await permissions.check('doc.read').catch(() => undefined);
    assert.equal(calls.length, 1);
    const mcp = new McpModule({ http, baseUrl: BASE, orgId: 'acme' });
    await assert.rejects(async () => mcp.authorizeTool({ server: 'files', tool: 'read', subject: { type: 'user', id: ' ' } }));
    assert.equal(calls.length, 1);
});

/** An answer with `count` times `chunk` as its body, or with a body that never comes. */
function streamed(chunk, count) {
    return new Response(new ReadableStream({
        async pull(controller) {
            if (!chunk) await new Promise(() => undefined);
            if (count-- > 0) controller.enqueue(chunk);
            else controller.close();
        },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

test('an answer above the size limit is not read to its end', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    const { http } = client(() => streamed(chunk, 40));
    await assert.rejects(http.get('/api/v1/x'), (error) => error instanceof LumoAuthNetworkError && /larger than/.test(error.message));
});

test('the timeout covers the body', async () => {
    const { http } = client(() => streamed(), { timeout: 60 });
    await assert.rejects(http.get('/api/v1/x'), (error) => error instanceof LumoAuthNetworkError && /timed out/.test(error.message));
});

// ── Signing keys of the issuer (JARM) ─────────────────────────────────

const now = () => Math.floor(Date.now() / 1000);
function key(kid, bits = 2048) {
    const pair = generateKeyPairSync('rsa', { modulusLength: bits });
    return { kid, private: pair.privateKey.export({ format: 'jwk' }), public: { ...pair.publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } };
}
function issuer(keys) {
    const state = { keys: keys.map((k) => k.public), down: false, reads: 0, padding: '' };
    const auth = new AuthModule({
        baseUrl: BASE, orgId: 'acme', clientId: 'web-app',
        fetch: async (url) => {
            if (String(url).endsWith('/openid-configuration')) return json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json`, padding: state.padding });
            state.reads++;
            await new Promise((r) => setImmediate(r));
            if (state.down) throw new TypeError('fetch failed');
            return json({ keys: state.keys });
        },
    });
    return { auth, state };
}
const answerJwt = (k, header = {}) =>
    signJws({ kid: k.kid, ...header }, { iss: ISSUER, aud: 'web-app', exp: now() + 7200, iat: now(), code: 'c', state: 's' }, k.private, 'RS256');

test('a signing key that the issuer removed stops working after 10 minutes', async (t) => {
    const old = key('old'), next = key('next');
    const { auth, state } = issuer([old]);
    const response = await answerJwt(old);
    await auth.verifyAuthorizationResponse(response);
    state.keys = [next.public];
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
    await assert.rejects(auth.verifyAuthorizationResponse(response), LumoAuthValidationError);
});

test('while the keys cannot be read, the old ones work for one hour and no longer', async (t) => {
    const k = key('k1');
    const { auth, state } = issuer([k]);
    const response = await answerJwt(k);
    await auth.verifyAuthorizationResponse(response);
    state.down = true;
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start + 50 * 60_000 });
    await auth.verifyAuthorizationResponse(response);
    await auth.verifyAuthorizationResponse(response);
    assert.equal(state.reads, 2, 'a failed read is remembered for 30 seconds');
    t.mock.timers.setTime(start + 61 * 60_000);
    await assert.rejects(auth.verifyAuthorizationResponse(response), (error) => !(error instanceof LumoAuthValidationError));
});

test('concurrent callers share one read of the keys', async () => {
    const k = key('k1');
    const { auth, state } = issuer([k]);
    const response = await answerJwt(k);
    await Promise.all(Array.from({ length: 5 }, () => auth.verifyAuthorizationResponse(response)));
    assert.equal(state.reads, 1);
});

test('a discovery document above 1 MiB is refused', async () => {
    const k = key('k1');
    const { auth, state } = issuer([k]);
    state.padding = 'x'.repeat(1024 * 1024);
    await assert.rejects(auth.verifyAuthorizationResponse(await answerJwt(k)), /larger than/);
});

test('an authorization response with an unknown critical header is refused', async () => {
    const k = key('k1');
    const { auth } = issuer([k]);
    await assert.rejects(auth.verifyAuthorizationResponse(await answerJwt(k, { crit: ['b64'], b64: false })), LumoAuthValidationError);
});

test('an RSA key outside 2048 to 8192 bits is refused before the signature is checked', async () => {
    const small = key('small', 1024);
    await assert.rejects(issuer([small]).auth.verifyAuthorizationResponse(await answerJwt(small)));
    const subtle = globalThis.crypto.subtle;
    const importKey = subtle.importKey;
    let imported = 0;
    subtle.importKey = function (...args) { imported++; return importKey.apply(this, args); };
    try {
        const big = { kty: 'RSA', e: 'AQAB', n: Buffer.alloc(4096, 0xff).toString('base64url') };
        const jws = { header: { alg: 'RS256' }, payload: {}, signingInput: 'a.b', signature: new Uint8Array(4096) };
        assert.equal(await verifyJwsSignature(jws, big, 'RS256').catch(() => false), false);
        assert.equal(imported, 0);
    } finally {
        delete subtle.importKey;
        if (subtle.importKey !== importKey) subtle.importKey = importKey;
    }
});

// ── What an error and a log line hold ─────────────────────────────────

test('a malformed answer is not in the error, only the names of its members', async () => {
    const auth = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'app', fetch: async () => json({ device_code: 'dc-SECRET', user_code: 7 }) });
    await assert.rejects(auth.deviceAuthorization(), (error) => {
        assert.doesNotMatch(inspect(error, { depth: 9 }) + JSON.stringify(error.issues ?? ''), /dc-SECRET/);
        assert.deepEqual(error.issues, [{ members: ['device_code', 'user_code'] }]);
        return true;
    });
    const par = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'app', fetch: async () => json({ request_uri: { v: 'ru-SECRET' } }, 201) });
    await assert.rejects(par.pushAuthorizationRequest({ redirect_uri: 'https://a.example/cb' }), (error) => !/ru-SECRET/.test(inspect(error, { depth: 9 })));
});

test('a credential in JSON form is removed from a log line', () => {
    const line = withoutCredentials('bad {"client_secret":"hunter2","refresh_token" : "abc\\"def","device_code":"dc"} {\\"api_key\\":\\"nested\\"} client_secret=hunter2 {"access_token":"cut');
    assert.doesNotMatch(line, /hunter2|abc|def|"dc"|nested|"cut/);
    assert.match(line, /client_secret/, 'the name stays');
});
