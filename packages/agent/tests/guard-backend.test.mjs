// The Guard on the SDK's own client (`LumoAgent`): the requests that it makes, and how it reads the answers.
import './guard/no-network.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LumoAgent } from '../dist/index.mjs';
import {
    ApprovalUnavailable,
    ApprovedCallChanged,
    BackendRefused,
    BackendUnavailable,
    Guard,
    LumoAuthBackend,
    SnapshotUnavailable,
} from '../dist/guard/index.mjs';
import { FakeClock } from '../dist/guard/testing.mjs';

const BASE = 'https://app.lumoauth.dev';
const API = `${BASE}/orgs/acme/api/v1`;

function json(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A LumoAuth that answers from a table of routes. Every request is kept. */
function server(overrides = {}) {
    const requests = [];
    const routes = {
        'POST /oauth/token': () => json({ access_token: 'agent-token', token_type: 'Bearer', expires_in: 3600 }),
        'GET /agents/me': () => json({ identity: { agent_id: 'agt_1', status: 'active' }, capabilities: ['tier:read'] }),
        'GET /oauth/userinfo': () => json({ sub: 'agt_1', budget_policy: null }),
        'POST /agents/me/approvals': () =>
            json({ approval_token: 'apr_1', status: 'pending', delivery: ['inbox'], approval_url: `${BASE}/account/agent-actions/apr_1` }, 201),
        'GET /agents/me/approvals/apr_1/status': () => json({ status: 'approved', approval_token: 'apr_1' }),
        'POST /agents/me/approvals/apr_1/redeem': () => json({ redeemed: true, use: 1, max_uses: 1, uses_remaining: 0 }),
        ...overrides,
    };
    const fetchFn = async (input, init = {}) => {
        const url = String(typeof input === 'string' || input instanceof URL ? input : input.url);
        const method = (init.method ?? 'GET').toUpperCase();
        const path = url.startsWith(API) ? url.slice(API.length).split('?')[0] : url;
        let body = null;
        if (typeof init.body === 'string') {
            try {
                body = JSON.parse(init.body);
            } catch {
                body = init.body;
            }
        }
        const headers = new Headers(init.headers ?? {});
        requests.push({ method, path, body, authorization: headers.get('authorization'), traceparent: headers.get('traceparent') });
        const route = routes[`${method} ${path}`];
        if (!route) return json({ error: 'not_found' }, 404);
        return route({ body });
    };
    return { fetchFn, requests };
}

function make(overrides = {}, options = {}) {
    const { fetchFn, requests } = server(overrides);
    const home = mkdtempSync(join(tmpdir(), 'lumo-guard-backend-'));
    const agent = new LumoAgent({ baseUrl: BASE, orgId: 'acme', clientId: 'agt_1', clientSecret: 's3cret', home, fetch: fetchFn, reportUsage: false });
    const clock = new FakeClock();
    const guard = new Guard({ agent, fetch: fetchFn, clock: clock.clock, sleep: clock.sleep, notify: () => undefined, approvals: 'lumoauth', ...options });
    const calls = [];
    const [weather, email] = guard.tools([
        { name: 'get_weather', execute: ({ city }) => `sunny in ${city}` },
        {
            name: 'send_email',
            execute: ({ to }) => {
                calls.push(to);
                return `sent to ${to}`;
            },
        },
    ]);
    return { guard, agent, requests, clock, weather, email, calls, fetchFn };
}

async function stopped(promise, type) {
    let error = null;
    try {
        await promise;
    } catch (caught) {
        error = caught;
    }
    assert.ok(error instanceof type, `stopped with ${error?.name}: ${error?.message}`);
    return error;
}

test('the snapshot is the identity, the capabilities and the budget policy of the agent', async () => {
    const { guard, weather, requests } = make();
    assert.equal(await weather.execute({ city: 'Oslo' }), 'sunny in Oslo');
    const status = await guard.status();
    assert.equal(status.agentId, 'agt_1');
    assert.equal(status.agentStatus, 'active');
    assert.deepEqual(status.capabilities, ['tier:read']);
    const read = requests.filter((request) => request.method === 'GET');
    assert.deepEqual(read.map((request) => request.path), ['/agents/me', '/oauth/userinfo']);
    assert.ok(read.every((request) => request.authorization === 'Bearer agent-token'));
});

test('a budget policy that is not an object blocks every call', async () => {
    const { weather } = make({ 'GET /oauth/userinfo': () => json({ sub: 'agt_1', budget_policy: 'unlimited' }) });
    const error = await stopped(weather.execute({ city: 'Oslo' }), SnapshotUnavailable);
    assert.equal(error.reason, 'budget_unreadable');
});

test('a refused token and an unreachable LumoAuth both block; only the refusal clears the snapshot', async () => {
    const refused = make({ 'POST /oauth/token': () => json({ error: 'invalid_client' }, 401) });
    assert.equal((await stopped(refused.weather.execute({ city: 'Oslo' }), SnapshotUnavailable)).reason, 'snapshot_unavailable');
    const offline = make({
        'GET /agents/me': () => {
            throw new TypeError('fetch failed');
        },
    });
    assert.equal((await stopped(offline.weather.execute({ city: 'Oslo' }), SnapshotUnavailable)).reason, 'snapshot_unavailable');
    const backend = new LumoAuthBackend(refused.agent, { fetch: refused.fetchFn });
    await assert.rejects(Promise.resolve().then(() => backend.snapshot()), (error) => error instanceof BackendRefused);
    const down = new LumoAuthBackend(offline.agent, { fetch: offline.fetchFn });
    await assert.rejects(Promise.resolve().then(() => down.snapshot()), (error) => error instanceof BackendUnavailable);
});

test('an approval goes to the owner, is bound to the call and is redeemed before the tool runs', async () => {
    const { email, requests, calls } = make();
    assert.equal(await email.execute({ to: 'alex@example.com' }), 'sent to alex@example.com');
    const created = requests.find((request) => request.method === 'POST' && request.path === '/agents/me/approvals');
    assert.ok(!('on_behalf_of' in created.body));
    assert.equal(created.body.impact, 'high');
    assert.equal(created.body.meta.host, 'sdk');
    assert.equal(created.body.meta.title, 'Allow send_email?');
    assert.match(created.body.task_id, /^sdk-/);
    const details = created.body.authorization_details;
    assert.deepEqual(Object.keys(details).sort(), ['actions', 'call_sha256', 'type']);
    assert.deepEqual([details.type, details.actions], ['tool', ['send_email']]);
    const redeemed = requests.find((request) => request.path === '/agents/me/approvals/apr_1/redeem');
    assert.deepEqual(redeemed.body, { call_sha256: details.call_sha256 });
    // The order: request, status, redemption; then the tool.
    const order = requests.map((request) => `${request.method} ${request.path}`).filter((line) => line.includes('approvals'));
    assert.deepEqual(order, ['POST /agents/me/approvals', 'GET /agents/me/approvals/apr_1/status', 'POST /agents/me/approvals/apr_1/redeem']);
    assert.deepEqual(calls, ['alex@example.com']);
});

test('the tool runs only after 200 with redeemed true', async () => {
    const answers = {
        'grant used': () => json({ redeemed: false, error: 'grant_used' }, 409),
        'another call': () => json({ redeemed: false, error: 'call_mismatch' }, 409),
        'no such route': () => json({ error: 'not_found' }, 404),
        gone: () => json({ error: 'grant_not_active' }, 410),
        'limit rule': () => json({ error: 'limit_exceeded' }, 429),
        'server error': () => json({ error: 'server_error' }, 500),
        'not available': () => new Response('down', { status: 503 }),
        'redeemed false': () => json({ redeemed: false }),
        'redeemed as text': () => json({ redeemed: 'true' }),
        'no member': () => json({}),
        'not JSON': () => new Response('<html>ok</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
        'no connection': () => {
            throw new TypeError('fetch failed');
        },
    };
    for (const [name, answer] of Object.entries(answers)) {
        const { email, calls, requests } = make({ 'POST /agents/me/approvals/apr_1/redeem': answer });
        await stopped(email.execute({ to: 'alex@example.com' }), ApprovedCallChanged);
        assert.deepEqual(calls, [], name);
        assert.equal(requests.filter((request) => request.path.endsWith('/redeem')).length, 1, name);
    }
});

test('a request that LumoAuth does not take reaches no person, and the reason is in the message', async () => {
    const refusals = [
        [403, 'plan_limit_reached', "the organization used up this month's agent approvals"],
        [409, 'owner_unavailable', "the owner's account cannot answer"],
        [429, 'limit_exceeded', 'a limit rule of the organization refuses this action'],
        [429, 'too_many_pending_approvals', 'too many approval requests of this agent are still open'],
        [400, 'on_behalf_of_required', 'this agent has no owner in LumoAuth'],
        [428, 'no_enrolled_device', 'the person has no LumoAuth app enrolled'],
        [202, 'email_fallback_sent', 'the person has no LumoAuth app enrolled (LumoAuth sent an e-mail instead)'],
    ];
    for (const [status, code, text] of refusals) {
        const { email, calls } = make({ 'POST /agents/me/approvals': () => json({ error: code, status: code, message: 'no' }, status) });
        const error = await stopped(email.execute({ to: 'alex@example.com' }), ApprovalUnavailable);
        assert.ok(error.message.includes(text), `${code}: ${error.message}`);
        assert.deepEqual(calls, [], code);
    }
});

test('a LumoAuth that cannot take requests now is "cannot be reached", and a 201 without a token is no request', async () => {
    const cases = {
        'server error': () => json({ error: 'server_error' }, 500),
        'rate limit': () => json({ error: 'rate_limited' }, 429),
        'rate limit without a code': () => new Response('', { status: 429 }),
        'no token': () => json({ status: 'pending' }, 201),
        'no connection': () => {
            throw new TypeError('fetch failed');
        },
    };
    for (const [name, answer] of Object.entries(cases)) {
        const { email, calls, requests } = make({ 'POST /agents/me/approvals': answer });
        await stopped(email.execute({ to: 'alex@example.com' }), ApprovalUnavailable);
        assert.deepEqual(calls, [], name);
        assert.ok(!requests.some((request) => request.path.endsWith('/redeem')), name);
    }
});

test('receipts and token counts go through the client only when they are on', async () => {
    const posts = { 'POST /agents/me/tool-calls': () => json({ accepted: 1 }), 'POST /agents/me/usage': () => json({ ok: true }) };
    const off = make(posts);
    await off.weather.execute({ city: 'Oslo' });
    await off.guard.flush();
    assert.equal(await off.guard.reportUsage(10), false);
    assert.deepEqual(off.requests.filter((request) => request.method === 'POST' && !request.path.endsWith('/oauth/token')), []);

    const on = make(posts, { receipts: true });
    await on.weather.execute({ city: 'Oslo' });
    await on.guard.flush();
    const sent = on.requests.filter((request) => request.method === 'POST' && !request.path.endsWith('/oauth/token'));
    assert.equal(sent.length, 1);
    assert.ok(!JSON.stringify(sent[0].body).includes('Oslo'));
    await on.guard.close();
});

test('one trace id joins the approval request, the status, the redemption and the report of the call', async () => {
    const withId = (body, status, id) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Lumo-Action-Id': id } });
    const approvalId = `act_${'a'.repeat(24)}`;
    const { email, guard, requests } = make(
        {
            'POST /agents/me/approvals': () =>
                withId({ approval_token: 'apr_1', status: 'pending', delivery: ['inbox'] }, 201, approvalId),
            // A redemption writes no decision record of its own here: the report names the approval.
            'POST /agents/me/tool-calls': () => json({ accepted: 1 }),
        },
        { receipts: true },
    );
    assert.equal(await email.execute({ to: 'alex@example.com' }), 'sent to alex@example.com');
    await guard.flush();
    const approvalRequests = requests.filter((request) => request.path.startsWith('/agents/me/approvals'));
    assert.equal(approvalRequests.length, 3);
    const traces = new Set(approvalRequests.map((request) => request.traceparent));
    assert.equal(traces.size, 1);
    const [trace] = traces;
    assert.match(trace, /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
    const report = requests.find((request) => request.path === '/agents/me/tool-calls');
    assert.equal(report.body.calls.length, 1);
    const [call] = report.body.calls;
    assert.equal(call.traceparent, trace);
    assert.equal(call.action_id, approvalId);
    assert.equal(call.decision, 'approved');
    assert.equal(call.outcome, 'succeeded');
    assert.match(call.task_id, /^sdk-/);
    assert.ok(!JSON.stringify(report.body).includes('alex@example.com'));
    await guard.close();
});

test('the id of the redemption record replaces the id of the request record, and a header that is no id is ignored', async () => {
    const withId = (body, status, id) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Lumo-Action-Id': id } });
    const redeemId = `act_${'b'.repeat(24)}`;
    const { email, guard, requests } = make(
        {
            'POST /agents/me/approvals': () => withId({ approval_token: 'apr_1', status: 'pending' }, 201, 'not an id'),
            'POST /agents/me/approvals/apr_1/redeem': () => withId({ redeemed: true }, 200, `act_${'c'.repeat(24)}, ${redeemId}`),
            'POST /agents/me/tool-calls': () => json({ accepted: 1 }),
        },
        { receipts: true },
    );
    await email.execute({ to: 'alex@example.com' });
    await guard.flush();
    const report = requests.find((request) => request.path === '/agents/me/tool-calls');
    assert.equal(report.body.calls[0].action_id, redeemId);
    await guard.close();
});

// ── A suspended agent that is active again ──────────────────────────────────

/** A LumoAuth that refuses tokens issued before `state.epoch`, and issues none while suspended. */
function suspendable() {
    const state = { suspended: false, epoch: 0, issued: 0 };
    const allowed = (authorization) => authorization === `Bearer token-${state.epoch}` && !state.suspended;
    let last = null;
    const made = make({
        'POST /oauth/token': () => {
            if (state.suspended) return json({ error: 'invalid_client' }, 401);
            state.issued += 1;
            return json({ access_token: `token-${state.epoch}`, token_type: 'Bearer', expires_in: 3600 });
        },
        'GET /agents/me': () =>
            allowed(last)
                ? json({ identity: { agent_id: 'agt_1', status: 'active' }, capabilities: ['tier:read'] })
                : json({ error: 'invalid_token', message: 'The access token is invalid or expired' }, 401),
        'GET /oauth/userinfo': () => (allowed(last) ? json({ sub: 'agt_1', budget_policy: null }) : json({ error: 'invalid_token' }, 401)),
    }, { refreshSeconds: 30 });
    const inner = made.fetchFn;
    const fetchFn = async (input, init = {}) => {
        last = new Headers(init.headers ?? {}).get('authorization');
        return inner(input, init);
    };
    const agent = new LumoAgent({ baseUrl: BASE, orgId: 'acme', clientId: 'agt_1', clientSecret: 's3cret', home: mkdtempSync(join(tmpdir(), 'lumo-guard-backend-')), fetch: fetchFn, reportUsage: false });
    const clock = new FakeClock();
    const guard = new Guard({ agent, fetch: fetchFn, clock: clock.clock, sleep: clock.sleep, notify: () => undefined, approvals: 'off', refreshSeconds: 30 });
    const [weather] = guard.tools([{ name: 'get_weather', execute: ({ city }) => `sunny in ${city}` }]);
    return { state, guard, clock, weather, requests: made.requests };
}

test('calls run again after a suspended agent is active again, with a new token', async () => {
    const { state, clock, weather } = suspendable();
    assert.equal(await weather.execute({ city: 'Oslo' }), 'sunny in Oslo');
    // Suspension: LumoAuth refuses the token that the client holds, and issues no new one.
    state.suspended = true;
    state.epoch = 1;
    clock.advance(31);
    assert.equal((await stopped(weather.execute({ city: 'Oslo' }), SnapshotUnavailable)).reason, 'snapshot_unavailable');
    clock.advance(6);
    assert.equal((await stopped(weather.execute({ city: 'Oslo' }), SnapshotUnavailable)).reason, 'snapshot_unavailable');
    // Active again: the old token stays refused, so the Guard asks for a new one.
    state.suspended = false;
    const before = state.issued;
    clock.advance(6);
    assert.equal(await weather.execute({ city: 'Oslo' }), 'sunny in Oslo');
    assert.equal(state.issued, before + 1);
});

test('a refused token that LumoAuth does not replace keeps every call blocked', async () => {
    const { state, clock, weather, requests } = suspendable();
    assert.equal(await weather.execute({ city: 'Oslo' }), 'sunny in Oslo');
    state.suspended = true;
    state.epoch = 1;
    clock.advance(31);
    const before = requests.length;
    await stopped(weather.execute({ city: 'Oslo' }), SnapshotUnavailable);
    // One identity request, then one token request. No second identity request.
    assert.deepEqual(requests.slice(before).map((request) => `${request.method} ${request.path.replace(BASE, '')}`).filter((line) => /token|agents\/me$/.test(line)).length, 2);
});
