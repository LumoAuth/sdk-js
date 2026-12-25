// W3C Trace Context on the requests of the server-side clients: every request
// to LumoAuth carries `traceparent`, from the caller's value, the client's
// provider, the current OpenTelemetry span or a new trace.
// The cases come from sdk-contract/vectors/trace-context.json.
//
// Skips the vector cases when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
// The real API package, as an application with OpenTelemetry has it. The SDK
// itself imports nothing from it: it reads the global that the API registers.
import { ROOT_CONTEXT, context, trace } from '@opentelemetry/api';

import {
    AAuthClient,
    DpopProofSigner,
    LumoAgent,
    attestWorkload,
    generateKeypair,
    isValidTraceparent,
    newTraceparent,
    traceIdOf,
} from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/trace-context.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT
    ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/trace-context.json'), 'utf8'))
    : { valid: [], invalid: [], from_span: [], precedence_cases: [], started: { pattern: '^00-[0-9a-f]{32}-[0-9a-f]{16}-00$' } };

// A context manager, so that the API has an active span. An OpenTelemetry SDK
// would register one; the API alone has none.
const storage = new AsyncLocalStorage();
context.setGlobalContextManager({
    active: () => storage.getStore() ?? ROOT_CONTEXT,
    with: (ctx, fn, thisArg, ...args) => storage.run(ctx, () => fn.call(thisArg, ...args)),
    bind: (_ctx, target) => target,
    enable() { return this; },
    disable() { return this; },
});

/** Run `fn` inside a span with this context, or outside any span. */
function inSpan(span, fn) {
    if (!span) return fn();
    const spanContext = { traceId: span.trace_id, spanId: span.span_id, traceFlags: span.sampled ? 1 : 0 };
    return context.with(trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext(spanContext)), fn);
}

const BASE = 'https://auth.example.com';
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const STARTED = new RegExp(vector.started.pattern);

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function headerOf(init, name) {
    const headers = init?.headers ?? {};
    if (headers instanceof Headers) return headers.get(name) ?? undefined;
    const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
    return entry?.[1];
}

function agentRecording(options = {}, answer) {
    const calls = [];
    const agent = new LumoAgent({
        baseUrl: BASE, orgId: 'acme', clientId: 'agt_1', clientSecret: 's',
        fetch: async (url, init) => {
            const u = String(url);
            calls.push({ url: u, traceparent: headerOf(init, 'traceparent'), headers: init?.headers ?? {}, body: init?.body });
            const custom = answer?.(u, init, calls);
            if (custom) return custom;
            if (u.endsWith('/oauth/token')) return jsonResponse({ access_token: 'at', token_type: 'Bearer', expires_in: 3600 });
            if (u.endsWith('/agents/me/mcp/authorize')) {
                return jsonResponse({ allowed: true, agent_id: 'agt_1', resource: { server_id: 'mcp_0123456789abcdef01234567', tool: 'search' } });
            }
            return jsonResponse({ allowed: true, action: 'tickets:write' });
        },
        ...options,
    });
    const apiCalls = () => calls.filter((c) => !c.url.endsWith('/oauth/token'));
    return { agent, calls, apiCalls };
}

// ── The validator and the generator ───────────────────────────────────

for (const c of vector.valid) {
    test(`valid: ${JSON.stringify(c.value)}`, { skip }, async () => {
        assert.equal(isValidTraceparent(c.value), true);
        assert.equal(traceIdOf(c.value), c.trace_id);
        // As a call argument it is sent trimmed and in lower case.
        const { agent, apiCalls } = agentRecording();
        await agent.ask('tickets:write', undefined, { traceparent: c.value });
        assert.equal(apiCalls()[0].traceparent, c.sent_as ?? c.value);
    });
}

for (const value of vector.invalid) {
    test(`invalid: ${JSON.stringify(value)}`, { skip }, async () => {
        assert.equal(isValidTraceparent(value), false);
        assert.equal(traceIdOf(value), null);
        // An invalid value is ignored, never sent: the SDK starts a trace.
        const { agent, apiCalls } = agentRecording();
        await agent.ask('tickets:write', undefined, { traceparent: value });
        const sent = apiCalls()[0].traceparent;
        assert.match(sent, STARTED);
        assert.notEqual(sent, value);
    });
}

test('values that are not strings are not valid', () => {
    for (const value of [undefined, null, 5, {}, [], true]) {
        assert.equal(isValidTraceparent(value), false);
        assert.equal(traceIdOf(value), null);
    }
});

test('newTraceparent: a new trace each time, not marked as sampled', () => {
    const a = newTraceparent();
    const b = newTraceparent();
    assert.match(a, STARTED);
    assert.match(b, STARTED);
    assert.notEqual(traceIdOf(a), traceIdOf(b));
    assert.equal(isValidTraceparent(a), true);
});

// ── The sources ───────────────────────────────────────────────────────

for (const c of vector.from_span) {
    test(`from a span: ${c.trace_id} sampled=${c.sampled}`, { skip }, async () => {
        const { agent, apiCalls } = agentRecording();
        await inSpan(c, () => agent.ask('tickets:write'));
        const sent = apiCalls()[0].traceparent;
        if (c.header === null) assert.match(sent, STARTED);
        else assert.equal(sent, c.header);
    });
}

for (const [index, c] of vector.precedence_cases.entries()) {
    test(`precedence case ${index + 1}: sent trace id ${c.sent_trace_id}`, { skip }, async () => {
        const { agent, apiCalls } = agentRecording(c.provider ? { traceparentProvider: () => c.provider } : {});
        const options = c.call_argument === null ? undefined : { traceparent: c.call_argument };
        await inSpan(c.span, async () => {
            await agent.ask('tickets:write', undefined, options);
            await agent.authorizeMcpTool('mcp_0123456789abcdef01234567', 'search', options);
        });
        for (const call of apiCalls()) {
            assert.equal(isValidTraceparent(call.traceparent), true, String(call.traceparent));
            if (c.sent_trace_id === 'new') assert.match(call.traceparent, STARTED);
            else assert.equal(traceIdOf(call.traceparent), c.sent_trace_id);
        }
    });
}

test('the provider is asked for each request, and an invalid or failing provider is passed over', async () => {
    let asked = 0;
    const values = [TRACEPARENT, 'not-a-traceparent', null];
    const { agent, calls } = agentRecording({ traceparentProvider: () => values[asked++ % values.length] });
    await agent.ask('a:b');
    await agent.ask('a:b');
    assert.ok(asked >= 3, `asked ${asked} times`);
    assert.equal(calls[0].traceparent, TRACEPARENT);
    for (const call of calls) assert.equal(isValidTraceparent(call.traceparent), true);

    const failing = agentRecording({ traceparentProvider: () => { throw new Error('tracing is down'); } });
    await failing.agent.ask('a:b');
    for (const call of failing.calls) assert.match(call.traceparent, STARTED);
});

// ── Every request carries the header ──────────────────────────────────

test('every request of LumoAgent to LumoAuth carries traceparent: the token request and the namespaces', async () => {
    const { agent, calls } = agentRecording({}, (u) => {
        if (u.includes('/approvals/')) return jsonResponse({ status: 'pending' });
        if (u.endsWith('/agents/me/usage')) return jsonResponse({ recorded: true, budget: { exhausted: false } });
        if (u.endsWith('/agents/me/tool-calls')) return jsonResponse({ recorded: 1 });
        if (u.endsWith('/agents/me')) return jsonResponse({ id: 'agt_1', capabilities: [] });
        return undefined;
    });
    await agent.ask('tickets:write');
    await agent.getCurrentAgent();
    await agent.approvals.getStatus('apt_1');
    await agent.reportUsage({ tokens: 5 });
    await agent.reportToolCalls([{ tool: 't', decision: 'allowed' }]);
    await agent.jit.createTask({ name: 'export' });
    await agent.mcp.getToken('https://mcp.example.com/mcp');
    await agent.listConnections().catch(() => undefined);
    assert.ok(calls.length >= 8);
    assert.ok(calls.some((c) => c.url.endsWith('/oauth/token')));
    for (const call of calls) assert.equal(isValidTraceparent(call.traceparent), true, call.url);
});

test('one public call uses one trace id: require() sends it on the create request, on every poll and on the redemption', async () => {
    let polls = 0;
    const { agent, apiCalls } = agentRecording({}, (u, init) => {
        if (u.endsWith('/agents/me/approvals') && init.method === 'POST') return jsonResponse({ approval_token: 'apt_1', status: 'pending' }, 201);
        if (u.endsWith('/redeem')) return jsonResponse({ redeemed: true, use: 1 });
        if (u.includes('/approvals/')) return jsonResponse({ status: ++polls < 3 ? 'pending' : 'approved', approval_token: 'apt_1' });
        return undefined;
    });
    await agent.approvals.require({ taskId: 't-1', reason: 'r', onBehalfOf: 'ada@acme.com', pollIntervalMs: 1 });
    const calls = apiCalls();
    // One create, three status calls, one redemption.
    assert.equal(calls.length, 5);
    assert.ok(calls[4].url.endsWith('/redeem'));
    const ids = new Set(calls.map((c) => traceIdOf(c.traceparent)));
    assert.equal(ids.size, 1, 'one trace id');
    assert.notEqual([...ids][0], null);

    // A second call starts a second trace.
    polls = 0;
    await agent.approvals.require({ taskId: 't-2', reason: 'r', onBehalfOf: 'ada@acme.com', pollIntervalMs: 1 });
    assert.notEqual(traceIdOf(apiCalls()[5].traceparent), [...ids][0]);
});

test('a retry after use_dpop_nonce carries the trace id of the first attempt', async () => {
    let tokenRequests = 0;
    const { agent, calls } = agentRecording({ dpop: DpopProofSigner.generate('ES256') }, (u) => {
        if (!u.endsWith('/oauth/token')) return undefined;
        if (++tokenRequests === 1) {
            return new Response(JSON.stringify({ error: 'use_dpop_nonce' }), { status: 400, headers: { 'Content-Type': 'application/json', 'DPoP-Nonce': 'n-1' } });
        }
        return jsonResponse({ access_token: 'at', token_type: 'DPoP', expires_in: 3600 });
    });
    await agent.authenticate();
    const token = calls.filter((c) => c.url.endsWith('/oauth/token'));
    assert.equal(token.length, 2);
    assert.equal(traceIdOf(token[0].traceparent), traceIdOf(token[1].traceparent));
    assert.notEqual(traceIdOf(token[0].traceparent), null);
});

test('a traceparent header that the caller set on a request is kept', async () => {
    const { agent, apiCalls } = agentRecording({ traceparentProvider: () => '00-33333333333333333333333333333333-4444444444444444-01' });
    agent.delegation.setUserToken('s-1', 'user-at');
    await agent.delegation.request('s-1', 'GET', '/api/v1/oauth/userinfo', { headers: { traceparent: TRACEPARENT } }).catch(() => undefined);
    const call = apiCalls().find((c) => c.url.endsWith('/oauth/userinfo'));
    if (call) assert.equal(call.traceparent, TRACEPARENT);
});

test('a request to another server gets no traceparent: the token endpoint of a workload grant', async () => {
    const { agent, calls } = agentRecording({}, (u) => {
        if (u.startsWith('https://auth.tickets.example/')) return jsonResponse({ access_token: 'other-at', token_type: 'Bearer', expires_in: 60 });
        return undefined;
    });
    await agent.redeemWorkloadGrant('GRANT.JWT.VALUE', 'https://tickets.example/mcp', { tokenEndpoint: 'https://auth.tickets.example/oauth/token' });
    const external = calls.find((c) => c.url.startsWith('https://auth.tickets.example/'));
    assert.ok(external);
    assert.equal(external.traceparent, undefined);
});

test('AAuthClient and attestWorkload send traceparent too', async () => {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url: String(url), traceparent: headerOf(init, 'traceparent') });
        return jsonResponse({ access_token: 'at', token_type: 'Bearer', expires_in: 300, agent_token: 'x' });
    };
    await attestWorkload({ baseUrl: BASE, orgId: 'acme', agentId: 'agt_1', attestationToken: 'oidc.token.value', fetch });
    const client = new AAuthClient({
        baseUrl: BASE, orgId: 'acme', agentIdentifier: 'https://agent.example/agent.json', privateKeyPem: generateKeypair().privateKeyPem, fetch,
    });
    await client.signedRequest('GET', 'https://auth.example.com/orgs/acme/api/v1/agents/me', { authToken: 'aauth.token' });
    await client.discoverIssuer().catch(() => undefined);
    assert.ok(calls.length >= 3, `requests: ${calls.length}`);
    for (const call of calls) assert.equal(isValidTraceparent(call.traceparent), true, call.url);
});
