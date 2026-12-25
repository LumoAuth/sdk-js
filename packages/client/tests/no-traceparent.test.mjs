// Code that runs in a browser never sends `traceparent`: a browser would need
// a CORS preflight that allows the header. The browser client therefore sends
// none, whatever the caller passes and whatever tracing the page has loaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LumoAuth, AuthModule, HttpClient, traceFetch } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

function recorder() {
    const calls = [];
    const fetch = async (url, init = {}) => {
        const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers) : { ...(init.headers ?? {}) };
        calls.push({ url: String(url), headers });
        const body = String(url).includes('/oauth/token')
            ? { access_token: 'at-1', token_type: 'Bearer', expires_in: 60 }
            : { allowed: true, permission: 'documents.edit', action: 'a:b', sub: 'u-1', status: 'pending', object: 'document:1', relation: 'viewer' };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    return { calls, fetch };
}

const noTraceparent = (calls) => {
    assert.ok(calls.length > 0);
    for (const call of calls) {
        assert.ok(!Object.keys(call.headers).some((name) => name.toLowerCase() === 'traceparent'), call.url);
    }
};

/** What `@opentelemetry/api` registers, with an active sampled span. */
function withOpenTelemetrySpan(run) {
    const key = Symbol.for('opentelemetry.js.api.1');
    const before = globalThis[key];
    const span = { spanContext: () => ({ traceId: '55555555555555555555555555555555', spanId: '6666666666666666', traceFlags: 1 }) };
    globalThis[key] = { context: { active: () => ({ getValue: () => span }) } };
    return Promise.resolve(run()).finally(() => {
        if (before === undefined) delete globalThis[key];
        else globalThis[key] = before;
    });
}

test('the browser client sends no traceparent on any namespace', async () => {
    const { calls, fetch } = recorder();
    const lumo = new LumoAuth({ baseUrl: BASE, orgId: 'acme', clientId: 'spa-1', token: 'user-at', cache: false, fetch });
    await lumo.permissions.check('documents.edit');
    await lumo.zanzibar.check({ object: 'document:1', relation: 'viewer', subject: 'user:u-1' });
    await lumo.abac.check({ resourceType: 'document', action: 'read' });
    await lumo.agents.ask('documents:read');
    await lumo.approvals.getStatus('apt_1');
    await lumo.auth.getUserInfo('user-at');
    await lumo.auth.refreshToken('rt-1');
    noTraceparent(calls);
});

test('a per-call traceparent is not sent from the browser client either', async () => {
    const { calls, fetch } = recorder();
    const lumo = new LumoAuth({ baseUrl: BASE, orgId: 'acme', clientId: 'spa-1', token: 'user-at', cache: false, fetch });
    await lumo.agents.ask('documents:read', undefined, { traceparent: TRACEPARENT });
    assert.equal(await lumo.agents.isAllowed('documents:read', undefined, { traceparent: TRACEPARENT }), true);
    await lumo.agents.authorizeMcpTool('mcp_0123456789abcdef01234567', 'search', { traceparent: TRACEPARENT }).catch(() => undefined);
    noTraceparent(calls);
});

test('an OpenTelemetry span on the page changes nothing', async () => {
    const { calls, fetch } = recorder();
    const lumo = new LumoAuth({ baseUrl: BASE, orgId: 'acme', clientId: 'spa-1', token: 'user-at', cache: false, fetch });
    await withOpenTelemetrySpan(async () => {
        await lumo.agents.ask('documents:read');
        await lumo.auth.getUserInfo('user-at');
    });
    noTraceparent(calls);
});

test('the modules that @lumoauth/react builds (AuthModule, HttpClient without options) send none', async () => {
    const { calls, fetch } = recorder();
    const auth = new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'spa-1', fetch });
    await auth.getUserInfo('user-at');
    await auth.refreshToken('rt-1');
    await new HttpClient({ baseUrl: BASE, orgId: 'acme', token: 'user-at', fetch }).get('/api/v1/oauth/userinfo');
    noTraceparent(calls);
});

test('the same modules send the header only when server code switches it on', async () => {
    const { calls, fetch } = recorder();
    await withOpenTelemetrySpan(async () => {
        await new AuthModule({ baseUrl: BASE, orgId: 'acme', clientId: 'app-1', fetch, traceparent: true }).getUserInfo('user-at');
        await new HttpClient({ baseUrl: BASE, orgId: 'acme', token: 't', fetch, traceparent: () => TRACEPARENT }).get('/api/v1/oauth/userinfo');
    });
    assert.equal(calls[0].headers.traceparent, '00-55555555555555555555555555555555-6666666666666666-01');
    assert.equal(calls[1].headers.traceparent, TRACEPARENT);
});

test('traceFetch keeps a traceparent header that the caller set, in every header form', async () => {
    const { calls, fetch } = recorder();
    const traced = traceFetch(fetch, { traceparentProvider: () => '00-33333333333333333333333333333333-4444444444444444-01' });
    await traced(`${BASE}/a`, { headers: { traceparent: TRACEPARENT } });
    await traced(`${BASE}/b`, { headers: { Traceparent: TRACEPARENT } });
    await traced(`${BASE}/c`, { headers: new Headers({ traceparent: TRACEPARENT }) });
    await traced(`${BASE}/d`, { headers: [['traceparent', TRACEPARENT]] });
    await traced(`${BASE}/e`);
    const sent = calls.map((c) => Object.entries(c.headers).find(([name]) => name.toLowerCase() === 'traceparent')?.[1] ?? c.headers[0]?.[1]);
    assert.deepEqual(sent.slice(0, 3), [TRACEPARENT, TRACEPARENT, TRACEPARENT]);
    assert.equal(calls[4].headers.traceparent, '00-33333333333333333333333333333333-4444444444444444-01');
    // Wrapping twice does not add a second source.
    assert.equal(traceFetch(traced), traced);
});
