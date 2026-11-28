// Agent token vault: agent.listConnections() and agent.getConnectionToken()
// call /agents/me/connections with the agent's own access token, map the
// answers, and keep the server's reason (grant_not_found, agent_not_allowed,
// …) on the error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    LumoAgent,
    DpopProofSigner,
    LumoAuthConfigError,
    LumoAuthNotFoundError,
    LumoAuthPermissionDeniedError,
    LumoAuthBudgetExceededError,
    LumoAuthApiError,
} from '../dist/index.mjs';

const BASE = 'https://auth.example.com';
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const CONNECTION = {
    connection_id: 'conn_1f3a9c2b7d8e4a5f6b0c1d2e',
    name: 'Google Workspace',
    provider: 'google',
    provider_label: 'Google',
    grant_mode: 'authorization_code',
    scopes: ['openid', 'email'],
    user_delegated: true,
    machine_grant_status: null,
    linked_users: 12,
};

function agentWith(answer, options = {}) {
    const calls = [];
    const agent = new LumoAgent({
        baseUrl: BASE, orgId: 'acme', clientId: 'agt_1', clientSecret: 's',
        fetch: async (url, init) => {
            const u = String(url);
            calls.push({ url: u, method: init.method, headers: init.headers, body: init.body });
            if (u.endsWith('/oauth/token')) return json({ access_token: 'agent-at', token_type: options.dpop ? 'DPoP' : 'Bearer', expires_in: 3600 });
            return answer(u, init);
        },
        ...options,
    });
    return { agent, calls: () => calls.filter((c) => !c.url.endsWith('/oauth/token')) };
}

test('listConnections() reads the connections with the agent token and maps them', async () => {
    const { agent, calls } = agentWith(() => json({ agent: { agent_id: 'agt_1' }, connections: [CONNECTION], data: [CONNECTION] }));
    const list = await agent.listConnections();
    assert.deepEqual(list, [{
        connectionId: 'conn_1f3a9c2b7d8e4a5f6b0c1d2e',
        name: 'Google Workspace',
        provider: 'google',
        providerLabel: 'Google',
        grantMode: 'authorization_code',
        scopes: ['openid', 'email'],
        userDelegated: true,
        machineGrantStatus: null,
        linkedUsers: 12,
    }]);
    const [call] = calls();
    assert.equal(call.url, `${BASE}/orgs/acme/api/v1/agents/me/connections`);
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.Authorization, 'Bearer agent-at');
});

test('getConnectionToken() for a user sends user_id; for a machine connection no body', async () => {
    const issued = { access_token: 'ya29.provider-token', token_type: 'Bearer', expires_at: '2026-12-01T10:00:00+00:00', scopes: ['email'] };
    const { agent, calls } = agentWith(() => json(issued));
    const token = await agent.getConnectionToken('conn_1', { userId: 'ada@acme.com' });
    assert.deepEqual(token, { accessToken: 'ya29.provider-token', tokenType: 'Bearer', expiresAt: '2026-12-01T10:00:00+00:00', scopes: ['email'] });
    await agent.getConnectionToken('conn 2');
    const [forUser, machine] = calls();
    assert.equal(forUser.url, `${BASE}/orgs/acme/api/v1/agents/me/connections/conn_1/token`);
    assert.equal(forUser.method, 'POST');
    assert.deepEqual(JSON.parse(forUser.body), { user_id: 'ada@acme.com' });
    assert.equal(forUser.headers.Authorization, 'Bearer agent-at');
    assert.equal(machine.url, `${BASE}/orgs/acme/api/v1/agents/me/connections/conn%202/token`);
    assert.equal(machine.body, undefined);
});

test('getConnectionToken(): the server refusals keep their reason', async () => {
    const cases = [
        [404, { error: 'grant_not_found' }, LumoAuthNotFoundError],
        [403, { error: 'agent_not_allowed', message: 'This agent may not use the connection' }, LumoAuthPermissionDeniedError],
        [403, { error: 'delegation_not_permitted' }, LumoAuthPermissionDeniedError],
        [409, { error: 'grant_revoked', message: 'The user revoked the grant' }, LumoAuthApiError],
        [429, { error: 'budget_exceeded' }, LumoAuthBudgetExceededError],
    ];
    for (const [status, body, Cls] of cases) {
        const { agent } = agentWith(() => json(body, status, status === 429 ? { 'Retry-After': '60' } : {}));
        await assert.rejects(agent.getConnectionToken('conn_1', { userId: 'u-1' }), (e) => {
            assert.ok(e instanceof Cls, `${body.error}: ${e.constructor.name}`);
            assert.equal(e.statusCode, status);
            assert.equal(e.body.error, body.error, 'the reason stays in body.error');
            return true;
        });
    }
});

test('a DPoP-bound agent token travels with the DPoP scheme and a proof', async () => {
    const { agent, calls } = agentWith(() => json({ connections: [] }), { dpop: DpopProofSigner.generate() });
    assert.deepEqual(await agent.listConnections(), []);
    const [call] = calls();
    assert.equal(call.headers.Authorization, 'DPoP agent-at');
    assert.ok(call.headers.DPoP);
});

test('input checks before any request', async () => {
    const { agent, calls } = agentWith(() => json({}));
    await assert.rejects(agent.getConnectionToken(''), LumoAuthConfigError);
    await assert.rejects(agent.getConnectionToken('conn_1', { userId: 42 }), LumoAuthConfigError);
    assert.equal(calls().length, 0);
});

test('custom domain paths', async () => {
    const calls = [];
    const agent = new LumoAgent({
        customDomain: 'auth.acme.com', clientId: 'agt_1', clientSecret: 's',
        fetch: async (url) => {
            calls.push(String(url));
            return String(url).endsWith('/oauth/token') ? json({ access_token: 'at', expires_in: 60 }) : json({ connections: [] });
        },
    });
    await agent.listConnections();
    assert.equal(calls[1], 'https://auth.acme.com/api/v1/agents/me/connections');
});
