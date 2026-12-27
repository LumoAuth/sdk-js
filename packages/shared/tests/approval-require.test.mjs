// approvals.require() returns only an approval, requestAndWait() returns the
// outcome as a value, and no yes/no helper reads a failed call as permission.
// The cases come from sdk-contract/vectors/approval-require.json.
//
// Skips when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import * as sdk from '../dist/index.mjs';

const {
    HttpClient,
    ApprovalsModule,
    AgentsModule,
    McpModule,
    PermissionsModule,
    JitModule,
    pollTokenEndpoint,
    LumoAuthValidationError,
    LumoAuthApprovalDeniedError,
    LumoAuthApprovalTimeoutError,
    LumoAuthNetworkError,
} = sdk;

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/approval-require.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/approval-require.json'), 'utf8')) : { cases: [], allowed_answers: { cases: [] } };

const BASE = 'https://app.lumoauth.dev';
const REQ = { taskId: 'wire-1', reason: 'Wire $4,500 to vendor INV-7741', impact: 'high', onBehalfOf: 'ada@acme.com' };

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function answer(step) {
    if (step.transport_error) throw new TypeError('fetch failed');
    return jsonResponse(step.body, step.status);
}

/** An approvals module whose server plays one case of the vector. */
function play(c) {
    const calls = [];
    let poll = 0;
    const http = new HttpClient({
        baseUrl: BASE,
        token: 'agent-tok',
        fetch: async (url, init) => {
            calls.push({ url: String(url), method: init.method });
            // require() redeems one use after the approval.
            if (String(url).endsWith('/redeem')) return jsonResponse({ redeemed: true, use: 1, max_uses: 1, uses_remaining: 0 });
            if (init.method === 'POST') return answer(c.create);
            // The last poll answer repeats until the wait ends.
            return answer(c.polls[Math.min(poll++, c.polls.length - 1)]);
        },
    });
    return { mod: new ApprovalsModule(http, 'acme'), calls };
}

const options = (c) => ({ ...REQ, pollIntervalMs: 1, timeoutMs: c.wait_ends ? 1 : 2_000 });

for (const c of vector.cases) {
    test(`require: ${c.name}`, { skip }, async () => {
        const { mod, calls } = play(c);
        const outcome = await mod.require(options(c)).then(
            (value) => ({ value }),
            (error) => ({ error }),
        );
        if (c.require.returns) {
            assert.ok(outcome.value, `require must return, got ${outcome.error}`);
            assert.equal(outcome.value.status, 'approved');
            assert.equal(outcome.value.approved, true);
            assert.equal(outcome.value.token, c.require.returns.token);
            assert.equal(outcome.value.taskId, c.require.returns.task_id);
            assert.equal(outcome.value.impact, 'high');
            assert.equal(outcome.value.respondedAt, '2026-12-24T10:00:00Z');
            assert.deepEqual(outcome.value.approvedBy, { userId: 7, email: null });
            // One use is spent before require returns, and the result carries it.
            assert.deepEqual(outcome.value.redemption, { redeemed: true, use: 1, maxUses: 1, usesRemaining: 0 });
            assert.equal(calls.filter((call) => call.url.endsWith('/redeem')).length, 1);
            assert.ok(calls.at(-1).url.endsWith(`/agents/me/approvals/${c.require.returns.token}/redeem`));
            return;
        }
        assert.equal(outcome.value, undefined, 'require must not return a result');
        assert.equal(outcome.error?.name, c.require.raises, String(outcome.error));
        assert.ok(outcome.error instanceof sdk[c.require.raises]);
        // Nothing is redeemed without an approval.
        assert.ok(!calls.some((call) => call.url.endsWith('/redeem')), 'no redemption without an approval');
        if (c.require.reason) assert.equal(outcome.error.reason, c.require.reason);
        if (c.polls.length === 0) {
            assert.ok(!calls.some((call) => call.method === 'GET'), 'nothing is polled');
        }
    });

    test(`requestAndWait: ${c.name}`, { skip }, async () => {
        const { mod, calls } = play(c);
        const outcome = await mod.requestAndWait({ ...options(c), redeem: true }).then(
            (value) => ({ value }),
            (error) => ({ error }),
        );
        // requestAndWait never redeems, whatever the caller passes.
        assert.ok(!calls.some((call) => call.url.endsWith('/redeem')), 'requestAndWait does not redeem');
        if (c.requestAndWait.returns) {
            assert.ok(outcome.value, `requestAndWait must return, got ${outcome.error}`);
            assert.equal(outcome.value.status, c.requestAndWait.returns.status);
            assert.equal(outcome.value.approved, c.requestAndWait.returns.approved);
            return;
        }
        assert.equal(outcome.value, undefined, 'requestAndWait must not return a result');
        assert.equal(outcome.error?.name, c.requestAndWait.raises, String(outcome.error));
        if (c.requestAndWait.reason) assert.equal(outcome.error.reason, c.requestAndWait.reason);
    });
}

test('the default wait outlasts the request', async (t) => {
    // The clock moves with each sleep, and nothing waits for real.
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(globalThis, 'setTimeout', (done, ms) => {
        // The poll sleeps for 1,000 ms; any other timer is a request timeout.
        if (ms === 1_000) {
            now += ms;
            queueMicrotask(done);
        }
        return 0;
    });
    const pending = { create: { status: 201, body: { approval_token: 'apt_1', status: 'pending' } }, polls: [{ status: 200, body: { status: 'pending' } }] };
    const waited = async (run) => {
        const start = now;
        assert.equal((await run()).status, 'pending');
        return now - start;
    };
    const { mod } = play(pending);
    assert.equal(await waited(() => mod.requestAndWait({ ...REQ, pollIntervalMs: 1_000 })), 125_000);
    assert.equal(await waited(() => mod.requestAndWait({ ...REQ, pollIntervalMs: 1_000, expiresIn: 300 })), 305_000);
    // LumoAuth raises a value below 60 to 60.
    assert.equal(await waited(() => mod.requestAndWait({ ...REQ, pollIntervalMs: 1_000, expiresIn: 30 })), 65_000);
    assert.equal(await waited(() => mod.wait('apt_1', { pollIntervalMs: 1_000 })), 125_000);
});

test('require: the errors carry the last result and name the status', { skip }, async () => {
    const byName = Object.fromEntries(vector.cases.map((c) => [c.name, c]));

    const denied = await play(byName.denied).mod.require(options(byName.denied)).catch((e) => e);
    assert.ok(denied instanceof LumoAuthApprovalDeniedError);
    assert.equal(denied.approval.status, 'denied');
    assert.equal(denied.approval.approved, false);
    assert.equal(denied.approval.token, 'apt_2');

    const expired = await play(byName.expired).mod.require(options(byName.expired)).catch((e) => e);
    assert.ok(expired instanceof LumoAuthApprovalTimeoutError);
    assert.equal(expired.approval.status, 'expired');

    const pending = await play(byName.wait_ends_while_pending).mod.require(options(byName.wait_ends_while_pending)).catch((e) => e);
    assert.ok(pending instanceof LumoAuthApprovalTimeoutError);
    assert.equal(pending.approval.status, 'pending');

    const unknown = await play(byName.unknown_status).mod.require(options(byName.unknown_status)).catch((e) => e);
    assert.ok(unknown instanceof LumoAuthApprovalDeniedError);
    assert.match(unknown.message, /"APPROVED"/);
    assert.equal(unknown.approval.approved, false);

    const missing = await play(byName.missing_status).mod.require(options(byName.missing_status)).catch((e) => e);
    assert.ok(missing instanceof LumoAuthApprovalDeniedError);
    assert.equal(missing.approval.approved, false);
});

test('require: a status that is not a string is never an approval', async () => {
    for (const status of [true, 1, null, ['approved'], { status: 'approved' }]) {
        const c = { create: { status: 201, body: { approval_token: 'apt', status: 'pending' } }, polls: [{ status: 200, body: { status } }] };
        const err = await play(c).mod.require(options(c)).catch((e) => e);
        assert.ok(err instanceof LumoAuthApprovalDeniedError, `status ${JSON.stringify(status)}: ${err}`);
        const value = await play(c).mod.requestAndWait(options(c)).catch((e) => e);
        assert.ok(value instanceof LumoAuthValidationError, `status ${JSON.stringify(status)}: ${value}`);
    }
});

test('create, require and requestAndWait validate before any request', async () => {
    const bad = [
        { ...REQ, taskId: '' },
        { ...REQ, taskId: undefined },
        { ...REQ, reason: '' },
        { ...REQ, impact: 'urgent' },
    ];
    for (const req of bad) {
        const c = { create: { status: 201, body: { approval_token: 'apt', status: 'pending' } }, polls: [{ status: 200, body: { status: 'approved' } }] };
        for (const call of ['create', 'require', 'requestAndWait']) {
            const { mod, calls } = play(c);
            const err = await mod[call](req).catch((e) => e);
            assert.ok(err instanceof LumoAuthValidationError, `${call} ${JSON.stringify(req)}: ${err}`);
            assert.equal(calls.length, 0, 'no request is sent');
        }
    }
});

test('require: an aborted wait rejects with the signal reason and returns nothing', async () => {
    const c = { create: { status: 201, body: { approval_token: 'apt', status: 'pending' } }, polls: [{ status: 200, body: { status: 'pending' } }] };
    const controller = new AbortController();
    const { mod } = play(c);
    const waiting = mod.require({ ...REQ, pollIntervalMs: 5, timeoutMs: 60_000, signal: controller.signal }).then(
        (value) => ({ value }),
        (error) => ({ error }),
    );
    setTimeout(() => controller.abort(new Error('stopped by the caller')), 20);
    const outcome = await waiting;
    assert.equal(outcome.value, undefined);
    assert.equal(outcome.error.message, 'stopped by the caller');
});

test('wait and getStatus return the last status as a value, with the approved predicate', async () => {
    const c = { create: { status: 201, body: {} }, polls: [{ status: 200, body: { status: 'denied', approval_token: 'apt_9' } }] };
    const { mod } = play(c);
    const waited = await mod.wait('apt_9', { pollIntervalMs: 1 });
    assert.equal(waited.status, 'denied');
    assert.equal(waited.approved, false);

    const odd = { create: { status: 201, body: {} }, polls: [{ status: 200, body: { status: 'APPROVED' } }] };
    const status = await play(odd).mod.getStatus('apt_9');
    assert.equal(status.approved, false);
    assert.notEqual(status.status, 'approved');
});

test('the deprecated agents.requireApproval follows require', async () => {
    const c = { create: { status: 201, body: { approval_token: 'apt', status: 'pending' } }, polls: [{ status: 200, body: { status: 'denied' } }] };
    const http = new HttpClient({
        baseUrl: BASE,
        token: 'agent-tok',
        fetch: async (url, init) => (init.method === 'POST' ? answer(c.create) : answer(c.polls[0])),
    });
    const err = await new AgentsModule(http, 'acme').requireApproval({ ...REQ, pollIntervalMs: 1 }).catch((e) => e);
    assert.ok(err instanceof LumoAuthApprovalDeniedError);
});

// ── Yes/no helpers ────────────────────────────────────────────────────

function client(step, extra) {
    // `extra`: members that a helper's answer schema requires next to `allowed`.
    const body = extra && step.body && !Array.isArray(step.body) ? { ...extra, ...step.body } : step.body;
    return new HttpClient({ baseUrl: BASE, token: 'tok', fetch: async () => answer({ ...step, body }) });
}

const HELPERS = {
    'agents.isAllowed': (http) => new AgentsModule(http, 'acme').isAllowed('wires:send'),
    'agents.ask().allowed': async (http) => (await new AgentsModule(http, 'acme').ask('wires:send')).allowed,
    'agents.authorizeMcpTool().allowed': async (http) => (await new AgentsModule(http, 'acme').authorizeMcpTool('mcp_1', 'send')).allowed,
    'mcp.authorizeTool().allowed': async (http) =>
        (
            await new McpModule({ baseUrl: BASE, orgId: 'acme', token: () => 'tok', http }).authorizeTool({
                serverId: 'mcp_1',
                subject: { type: 'agent', id: 'agt_1' },
                tool: 'send',
            })
        ).allowed,
    'permissions.check': (http) => new PermissionsModule(http, { cache: false }).check('wires.send'),
};
const EXTRA = { 'permissions.check': { permission: 'wires.send' } };

for (const [name, helper] of Object.entries(HELPERS)) {
    for (const c of vector.allowed_answers.cases) {
        const label = c.transport_error ? 'transport error' : `${c.status} ${JSON.stringify(c.body)}`;
        test(`${name}: ${label} is ${c.helper}`, { skip }, async () => {
            const outcome = await helper(client(c, EXTRA[name])).then(
                (value) => ({ value }),
                (error) => ({ error }),
            );
            if (c.helper === true) {
                assert.equal(outcome.value, true);
                return;
            }
            // Never true: false, or an error.
            assert.notEqual(outcome.value, true);
            if (c.helper === 'raise') {
                assert.ok(outcome.error, 'the helper must throw');
                if (c.transport_error) assert.ok(outcome.error instanceof LumoAuthNetworkError);
                if (c.body?.error === 'budget_exceeded') assert.equal(outcome.error.name, 'LumoAuthBudgetExceededError');
                return;
            }
            if (outcome.error) {
                // A helper with a strict answer schema throws for another shape.
                assert.ok(outcome.error instanceof LumoAuthValidationError, String(outcome.error));
            } else {
                assert.equal(outcome.value, false);
            }
        });
    }
}

test('agents.isAllowed and ask: every answer that is not the boolean true is false', async () => {
    for (const body of [{ allowed: 'true' }, { allowed: 1 }, {}, [], null, 'true', { allowed: null }, { allowed: [true] }]) {
        const agents = new AgentsModule(client({ status: 200, body }), 'acme');
        assert.equal(await agents.isAllowed('wires:send'), false, JSON.stringify(body));
        assert.equal((await agents.ask('wires:send')).allowed, false, JSON.stringify(body));
    }
});

test('a 403 deny of an MCP tool check is false, also when the body claims otherwise elsewhere', async () => {
    const deny = new AgentsModule(client({ status: 403, body: { allowed: false, reason: 'not_assigned' } }), 'acme');
    assert.equal((await deny.authorizeMcpTool('mcp_1', 'send')).allowed, false);
    // A 403 that says allowed: true is an error, not a decision.
    const odd = new AgentsModule(client({ status: 403, body: { allowed: true } }), 'acme');
    await assert.rejects(odd.authorizeMcpTool('mcp_1', 'send'), { name: 'LumoAuthPermissionDeniedError' });
});

test('jit.getToken throws when the answer holds no token', async () => {
    for (const body of [{}, { access_token: '' }, { access_token: 5 }, [], null]) {
        const jit = new JitModule(client({ status: 200, body }), 'acme');
        await assert.rejects(jit.getToken('req_1'), LumoAuthValidationError, JSON.stringify(body));
    }
    const jit = new JitModule(client({ status: 200, body: { access_token: 'jit-tok' } }), 'acme');
    assert.equal(await jit.getToken('req_1'), 'jit-tok');
});

test('jit.requestPermission: an answer without a status is not approved', async () => {
    const jit = new JitModule(client({ status: 200, body: { request_id: 'req_1' } }), 'acme');
    const result = await jit.requestPermission({ type: 'x' }, { taskId: 'task_1' });
    assert.notEqual(result.status, 'approved');
    assert.equal(result.status, 'unknown');
});

test('token polling: a 2xx answer without an access token is an error', async () => {
    const send = async () => jsonResponse({ token_type: 'Bearer' });
    await assert.rejects(pollTokenEndpoint(send, { interval: 0.001 }, 'Device token request'), LumoAuthValidationError);
    const tokens = await pollTokenEndpoint(async () => jsonResponse({ access_token: 'at' }), { interval: 0.001 }, 'Device token request');
    assert.equal(tokens.access_token, 'at');
});

// ── The create step: owner approval, facts, a longer wait ─────────────

/** The members of the vector's input (snake_case) as the SDK's request. */
function createRequest(input) {
    const req = { taskId: input.task_id, reason: input.reason };
    if ('impact' in input) req.impact = input.impact;
    if ('on_behalf_of' in input) req.onBehalfOf = input.on_behalf_of;
    if ('expires_in' in input) req.expiresIn = input.expires_in;
    if ('authorization_details' in input) req.authorizationDetails = input.authorization_details;
    if ('meta' in input) req.meta = input.meta;
    return req;
}

/** An approvals module that records its requests and answers them in order. */
function recording(answers) {
    const calls = [];
    let next = 0;
    const http = new HttpClient({
        baseUrl: BASE,
        token: 'agent-tok',
        fetch: async (url, init) => {
            calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined, raw: init.body });
            const step = answers[Math.min(next++, answers.length - 1)];
            if (step.transport_error) throw new TypeError('fetch failed');
            if ('text' in step) return new Response(step.text, { status: step.status, headers: { 'Content-Type': 'text/plain' } });
            return jsonResponse(step.body, step.status);
        },
    });
    return { mod: new ApprovalsModule(http, 'acme'), agents: new AgentsModule(http, 'acme'), calls };
}

for (const c of vector.create_cases ?? []) {
    test(`create: ${c.name}`, { skip }, async () => {
        const raises = typeof c.result === 'string' && /LumoAuthValidationError/.test(c.result);
        const { mod, calls } = recording([{ status: c.answer_status ?? 201, body: c.answer ?? { approval_token: 'tok_x', status: 'pending' } }]);
        if (raises) {
            await assert.rejects(mod.create(createRequest(c.input)), LumoAuthValidationError);
            await assert.rejects(mod.require(createRequest(c.input)), LumoAuthValidationError);
            await assert.rejects(mod.requestAndWait(createRequest(c.input)), LumoAuthValidationError);
            assert.equal(calls.length, 0, 'no request is sent');
            return;
        }
        const created = await mod.create(createRequest(c.input));
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/agents/me/approvals`);
        if (c.body) {
            assert.deepEqual(calls[0].body, c.body);
            // No member is sent as null, and none that the caller did not give.
            assert.ok(!calls[0].raw.includes('null'));
        }
        if (c.result && typeof c.result === 'object') {
            assert.equal(created.token, c.result.token);
            assert.deepEqual(created.delivery, c.result.delivery);
            assert.equal(created.approvalUrl, c.result.approval_url);
            assert.equal(created.maxUses, c.result.max_uses);
        }
    });
}

test('create: without onBehalfOf, no on_behalf_of member goes out in any spelling of the call', async () => {
    const pending = { status: 201, body: { approval_token: 'tok_1', status: 'pending' } };
    const approved = { status: 200, body: { status: 'approved', approval_token: 'tok_1', max_uses: 2, uses_remaining: 2, redeemable_until: '2026-12-24T15:20:00+00:00' } };
    const base = { taskId: 't-1', reason: 'Email the summary', pollIntervalMs: 1 };
    for (const absent of [{}, { onBehalfOf: undefined }, { onBehalfOf: null }]) {
        for (const call of ['create', 'require', 'requestAndWait', 'requireApproval']) {
            // The third answer is the redemption of require().
            const { mod, agents, calls } = recording([pending, approved, { status: 200, body: { redeemed: true, use: 1 } }]);
            const result = await (call === 'requireApproval' ? agents.requireApproval({ ...base, ...absent }) : mod[call]({ ...base, ...absent }));
            assert.deepEqual(Object.keys(calls[0].body).sort(), ['impact', 'reason', 'task_id'], `${call} ${JSON.stringify(absent)}`);
            if (call !== 'create') {
                // The status result names the uses when LumoAuth states them.
                assert.equal(result.maxUses, 2);
                assert.equal(result.usesRemaining, 2);
                assert.equal(result.redeemableUntil, '2026-12-24T15:20:00+00:00');
            }
        }
    }
    // A value that is given must name a user.
    for (const bad of ['', 7, {}, false]) {
        const { mod, calls } = recording([pending]);
        await assert.rejects(mod.create({ ...base, onBehalfOf: bad }), LumoAuthValidationError, JSON.stringify(bad));
        assert.equal(calls.length, 0);
    }
});

test('create: authorization_details goes out unchanged, and expires_in must be a whole number', async () => {
    const pending = { status: 201, body: { approval_token: 'tok_1', status: 'pending', authorization_details: { type: 'refunds', amount: '50.00', max_uses: 1 } } };
    const details = { type: 'refunds', actions: ['create'], identifier: 'order_8841', amount: '50.00', currency: 'USD', extra: { kept: true } };
    const { mod, calls } = recording([pending]);
    const created = await mod.create({ taskId: 't', reason: 'r', authorizationDetails: details, expiresIn: 300 });
    assert.deepEqual(calls[0].body.authorization_details, details);
    assert.equal(calls[0].body.authorization_details.amount, '50.00', 'the amount stays the string that the caller wrote');
    assert.match(calls[0].raw, /"amount":"50\.00"/);
    assert.equal(calls[0].body.expires_in, 300);
    assert.deepEqual(created.authorizationDetails, { type: 'refunds', amount: '50.00', max_uses: 1 });
    for (const bad of [{ authorizationDetails: 'refunds' }, { authorizationDetails: [details] }, { authorizationDetails: 5 }, { expiresIn: 1.5 }, { expiresIn: '300' }, { expiresIn: Number.NaN }]) {
        const again = recording([pending]);
        await assert.rejects(again.mod.create({ taskId: 't', reason: 'r', ...bad }), LumoAuthValidationError, JSON.stringify(bad));
        assert.equal(again.calls.length, 0);
    }
});

// ── redeem ────────────────────────────────────────────────────────────

/** The members of the vector's redeem input (snake_case) as the SDK's request. */
function redeemRequest(input) {
    const req = {};
    if ('call_sha256' in input) req.callSha256 = input.call_sha256;
    if ('amount' in input) req.amount = input.amount;
    if ('currency' in input) req.currency = input.currency;
    return req;
}

for (const c of vector.redeem_cases ?? []) {
    test(`redeem: ${c.name}`, { skip }, async () => {
        const step = c.transport_error ? { transport_error: true } : 'answer_text' in c ? { status: c.answer_status, text: c.answer_text } : { status: c.answer_status ?? 200, body: c.answer ?? { redeemed: true } };
        const { mod, calls } = recording([step]);
        const outcome = await mod.redeem(c.token, redeemRequest(c.input)).then(
            (value) => ({ value }),
            (error) => ({ error }),
        );
        if (c.result && typeof c.result === 'object') {
            assert.ok(outcome.value, `redeem must return, got ${outcome.error}`);
            assert.equal(outcome.value.redeemed, true);
            assert.equal(calls.length, 1);
            assert.equal(calls[0].method, c.request.method);
            assert.ok(calls[0].url.endsWith(c.request.path_suffix), calls[0].url);
            assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1${c.request.path_suffix}`);
            assert.deepEqual(calls[0].body ?? {}, c.request.body);
            const names = { use: 'use', max_uses: 'maxUses', uses_remaining: 'usesRemaining', expires_at: 'expiresAt', call_sha256: 'callSha256', amount: 'amount', currency: 'currency' };
            for (const [member, value] of Object.entries(c.result)) assert.deepEqual(outcome.value[names[member]], value, member);
            for (const [member, name] of Object.entries(names)) {
                if (c.answer && member in c.answer) assert.deepEqual(outcome.value[name], c.answer[member], member);
            }
            return;
        }
        // Every other case raises, and the action must not run.
        assert.equal(outcome.value, undefined, 'redeem must not return a result');
        assert.ok(outcome.error instanceof Error, String(outcome.error));
        const text = String(c.result);
        if (/before any request/.test(text)) {
            assert.ok(outcome.error instanceof LumoAuthValidationError, String(outcome.error));
            assert.equal(calls.length, 0);
            return;
        }
        assert.equal(calls.length, 1, 'one request, and no retry');
        if (c.transport_error) assert.ok(outcome.error instanceof LumoAuthNetworkError, String(outcome.error));
        else if ('answer_text' in c) assert.ok(outcome.error instanceof LumoAuthApprovalDeniedError || outcome.error instanceof LumoAuthValidationError, String(outcome.error));
        else if (/LumoAuthApprovalDeniedError/.test(text)) assert.ok(outcome.error instanceof LumoAuthApprovalDeniedError, String(outcome.error));
        else {
            assert.ok(outcome.error instanceof sdk.LumoAuthApiError, String(outcome.error));
            assert.equal(outcome.error.statusCode, c.answer_status);
            if (/LumoAuthRateLimitError/.test(text)) {
                assert.ok(outcome.error instanceof sdk.LumoAuthRateLimitError);
                assert.equal(outcome.error.retryAfter, c.answer.retry_after);
            }
            const code = /error code (\w+)/.exec(text)?.[1];
            if (code) assert.equal(outcome.error.code, code);
            assert.deepEqual(outcome.error.body, c.answer);
        }
    });
}

test('redeem: only the members that the caller gave are sent, and a wrong type is refused before any request', async () => {
    const { mod, calls } = recording([{ status: 200, body: { redeemed: true, use: 2, max_uses: 3, uses_remaining: 1 } }]);
    const done = await mod.redeem('tok/1 ?', { currency: 'USD', amount: undefined, callSha256: null });
    assert.deepEqual(calls[0].body, { currency: 'USD' });
    // The token is one path segment.
    assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/agents/me/approvals/${encodeURIComponent('tok/1 ?')}/redeem`);
    assert.deepEqual(done, { redeemed: true, use: 2, maxUses: 3, usesRemaining: 1 });
    for (const bad of [{ amount: 20 }, { amount: 20.5 }, { amount: '' }, { callSha256: 5 }, { currency: ['USD'] }]) {
        const again = recording([{ status: 200, body: { redeemed: true } }]);
        await assert.rejects(again.mod.redeem('tok_1', bad), LumoAuthValidationError, JSON.stringify(bad));
        assert.equal(again.calls.length, 0);
    }
    for (const token of ['', undefined, null, 7]) {
        const again = recording([{ status: 200, body: { redeemed: true } }]);
        await assert.rejects(again.mod.redeem(token), LumoAuthValidationError);
        assert.equal(again.calls.length, 0);
    }
});

test('redeem: nothing but 200 with redeemed: true is a redemption, and no failure is retried', async () => {
    for (const step of [
        { status: 201, body: { redeemed: true } },
        { status: 202, body: { redeemed: true } },
        { status: 204, body: undefined },
        { status: 200, body: { redeemed: 1 } },
        { status: 200, body: { redeemed: null } },
        { status: 200, body: [{ redeemed: true }] },
        { status: 200, body: 'true' },
        { status: 500, body: { error: 'server_error' } },
        { status: 502, text: 'Bad Gateway' },
        { status: 401, body: { error: 'invalid_token' } },
        { transport_error: true },
    ]) {
        const { mod, calls } = recording([step, { status: 200, body: { redeemed: true } }]);
        const outcome = await mod.redeem('tok_1').then((value) => ({ value }), (error) => ({ error }));
        assert.equal(outcome.value, undefined, JSON.stringify(step));
        assert.ok(outcome.error instanceof sdk.LumoAuthError, `${JSON.stringify(step)}: ${outcome.error}`);
        assert.equal(calls.length, 1, `one request for ${JSON.stringify(step)}`);
    }
});

// ── require with a call, and the redemption inside require ────────────

/**
 * A server for one `call_cases` entry: the create call answers
 * `create_answer` (default: a pending request), every status call answers
 * `approved`, and the redeem call answers `redeem_answer` (default: one use).
 */
function scripted(c = {}) {
    const calls = [];
    const http = new HttpClient({
        baseUrl: BASE,
        token: 'agent-tok',
        fetch: async (url, init) => {
            const call = { url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined };
            calls.push(call);
            const reply = (step) => new Response(JSON.stringify(step.body), { status: step.status, headers: { 'Content-Type': 'application/json', ...(step.headers ?? {}) } });
            if (call.url.endsWith('/redeem')) {
                return reply(c.redeem_answer ?? { status: 200, body: { redeemed: true, use: 1, max_uses: 1, uses_remaining: 0, expires_at: '2026-12-24T10:10:00+00:00' } });
            }
            if (init.method === 'POST') return reply(c.create_answer ?? { status: 201, body: { approval_token: 'tok_1', status: 'pending', delivery: ['inbox'] } });
            return reply({ status: 200, body: { status: 'approved', approval_token: 'tok_1' } });
        },
    });
    return {
        mod: new ApprovalsModule(http, 'acme'),
        calls,
        creates: () => calls.filter((call) => call.method === 'POST' && !call.url.endsWith('/redeem')),
        redeems: () => calls.filter((call) => call.url.endsWith('/redeem')),
    };
}

/** The vector's input (snake_case) as the SDK's request. */
function callRequest(input = { task_id: 't', reason: 'r' }) {
    const req = { taskId: input.task_id, reason: input.reason, pollIntervalMs: 1 };
    if ('authorization_details' in input) req.authorizationDetails = structuredClone(input.authorization_details);
    if ('redeem' in input) req.redeem = input.redeem;
    if ('call' in input) {
        req.call = { arguments: input.call.arguments };
        req.call.name = 'name_length' in input.call ? 'x'.repeat(input.call.name_length) : input.call.name;
    }
    return req;
}

for (const c of vector.call_cases ?? []) {
    test(`require with a call: ${c.name}`, { skip }, async () => {
        const server = scripted(c);
        const req = callRequest(c.input);
        const before = structuredClone(req);
        const outcome = await server.mod.require(req).then((value) => ({ value }), (error) => ({ error }));
        // The caller's objects are never changed.
        assert.deepEqual(req, before);

        if (c.raises) {
            assert.equal(outcome.value, undefined, 'require must not return a result');
            assert.equal(outcome.error?.name, c.raises, String(outcome.error));
            assert.ok(outcome.error instanceof sdk[c.raises]);
            if ('requests' in c) assert.equal(server.calls.length, c.requests, 'requests');
            if (c.code) assert.equal(outcome.error.code, c.code);
            if ('retry_after' in c) assert.equal(outcome.error.retryAfter, c.retry_after);
            if (c.limit_id) assert.equal(outcome.error.limit.limit_id, c.limit_id);
            if (c.create_answer) {
                // A 429 of the create call: one request, no retry, no poll.
                assert.ok(outcome.error instanceof sdk.LumoAuthRateLimitError, 'a child of the rate-limit error');
                assert.equal(outcome.error.statusCode, 429);
                assert.equal(outcome.error.message, c.create_answer.body.error_description);
                assert.deepEqual(outcome.error.body, c.create_answer.body);
            }
            if (c.redeem_answer) {
                // Approved, then refused: one create, one redeem, and no new request for approval.
                assert.equal(server.creates().length, 1);
                assert.equal(server.redeems().length, 1);
                assert.equal(outcome.error.statusCode, c.redeem_answer.status);
                assert.equal(outcome.error.message, c.redeem_answer.body.error_description);
            }
            return;
        }

        assert.ok(outcome.value, `require must return, got ${outcome.error}`);
        assert.equal(outcome.value.approved, true);
        const created = server.creates();
        assert.equal(created.length, 1);
        if ('create_body_authorization_details' in c) {
            if (c.create_body_authorization_details === null) assert.ok(!('authorization_details' in created[0].body));
            else assert.deepEqual(created[0].body.authorization_details, c.create_body_authorization_details);
        }
        if ('redeem_requests' in c) {
            assert.equal(server.redeems().length, c.redeem_requests);
            assert.equal(outcome.value.redemption, undefined);
            return;
        }
        // One redemption, with exactly the members of the vector, before require returned.
        assert.equal(server.redeems().length, 1);
        assert.deepEqual(server.redeems()[0].body ?? {}, c.redeem_body);
        assert.equal(server.calls.at(-1).url, `${BASE}/orgs/acme/api/v1/agents/me/approvals/tok_1/redeem`);
        assert.deepEqual(outcome.value.redemption, { redeemed: true, use: 1, maxUses: 1, usesRemaining: 0, expiresAt: '2026-12-24T10:10:00+00:00' });
        if (c.digest) assert.equal(outcome.value.callSha256, c.digest);
    });

    test(`requestAndWait with a call: ${c.name}`, { skip }, async () => {
        if (c.redeem_answer || 'redeem_requests' in c) return; // about the redemption, which this call never makes
        const server = scripted(c);
        const outcome = await server.mod.requestAndWait(callRequest(c.input)).then((value) => ({ value }), (error) => ({ error }));
        assert.equal(server.redeems().length, 0, 'requestAndWait never redeems');
        if (c.raises) {
            assert.equal(outcome.error?.name, c.raises, String(outcome.error));
            if ('requests' in c) assert.equal(server.calls.length, c.requests);
            return;
        }
        assert.equal(outcome.value.approved, true);
        if (c.create_body_authorization_details === null) assert.ok(!('authorization_details' in server.creates()[0].body));
        else assert.deepEqual(server.creates()[0].body.authorization_details, c.create_body_authorization_details);
        if (c.digest) assert.equal(outcome.value.callSha256, c.digest);
    });
}

test('the digest of a call is that of callDigest, and create() takes a call too', async () => {
    const call = { name: 'send_email', arguments: { subject: 'Q4', to: 'cfo@example.com' } };
    const digest = sdk.callDigest(call.name, call.arguments);
    const server = scripted();
    const created = await server.mod.create({ taskId: 't', reason: 'r', call });
    assert.deepEqual(server.calls[0].body.authorization_details, { type: 'send_email', call_sha256: digest });
    assert.equal(created.callSha256, digest);
    // The arguments stay on this machine: only the digest goes out.
    assert.ok(!JSON.stringify(server.calls[0].body).includes('cfo@example.com'));

    // A call without arguments uses the empty object.
    const empty = scripted();
    await empty.mod.require({ taskId: 't', reason: 'r', pollIntervalMs: 1, call: { name: 'ping' } });
    assert.equal(empty.creates()[0].body.authorization_details.call_sha256, sdk.callDigest('ping', {}));
    assert.deepEqual(empty.redeems()[0].body, { call_sha256: sdk.callDigest('ping', {}) });

    // The caller's own digest, when it is the right one, is accepted.
    const same = scripted();
    await same.mod.require({ taskId: 't', reason: 'r', pollIntervalMs: 1, call, authorizationDetails: { type: 'mail', call_sha256: digest } });
    assert.deepEqual(same.creates()[0].body.authorization_details, { type: 'mail', call_sha256: digest });

    // A digest that the caller wrote without a call still binds the redemption.
    const own = scripted();
    const result = await own.mod.require({ taskId: 't', reason: 'r', pollIntervalMs: 1, authorizationDetails: { type: 'mail', call_sha256: digest, amount: '5.00', currency: 'USD' } });
    assert.deepEqual(own.redeems()[0].body, { call_sha256: digest });
    assert.equal(result.callSha256, digest);
});

test('onCreated: called once with the created request, before the wait, and never sent to LumoAuth', async () => {
    for (const method of ['require', 'requestAndWait']) {
        const { mod, calls, creates } = scripted({
            create_answer: { status: 201, body: { approval_token: 'tok_1', status: 'pending', delivery: ['inbox'], approval_url: 'https://app.lumoauth.dev/account/agent-approvals/abc' } },
        });
        const seen = [];
        const result = await mod[method]({
            taskId: 't',
            reason: 'r',
            pollIntervalMs: 1,
            onCreated: async (created) => {
                // The create request is the only request so far.
                seen.push({ created, requests: calls.length });
            },
        });
        assert.equal(result.approved, true, method);
        assert.equal(seen.length, 1, method);
        assert.equal(seen[0].requests, 1, 'before the first status request');
        assert.equal(seen[0].created.status, 'pending');
        assert.equal(seen[0].created.approvalUrl, 'https://app.lumoauth.dev/account/agent-approvals/abc');
        assert.equal(seen[0].created.token, 'tok_1');
        assert.deepEqual(Object.keys(creates()[0].body).sort(), ['impact', 'reason', 'task_id']);
    }

    // An error of the function ends the call: nothing is polled and nothing is redeemed.
    const failing = scripted();
    await assert.rejects(
        failing.mod.require({ taskId: 't', reason: 'r', pollIntervalMs: 1, onCreated: () => { throw new Error('no way to show the link'); } }),
        /no way to show the link/,
    );
    assert.equal(failing.calls.length, 1);

    // A value that is not a function is refused before any request.
    const bad = scripted();
    await assert.rejects(bad.mod.require({ taskId: 't', reason: 'r', onCreated: 'print' }), LumoAuthValidationError);
    assert.equal(bad.calls.length, 0);

    // No prompt was sent: the function is not called, and the call throws as before.
    const undelivered = scripted({ create_answer: { status: 202, body: { status: 'email_fallback_sent' } } });
    let called = false;
    await assert.rejects(undelivered.mod.require({ taskId: 't', reason: 'r', onBehalfOf: 'ada@acme.com', onCreated: () => { called = true; } }));
    assert.equal(called, false);
});

test('a call that is not a name and an object of arguments is refused before any request', async () => {
    const bad = [
        'send_email',
        ['send_email', {}],
        {},
        { name: '' },
        { name: 7, arguments: {} },
        { name: 'x'.repeat(129), arguments: {} },
        { name: 't', arguments: [] },
        { name: 't', arguments: 'text' },
        { name: 't', arguments: { at: new Date(0) } },
        { name: 't', arguments: { n: NaN } },
    ];
    for (const call of bad) {
        for (const method of ['create', 'require', 'requestAndWait']) {
            const server = scripted();
            await assert.rejects(server.mod[method]({ taskId: 't', reason: 'r', pollIntervalMs: 1, call }), LumoAuthValidationError, `${method} ${JSON.stringify(call)}`);
            assert.equal(server.calls.length, 0, 'no request is sent');
        }
    }
    // 128 characters are the most, counted as characters.
    const longest = scripted();
    await longest.mod.create({ taskId: 't', reason: 'r', call: { name: 'é'.repeat(128) } });
    assert.equal(longest.calls.length, 1);
    // redeem must be a boolean.
    const odd = scripted();
    await assert.rejects(odd.mod.require({ taskId: 't', reason: 'r', redeem: 'no' }), LumoAuthValidationError);
    assert.equal(odd.calls.length, 0);
});

test('require: a redemption that is refused or fails stops the action, and nothing is repeated', async () => {
    const answers = [
        [{ status: 409, body: { redeemed: false, error: 'call_mismatch' } }, 'LumoAuthApiError', 'call_mismatch'],
        [{ status: 410, body: { redeemed: false, error: 'grant_not_active' } }, 'LumoAuthApiError', 'grant_not_active'],
        [{ status: 429, headers: { 'Retry-After': '60' }, body: { redeemed: false, error: 'limit_exceeded', error_description: 'The limit is reached.', limit: { limit_id: 'lim_1' }, retry_after: 60 } }, 'LumoAuthLimitExceededError', 'limit_exceeded'],
        [{ status: 429, body: { redeemed: false, error: 'rate_limit_exceeded' } }, 'LumoAuthRateLimitError', 'rate_limit_exceeded'],
        [{ status: 503, body: { redeemed: false, error: 'temporarily_unavailable' } }, 'LumoAuthApiError', 'temporarily_unavailable'],
        [{ status: 200, body: { redeemed: false } }, 'LumoAuthApprovalDeniedError', undefined],
        [{ status: 200, body: { redeemed: 'true' } }, 'LumoAuthApprovalDeniedError', undefined],
        [{ status: 201, body: { redeemed: true } }, 'LumoAuthApprovalDeniedError', undefined],
    ];
    for (const [redeem_answer, name, code] of answers) {
        const server = scripted({ redeem_answer });
        const outcome = await server.mod.require({ taskId: 't', reason: 'r', pollIntervalMs: 1 }).then((value) => ({ value }), (error) => ({ error }));
        assert.equal(outcome.value, undefined, JSON.stringify(redeem_answer));
        assert.equal(outcome.error?.name, name, `${JSON.stringify(redeem_answer)}: ${outcome.error}`);
        if (code) assert.equal(outcome.error.code, code);
        assert.equal(server.redeems().length, 1, 'one redeem request, and no retry');
        assert.equal(server.creates().length, 1, 'no new request for approval');
    }
});

test('the two limit errors: classes, members, message and no retry on any endpoint', async () => {
    const limit = { error: 'limit_exceeded', error_description: 'Limit reached: no more than 5 refunds per day.', limit: { limit_id: 'lim_9', window: 'day' }, retry_after: 120 };
    const pending = { error: 'too_many_pending_approvals', error_description: 'This agent already has 10 requests that wait for a person.', scope: 'agent', max_pending: 10, pending: 10, retry_after: 45 };

    // Mapped by the body code on every endpoint of HttpClient, whatever the path.
    for (const path of ['/orgs/acme/api/v1/agents/me/ask', '/orgs/acme/api/v1/jit/request']) {
        const { calls } = recording([]);
        let requests = 0;
        const http = new HttpClient({
            baseUrl: BASE,
            token: 'agent-tok',
            fetch: async () => {
                requests += 1;
                return new Response(JSON.stringify(requests === 1 ? limit : pending), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '999' } });
            },
        });
        const first = await http.post(path, {}).catch((e) => e);
        assert.ok(first instanceof sdk.LumoAuthLimitExceededError, String(first));
        assert.ok(first instanceof sdk.LumoAuthRateLimitError);
        assert.equal(first.name, 'LumoAuthLimitExceededError');
        assert.equal(first.code, 'LIMIT_EXCEEDED');
        assert.equal(first.statusCode, 429);
        assert.equal(first.message, limit.error_description);
        assert.deepEqual(first.limit, limit.limit);
        // The body's retry_after wins over the header.
        assert.equal(first.retryAfter, 120);
        assert.equal(requests, 1, 'the SDK does not repeat the request');

        const second = await http.post(path, {}).catch((e) => e);
        assert.ok(second instanceof sdk.LumoAuthTooManyPendingApprovalsError, String(second));
        assert.ok(second instanceof sdk.LumoAuthRateLimitError);
        assert.equal(second.code, 'TOO_MANY_PENDING_APPROVALS');
        assert.equal(second.message, pending.error_description);
        assert.equal(second.scope, 'agent');
        assert.equal(second.maxPending, 10);
        assert.equal(second.pending, 10);
        assert.equal(second.retryAfter, 45);
        assert.equal(requests, 2);
        assert.equal(calls.length, 0);
    }

    // Without retry_after in the body, the header is used; a limit per task has neither.
    const fromHeader = sdk.errorFromBodyCode(429, { error: 'limit_exceeded' }, 'limit_exceeded', 30);
    assert.equal(fromHeader.retryAfter, 30);
    assert.equal(fromHeader.limit, undefined);
    assert.equal(sdk.errorFromBodyCode(429, { error: 'limit_exceeded' }, 'limit_exceeded').retryAfter, undefined);
    // A plain 429 stays the plain rate-limit error.
    const plain = sdk.errorFromBodyCode(429, { error: 'rate_limit_exceeded' }, 'rate_limit_exceeded', 5);
    assert.equal(plain, undefined);
});
