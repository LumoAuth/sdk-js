// jit.redeem() counts one use of a JIT grant and returns only when LumoAuth
// counted it. The cases come from sdk-contract/vectors/jit-redeem.json.
//
// Skips the vector cases when the contract is not checked out next to
// sdk-js (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import * as sdk from '../dist/index.mjs';

const { HttpClient, JitModule, LumoAuthValidationError, LumoAuthApprovalDeniedError, callDigest } = sdk;

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/jit-redeem.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/jit-redeem.json'), 'utf8')) : { request_cases: [], answer_cases: [] };

const BASE = 'https://app.lumoauth.dev';
const URL_OF_ROUTE = `${BASE}/orgs/acme/api/v1/jit/redeem`;
const AGENT_TOKEN = 'agent-access-token';
const DIGEST = 'cdb69efee075576200f287e74c491964f528c8adb20ba9aaaad28df9db5d4652';

/** A JIT module whose server answers `steps` in order (the last one repeats). */
function recording(steps = [{ status: 200, body: { redeemed: true, use: 1 } }], config = {}) {
    const calls = [];
    let next = 0;
    const http = new HttpClient({
        baseUrl: BASE,
        token: AGENT_TOKEN,
        ...config,
        fetch: async (url, init) => {
            calls.push({
                url: String(url),
                method: init.method,
                headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
                body: init.body ? JSON.parse(init.body) : undefined,
                redirect: init.redirect,
            });
            const step = steps[Math.min(next++, steps.length - 1)];
            if (step.transport_error) throw new TypeError('fetch failed');
            return new Response(JSON.stringify(step.body), { status: step.status, headers: { 'Content-Type': 'application/json', ...(step.headers ?? {}) } });
        },
    });
    return { mod: new JitModule(http, 'acme'), calls };
}

/** The vector's input (snake_case) as the SDK's request. */
function request(input) {
    const req = {};
    if ('token' in input) req.token = input.token;
    if ('grant_id' in input) req.grantId = input.grant_id;
    if ('call_sha256' in input) req.callSha256 = input.call_sha256;
    if ('amount' in input) req.amount = input.amount;
    if ('currency' in input) req.currency = input.currency;
    return req;
}

test('the route is POST /orgs/{orgId}/api/v1/jit/redeem', { skip }, () => {
    assert.equal(vector.route, 'jit.redeem');
    assert.deepEqual(sdk.ROUTES['jit.redeem'], { method: 'POST', path: '/orgs/{orgId}/api/v1/jit/redeem' });
});

for (const c of vector.request_cases) {
    test(`jit.redeem request: ${c.name}`, { skip }, async () => {
        const { mod, calls } = recording();
        const outcome = await mod.redeem(request(c.input)).then((value) => ({ value }), (error) => ({ error }));
        if (c.raises) {
            assert.equal(outcome.value, undefined);
            assert.equal(outcome.error?.name, c.raises, String(outcome.error));
            assert.ok(outcome.error instanceof sdk[c.raises]);
            assert.equal(calls.length, c.requests);
            return;
        }
        assert.ok(outcome.value, `redeem must return, got ${outcome.error}`);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, 'POST');
        assert.equal(calls[0].url, URL_OF_ROUTE);
        assert.deepEqual(calls[0].body, c.body);
        if ('token' in c.input) {
            // The JIT token is the only credential of the request.
            assert.equal(calls[0].headers.authorization, c.authorization);
            assert.ok(!('grant_id' in calls[0].body));
        } else {
            assert.equal(calls[0].headers.authorization, `Bearer ${AGENT_TOKEN}`);
        }
        assert.ok(!('dpop' in calls[0].headers));
        assert.ok(!('x-api-key' in calls[0].headers));
    });
}

for (const [index, c] of vector.answer_cases.entries()) {
    const title = c.transport_error ? 'a transport error' : `${c.status} ${JSON.stringify(c.body).slice(0, 60)}`;
    test(`jit.redeem answer ${index + 1}: ${title}`, { skip }, async () => {
        // A second answer would be a redemption: it must never be asked for.
        const { mod, calls } = recording([c.transport_error ? { transport_error: true } : c, { status: 200, body: { redeemed: true, use: 2 } }]);
        const outcome = await mod.redeem({ token: 'JIT_TOKEN' }).then((value) => ({ value }), (error) => ({ error }));
        assert.equal(calls.length, c.requests ?? 1, 'one request, and no retry');
        if (c.returns) {
            assert.ok(outcome.value, `redeem must return, got ${outcome.error}`);
            assert.equal(outcome.value.redeemed, true);
            assert.equal(outcome.value.use, c.returns.use);
            assert.equal(outcome.value.maxUses, c.returns.max_uses);
            assert.equal(outcome.value.usesRemaining, c.returns.uses_remaining);
            assert.equal(outcome.value.grantId, c.body.grant_id);
            assert.equal(outcome.value.agentId, c.body.agent_id);
            assert.equal(outcome.value.taskId, c.body.task_id);
            assert.equal(outcome.value.expiresAt, c.body.expires_at);
            return;
        }
        assert.equal(outcome.value, undefined, 'redeem must not return a result');
        assert.equal(outcome.error?.name, c.raises, String(outcome.error));
        assert.ok(outcome.error instanceof sdk[c.raises]);
        if (c.code) assert.equal(outcome.error.code, c.code);
        if ('retry_after' in c) assert.equal(outcome.error.retryAfter, c.retry_after);
        if (c.status >= 400) {
            assert.equal(outcome.error.statusCode, c.status);
            assert.deepEqual(outcome.error.body, c.body);
            if (c.body.error_description) assert.equal(outcome.error.message, c.body.error_description);
            if (c.body.limit) assert.deepEqual(outcome.error.limit, c.body.limit);
        }
    });
}

test('the JIT token form sends no credential of the client: no key, no DPoP proof, no client header', async () => {
    const dpop = {
        async proof() {
            throw new Error('a DPoP proof must not be made for a JIT token');
        },
        isBound: () => true,
    };
    const withDpop = recording(undefined, { dpop, headers: { Authorization: 'Bearer from-default-headers', 'X-API-Key': 'lmk_default', 'X-Trace': 'kept' } });
    await withDpop.mod.redeem({ token: 'JIT_TOKEN', callSha256: DIGEST });
    assert.equal(withDpop.calls[0].headers.authorization, 'Bearer JIT_TOKEN');
    assert.ok(!('dpop' in withDpop.calls[0].headers));
    assert.ok(!('x-api-key' in withDpop.calls[0].headers));
    assert.equal(withDpop.calls[0].headers['x-trace'], 'kept');

    // A client with an organization API key, or with a token function, does not ask for its own credential.
    let asked = 0;
    const withKey = recording(undefined, { token: () => ((asked += 1), 'own-token'), apiKey: 'lmk_org_key' });
    await withKey.mod.redeem({ token: 'JIT_TOKEN' });
    assert.equal(asked, 0);
    assert.equal(withKey.calls[0].headers.authorization, 'Bearer JIT_TOKEN');
    assert.ok(!JSON.stringify(withKey.calls[0]).includes('lmk_org_key'));
    assert.deepEqual(withKey.calls[0].body, {});

    // A client with Basic credentials does not send them with the JIT token.
    const withBasic = recording(undefined, { token: undefined, basic: { username: 'client', password: 'secret-value' } });
    await withBasic.mod.redeem({ token: 'JIT_TOKEN' });
    assert.equal(withBasic.calls[0].headers.authorization, 'Bearer JIT_TOKEN');
});

test('the JIT token goes to LumoAuth and on a custom domain to that domain', async () => {
    const custom = recording(undefined, { baseUrl: undefined, customDomain: 'auth.acme.com' });
    await custom.mod.redeem({ token: 'JIT_TOKEN' });
    assert.equal(custom.calls[0].url, 'https://auth.acme.com/api/v1/jit/redeem');
});

test('the agent form needs a grant ID, and the two forms do not mix', async () => {
    for (const bad of [{}, { grantId: '' }, { grantId: 7 }, { grantId: null, callSha256: DIGEST }, undefined, null, 'grant']) {
        const { mod, calls } = recording();
        await assert.rejects(mod.redeem(bad), LumoAuthValidationError, JSON.stringify(bad));
        assert.equal(calls.length, 0);
    }
    for (const bad of [{ token: '' }, { token: 7 }, { token: 'JIT_TOKEN', grantId: 'g1' }]) {
        const { mod, calls } = recording();
        await assert.rejects(mod.redeem(bad), LumoAuthValidationError, JSON.stringify(bad));
        assert.equal(calls.length, 0);
    }
    const { mod, calls } = recording();
    await mod.redeem({ grantId: 'g1' });
    assert.deepEqual(calls[0].body, { grant_id: 'g1' });
    assert.equal(calls[0].headers.authorization, `Bearer ${AGENT_TOKEN}`);
});

test('the digest: 64 lower-case hex characters, or computed from the call', async () => {
    for (const callSha256 of [DIGEST.toUpperCase(), DIGEST.slice(1), `${DIGEST}0`, '', 7, `sha256:${DIGEST}`.slice(0, 64), ` ${DIGEST.slice(1)}`]) {
        const { mod, calls } = recording();
        await assert.rejects(mod.redeem({ token: 'JIT_TOKEN', callSha256 }), LumoAuthValidationError, String(callSha256));
        assert.equal(calls.length, 0);
    }
    const args = { order_id: 'order_8841', amount: '50.00', currency: 'USD' };
    assert.equal(callDigest('create_refund', args), DIGEST);
    const { mod, calls } = recording();
    await mod.redeem({ token: 'JIT_TOKEN', call: { name: 'create_refund', arguments: args } });
    assert.deepEqual(calls[0].body, { call_sha256: DIGEST });
    // Only the digest goes out, never the arguments.
    assert.ok(!JSON.stringify(calls[0].body).includes('order_8841'));

    // Both given: they must agree.
    const same = recording();
    await same.mod.redeem({ token: 'JIT_TOKEN', callSha256: DIGEST, call: { name: 'create_refund', arguments: args } });
    assert.deepEqual(same.calls[0].body, { call_sha256: DIGEST });
    const other = recording();
    await assert.rejects(other.mod.redeem({ token: 'JIT_TOKEN', callSha256: DIGEST, call: { name: 'create_refunds', arguments: args } }), LumoAuthValidationError);
    assert.equal(other.calls.length, 0);
    // A call that has no digest is refused.
    for (const call of [{ name: '' }, { name: 'x'.repeat(129) }, { name: 't', arguments: [] }, { name: 't', arguments: { at: new Date(0) } }, 'create_refund']) {
        const bad = recording();
        await assert.rejects(bad.mod.redeem({ token: 'JIT_TOKEN', call }), LumoAuthValidationError, JSON.stringify(call));
        assert.equal(bad.calls.length, 0);
    }
});

test('the amount is a decimal string with a currency in upper case', async () => {
    for (const bad of [
        { amount: 50 },
        { amount: 50.5, currency: 'USD' },
        { amount: '50,00', currency: 'USD' },
        { amount: '', currency: 'USD' },
        { amount: '5e1', currency: 'USD' },
        { amount: '-5.00', currency: 'USD' },
        { amount: '50.00' },
        { amount: '50.00', currency: 'usd' },
        { amount: '50.00', currency: 'US' },
        { amount: '50.00', currency: 840 },
        { currency: 'dollars' },
    ]) {
        const { mod, calls } = recording();
        await assert.rejects(mod.redeem({ token: 'JIT_TOKEN', ...bad }), LumoAuthValidationError, JSON.stringify(bad));
        assert.equal(calls.length, 0);
    }
    const { mod, calls } = recording();
    await mod.redeem({ grantId: 'g1', amount: '50.00', currency: 'USD' });
    assert.deepEqual(calls[0].body, { grant_id: 'g1', amount: '50.00', currency: 'USD' });
});

test('nothing but 200 with redeemed: true is a redemption', async () => {
    for (const step of [
        { status: 200, body: { redeemed: 1 } },
        { status: 200, body: { redeemed: null } },
        { status: 200, body: [{ redeemed: true }] },
        { status: 200, body: 'true' },
        { status: 202, body: { redeemed: true } },
        { status: 500, body: { error: 'server_error' } },
        { status: 503, body: { redeemed: false, error: 'temporarily_unavailable' } },
    ]) {
        const { mod, calls } = recording([step, { status: 200, body: { redeemed: true } }]);
        const outcome = await mod.redeem({ token: 'JIT_TOKEN' }).then((value) => ({ value }), (error) => ({ error }));
        assert.equal(outcome.value, undefined, JSON.stringify(step));
        assert.ok(outcome.error instanceof sdk.LumoAuthError, `${JSON.stringify(step)}: ${outcome.error}`);
        if (step.status < 300) assert.ok(outcome.error instanceof LumoAuthApprovalDeniedError);
        assert.equal(calls.length, 1, `one request for ${JSON.stringify(step)}`);
    }
});

test('no error of jit.redeem shows the JIT token', async () => {
    const secret = 'eyJhbGciOiJSUzI1NiJ9.jit-token-payload.signature-value';
    for (const step of [{ status: 401, body: { redeemed: false, error: 'invalid_token' } }, { status: 200, body: { redeemed: false } }, { transport_error: true }]) {
        const { mod } = recording([step]);
        const error = await mod.redeem({ token: secret }).catch((e) => e);
        const shown = `${error.message}\n${error.stack}\n${inspect(error, { depth: 6 })}\n${JSON.stringify(error)}`;
        assert.ok(!shown.includes(secret), `${JSON.stringify(step)} shows the token`);
        assert.ok(!shown.includes('jit-token-payload'));
    }
});

test('an aborted call rejects with the reason of the signal', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stopped by the caller'));
    const { mod } = recording([{ transport_error: true }]);
    await assert.rejects(mod.redeem({ token: 'JIT_TOKEN', signal: controller.signal }), /stopped by the caller/);
});
