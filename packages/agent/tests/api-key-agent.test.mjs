// An agent with an API key (agk_): the key goes to LumoAuth's own origin as a
// bearer credential, and to LumoAuth's token endpoint as the client ID. It is
// never a subject token or an actor token, it goes to no other origin, and it
// is in no error and no debug form.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import { LumoAgent, DpopProofSigner, LumoAuthConfigError, LumoAuthValidationError } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const ORG = 'acme';
const KEY = 'agk_3f0c9a51d2SECRETKEY';

function recording(options = {}) {
    const calls = [];
    const agent = new LumoAgent({
        baseUrl: BASE,
        orgId: ORG,
        apiKey: KEY,
        fetch: async (url, init = {}) => {
            const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers) : { ...(init.headers ?? {}) };
            calls.push({ url: String(url), method: init.method, headers, body: init.body === undefined ? '' : String(init.body) });
            return new Response(JSON.stringify({ allowed: true, capabilities: ['reports:send'], auth_req_id: 'req-1', token: 'txn', access_token: 'at', issued_token_type: 'urn:ietf:params:oauth:token-type:txn_token' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        },
        ...options,
    });
    return { agent, calls };
}

/** Every text in which a key could show up. */
const shown = (value) => [inspect(value, { depth: 8 }), inspect(value, { depth: 8, showHidden: true }), JSON.stringify(value) ?? '', String(value), value instanceof Error ? `${value.message} ${value.stack}` : ''].join('\n');

test('the key is the bearer credential of the agent routes, and no token is requested', async () => {
    const { agent, calls } = recording();
    await agent.isAllowed('reports:send');
    await agent.reportToolCalls([{ tool: 't', decision: 'allowed' }]);
    await agent.startUserAuthorization({ loginHint: 'ada@acme.com', authorizationDetails: { type: 'payment' } });
    assert.equal(calls.length, 3);
    for (const call of calls) {
        assert.equal(new URL(call.url).origin, BASE);
        assert.equal(call.headers.Authorization, `Bearer ${KEY}`);
        assert.equal(call.headers.DPoP, undefined);
        assert.ok(!call.url.endsWith('/oauth/token'), 'no token request');
        assert.ok(!call.body.includes(KEY), 'the key is in no request body');
    }
    assert.equal(agent.tokenType, 'Bearer');
});

test('no public call returns the key: a call that returns a token throws, and readiness makes no request', async () => {
    for (const call of ['getAccessToken', 'authenticate']) {
        const { agent, calls } = recording();
        const outcome = await agent[call]().then((value) => ({ value }), (error) => ({ error }));
        assert.equal(outcome.value, undefined, `${call} must not return a value`);
        assert.ok(outcome.error instanceof LumoAuthConfigError, `${call}: ${outcome.error}`);
        // The message says that there is no access token, and names calls that work.
        assert.match(outcome.error.message, /no access token/);
        assert.match(outcome.error.message, /ensureAuthenticated\(\)/);
        assert.match(outcome.error.message, /ask\(\)/);
        assert.ok(!shown(outcome.error).includes(KEY), `${call}: the key is in no error`);
        assert.equal(calls.length, 0, `${call} makes no request`);
    }
    // The call that only reports readiness succeeds, returns nothing and makes no request.
    const { agent, calls } = recording();
    assert.equal(await agent.ensureAuthenticated(), undefined);
    assert.equal(calls.length, 0);
    assert.deepEqual(agent.tokenScopes, []);
    // A wrong configuration still fails at this call.
    const noOrg = new LumoAgent({ baseUrl: BASE, apiKey: KEY, fetch: async () => new Response('{}') });
    await assert.rejects(noOrg.ensureAuthenticated(), LumoAuthConfigError);
    // A spread and Object.entries() of the client hold no key.
    for (const [name, value] of Object.entries(agent)) assert.notEqual(value, KEY, name);
    assert.ok(!Object.values({ ...agent }).includes(KEY));
});

test('the internal request of the SDK adds the key for LumoAuth only, and never hands it out', async () => {
    const { agent, calls } = recording();
    const answer = await agent.lumoAuthFetch(`${BASE}/orgs/${ORG}/api/v1/oauth/userinfo`, { method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer from-the-caller' } });
    assert.equal(answer.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${BASE}/orgs/${ORG}/api/v1/oauth/userinfo`);
    assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);
    assert.equal(calls[0].headers.DPoP, undefined);
    // A path of the organization works too.
    await agent.lumoAuthFetch(`/orgs/${ORG}/api/v1/agents/me`);
    assert.equal(new URL(calls[1].url).origin, BASE);
    // Another origin is refused before the key is read, and nothing is sent.
    for (const address of ['https://other.example/x', `${BASE}.other.example/x`, '//other.example/x', `https://user@app.lumoauth.dev/orgs/${ORG}/api/v1/agents/me`]) {
        const again = recording();
        const error = await again.agent.lumoAuthFetch(address).then(() => null, (e) => e);
        assert.ok(error instanceof LumoAuthValidationError, `${address}: ${error}`);
        assert.ok(!shown(error).includes(KEY));
        assert.equal(again.calls.length, 0, address);
    }
});

test('the Guard reads the snapshot of an API-key agent through the internal request, and never holds the key', async () => {
    const { LumoAuthBackend } = await import('../dist/guard/index.mjs');
    const calls = [];
    const fetchFn = async (url, init = {}) => {
        const headers = new Headers(init.headers ?? {});
        calls.push({ url: String(url), authorization: headers.get('authorization'), dpop: headers.get('dpop') });
        const body = String(url).endsWith('/agents/me')
            ? { identity: { agent_id: 'agt_1', status: 'active' }, capabilities: ['tier:read'] }
            : { sub: 'agt_1', budget_policy: null };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const agent = new LumoAgent({ baseUrl: BASE, orgId: ORG, apiKey: KEY, fetch: fetchFn });
    // A fetch of the Guard's own that would show a second path for the credential.
    const guardFetch = async () => {
        throw new Error('the Guard must not send a request of its own for an agent that has lumoAuthFetch');
    };
    const snapshot = await new LumoAuthBackend(agent, { fetch: guardFetch }).snapshot();
    assert.equal(snapshot.status, 'active');
    assert.deepEqual([...snapshot.capabilities], ['tier:read']);
    assert.deepEqual(calls.map((call) => new URL(call.url).pathname), [`/orgs/${ORG}/api/v1/agents/me`, `/orgs/${ORG}/api/v1/oauth/userinfo`]);
    for (const call of calls) {
        assert.equal(new URL(call.url).origin, BASE);
        assert.equal(call.authorization, `Bearer ${KEY}`);
        assert.equal(call.dpop, null);
    }
});

test('the calls of the vector that work with a key send it to LumoAuth as the bearer credential', async () => {
    const works = {
        ask: (agent) => agent.ask('reports:send'),
        isAllowed: (agent) => agent.isAllowed('reports:send'),
        getCurrentAgent: (agent) => agent.getCurrentAgent(),
        budget: (agent) => agent.budget(),
        'approvals.create': (agent) => agent.approvals.create({ taskId: 't', reason: 'r' }).catch(() => undefined),
        'approvals.getStatus': (agent) => agent.approvals.getStatus('tok_1'),
        'approvals.redeem': (agent) => agent.approvals.redeem('tok_1').catch(() => undefined),
        reportToolCalls: (agent) => agent.reportToolCalls([{ tool: 't', decision: 'allowed' }]),
        reportUsage: (agent) => agent.reportUsage({ tokens: 10 }),
        'jit.createTask': (agent) => agent.jit.createTask({ name: 'n' }),
        'jit.requestPermission': (agent) => agent.jit.requestPermission({ type: 't' }, { taskId: 'task_1', waitForApproval: false }),
        'jit.redeem with grantId': (agent) => agent.jit.redeem({ grantId: 'g1' }).catch(() => undefined),
        startUserAuthorization: (agent) => agent.startUserAuthorization({ loginHint: 'ada@acme.com', authorizationDetails: { type: 'payment' } }),
    };
    for (const [name, call] of Object.entries(works)) {
        const { agent, calls } = recording();
        await call(agent);
        assert.equal(calls.length, 1, `${name} makes one request`);
        assert.equal(new URL(calls[0].url).origin, BASE, name);
        assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`, name);
        assert.ok(!calls[0].body.includes(KEY), `${name}: the key is in no request body`);
    }
});

test('at the token endpoint of LumoAuth the key is the client ID of the CIBA poll, and never a subject or actor token', async () => {
    const { agent, calls } = recording();
    await agent.pollUserAuthorization('req-1').catch(() => undefined);
    assert.equal(calls.length, 1);
    for (const call of calls) {
        assert.equal(call.url, `${BASE}/orgs/${ORG}/api/v1/oauth/token`);
        const form = new URLSearchParams(call.body);
        assert.equal(form.get('client_id'), KEY);
        assert.notEqual(form.get('subject_token'), KEY);
        assert.notEqual(form.get('actor_token'), KEY);
        assert.equal(form.get('client_secret'), null);
        assert.equal(call.headers.Authorization, undefined);
    }
});

test('a call that needs the access token of the agent is a configuration error, and makes no request', async () => {
    const attempts = {
        'mcp.getToken': (agent) => agent.mcp.getToken('https://mcp.example.com/mcp'),
        'mcp.getTokenDetailed': (agent) => agent.mcp.getTokenDetailed('https://mcp.example.com/mcp'),
        requestWorkloadGrant: (agent) => agent.requestWorkloadGrant('https://auth.tickets.example'),
        requestTransactionToken: (agent) => agent.requestTransactionToken('INCOMING_TOKEN', { purpose: 'refund' }),
        getAccessToken: (agent) => agent.getAccessToken(),
        authenticate: (agent) => agent.authenticate(),
        'delegation.exchange': (agent) => agent.delegation.exchange('session-1'),
        'delegation.request (another host)': (agent) => agent.delegation.request('session-1', 'GET', 'https://api.example.com/v1/items', { allowedOrigins: ['https://api.example.com'] }),
        'delegation.request (a path)': (agent) => agent.delegation.request('session-1', 'GET', '/api/v1/oauth/userinfo'),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
        const { agent, calls } = recording();
        // A session with user tokens, so that the exchange reaches the actor token.
        agent.delegation.setUserTokens?.('session-1', { accessToken: 'USER_TOKEN' });
        const error = await attempt(agent).then(() => null, (e) => e);
        assert.ok(error instanceof Error, `${name} must throw`);
        assert.ok(!shown(error).includes(KEY), `${name}: the key is in no error`);
        for (const call of calls) {
            assert.ok(!call.body.includes(KEY), `${name}: the key is in no request body`);
            assert.ok(!Object.values(call.headers).some((v) => String(v).includes(KEY)) || new URL(call.url).origin === BASE, name);
            assert.equal(new URL(call.url).origin, BASE, `${name}: no request to another origin`);
        }
        if (!/delegation/.test(name)) {
            assert.ok(error instanceof LumoAuthConfigError, `${name}: ${error}`);
            assert.equal(calls.length, 0, name);
        }
    }
});

test('the key cases of sdk-contract/vectors/agent-api-key.json', async () => {
    const { readFileSync, existsSync } = await import('node:fs');
    const file = [process.env.LUMO_SDK_CONTRACT, new URL('../../../../sdk-contract', import.meta.url).pathname]
        .filter(Boolean)
        .map((dir) => `${dir}/vectors/agent-api-key.json`)
        .find((path) => existsSync(path));
    if (!file) return;
    const vector = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(vector.cases.length >= 5);
    for (const c of vector.cases) {
        const create = () => new LumoAgent({ baseUrl: BASE, orgId: ORG, apiKey: c.key, fetch: async () => new Response('{}') });
        if (c.valid) {
            assert.doesNotThrow(create, c.key);
            continue;
        }
        assert.throws(create, (error) => {
            assert.ok(error instanceof LumoAuthConfigError, `${c.key}: ${error}`);
            if (c.key.length > 6) assert.ok(!shown(error).includes(c.key), 'the value is not in the error');
            return true;
        });
    }
    // Printable ASCII only after the prefix.
    for (const bad of ['agk_caf\u00e9', 'agk_tab\tinside', 'agk_\u0000zero', 'agk_del\u007f']) {
        assert.throws(() => new LumoAgent({ baseUrl: BASE, orgId: ORG, apiKey: bad }), LumoAuthConfigError);
    }
});

test('the actor token of a token exchange is never the key', async () => {
    const { agent, calls } = recording();
    // Reach the exchange with a stored user token, whatever the name of the store is.
    const store = agent.delegation;
    const sessions = Object.entries(store).find(([, value]) => value instanceof Map && value.size === 0);
    for (const [name, value] of Object.entries(store)) {
        if (value instanceof Map && /userTokens/.test(name)) value.set('session-1', { accessToken: 'USER_TOKEN', expiresAt: Date.now() + 60_000 });
    }
    assert.ok(sessions, 'the delegation module keeps its sessions in a map');
    const error = await agent.delegation.exchange('session-1').then(() => null, (e) => e);
    assert.ok(error instanceof LumoAuthConfigError, String(error));
    assert.match(error.message, /API key/);
    assert.ok(!shown(error).includes(KEY));
    assert.equal(calls.length, 0);
});

test('a request path that would name another host is refused, and the key goes nowhere', async () => {
    for (const address of ['@other.example/x', '.other.example/x', '//other.example/x', 'https://other.example/x']) {
        const { agent, calls } = recording();
        const error = await agent.delegation.request('session-1', 'GET', address).then(() => null, (e) => e);
        assert.ok(error instanceof Error, address);
        assert.ok(!calls.some((call) => JSON.stringify(call).includes(KEY)), address);
        if (!address.startsWith('https://')) assert.ok(error instanceof LumoAuthValidationError, `${address}: ${error}`);
    }
});

test('an API key and DPoP together are a configuration error', () => {
    assert.throws(() => new LumoAgent({ baseUrl: BASE, orgId: ORG, apiKey: KEY, dpop: DpopProofSigner.generate('ES256') }), (error) => {
        assert.ok(error instanceof LumoAuthConfigError);
        assert.match(error.message, /DPoP/);
        assert.ok(!shown(error).includes(KEY));
        return true;
    });
});

test('a key that does not start with agk_ is refused, and the error does not show it', () => {
    for (const bad of ['lmk_ORGANIZATION_KEY_VALUE', 'sk_live_SOMETHING_ELSE', 'AGK_UPPER_CASE_VALUE', 'agk_', 'agk_with space', ' agk_leading_space', 'agk_trailing\n', 42]) {
        assert.throws(() => new LumoAgent({ baseUrl: BASE, orgId: ORG, apiKey: bad }), (error) => {
            assert.ok(error instanceof LumoAuthConfigError, `${bad}: ${error}`);
            assert.match(error.message, /agk_/);
            if (typeof bad === 'string' && bad.length > 6) assert.ok(!shown(error).includes(bad), 'the value is not in the error');
            return true;
        });
    }
    // The same check for a key of the environment.
    const saved = process.env.LUMOAUTH_AGENT_API_KEY;
    process.env.LUMOAUTH_AGENT_API_KEY = 'lmk_ORGANIZATION_KEY_VALUE';
    try {
        assert.throws(() => new LumoAgent({ baseUrl: BASE, orgId: ORG }), (error) => error instanceof LumoAuthConfigError && !shown(error).includes('lmk_ORGANIZATION_KEY_VALUE'));
    } finally {
        if (saved === undefined) delete process.env.LUMOAUTH_AGENT_API_KEY;
        else process.env.LUMOAUTH_AGENT_API_KEY = saved;
    }
});

test('the key is in no debug form of the agent or of its parts', async () => {
    const { agent } = recording();
    await agent.isAllowed('reports:send');
    assert.ok(!shown(agent).includes(KEY));
    for (const part of ['agents', 'approvals', 'jit', 'mcp', 'delegation', 'vault', 'grants', 'usage']) {
        assert.ok(!shown(agent[part]).includes(KEY), part);
    }
    assert.match(inspect(agent), /"authentication":"api_key"/);
});
