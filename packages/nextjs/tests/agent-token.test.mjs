// agentTokenForUser(): the agent's token for the user of the application's own
// sign-in library. The helper names no identity provider; the tests give it
// a function and a stand-in agent, and for the whole path a real LumoAgent
// with a stand-in token endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LumoAgent } from '@lumoauth/agent';
import { agentTokenForUser, forgetAgentTokens } from './.build/agent-token.mjs';

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'RS256' })}.${b64(claims)}.c2ln`;
const now = () => Math.floor(Date.now() / 1000);

/** An agent that records each request and answers with a new token that lives `lifetime` seconds. */
function fakeAgent({ lifetime = 600, opaque = false } = {}) {
    const requests = [];
    return {
        requests,
        async tokenForUser(options) {
            requests.push(options);
            return opaque ? `opaque-${requests.length}` : jwt({ sub: 'usr_1', exp: now() + lifetime, n: requests.length });
        },
    };
}

test('it gives the user token of the function to the agent, with scope and resource', async () => {
    const agent = fakeAgent();
    const userToken = jwt({ iss: 'https://idp.example', sub: 'user_1', exp: now() + 300 });
    const token = await agentTokenForUser(async () => userToken, { agent, scope: 'invoices:read', resource: 'https://api.example.com' });
    assert.equal(typeof token, 'string');
    assert.deepEqual(agent.requests, [{ subjectToken: userToken, scope: 'invoices:read', resource: 'https://api.example.com' }]);

    // A function that is not async works too, and no option is sent that was not given.
    const plain = fakeAgent();
    await agentTokenForUser(() => userToken, { agent: plain });
    assert.deepEqual(plain.requests, [{ subjectToken: userToken }]);
});

test('nobody signed in: null, and the agent is not asked', async () => {
    const agent = fakeAgent();
    for (const nothing of [null, undefined, '']) {
        assert.equal(await agentTokenForUser(() => nothing, { agent }), null);
    }
    assert.equal(agent.requests.length, 0);
});

test('a value that is no function is refused', async () => {
    await assert.rejects(() => agentTokenForUser('token', { agent: fakeAgent() }), { name: 'LumoAuthValidationError' });
    await assert.rejects(() => agentTokenForUser(undefined), { name: 'LumoAuthValidationError' });
});

test('the answer is kept for the same user token, scope and resource, and for nothing else', async () => {
    const agent = fakeAgent();
    const first = jwt({ sub: 'user_1', exp: now() + 300 });
    const second = jwt({ sub: 'user_2', exp: now() + 300 });

    const a = await agentTokenForUser(() => first, { agent, scope: ['b', 'a'] });
    assert.equal(await agentTokenForUser(() => first, { agent, scope: 'a b' }), a, 'the order of the scopes does not count');
    assert.equal(agent.requests.length, 1);

    assert.notEqual(await agentTokenForUser(() => second, { agent, scope: 'a b' }), a, 'another user');
    assert.notEqual(await agentTokenForUser(() => first, { agent, scope: 'a' }), a, 'another scope');
    assert.notEqual(await agentTokenForUser(() => first, { agent, scope: 'a b', resource: 'https://api.example.com' }), a, 'another resource');
    assert.equal(agent.requests.length, 4);

    // Another agent is another actor: it gets its own answer.
    const other = fakeAgent();
    await agentTokenForUser(() => first, { agent: other, scope: 'a b' });
    assert.equal(other.requests.length, 1);

    // cache: false asks every time.
    await agentTokenForUser(() => first, { agent, scope: 'a b', cache: false });
    assert.equal(agent.requests.length, 5);

    // Forgotten on request.
    forgetAgentTokens(agent);
    await agentTokenForUser(() => first, { agent, scope: 'a b' });
    assert.equal(agent.requests.length, 6);
});

test('two calls at the same time make one request', async () => {
    const agent = fakeAgent();
    const userToken = jwt({ sub: 'user_1', exp: now() + 300 });
    const [a, b] = await Promise.all([agentTokenForUser(() => userToken, { agent }), agentTokenForUser(() => userToken, { agent })]);
    assert.equal(a, b);
    assert.equal(agent.requests.length, 1);
});

test('a token near its expiry, a token without an expiry and an expired user token are not kept', async () => {
    const userToken = jwt({ sub: 'user_1', exp: now() + 300 });
    const short = fakeAgent({ lifetime: 20 });
    await agentTokenForUser(() => userToken, { agent: short });
    await agentTokenForUser(() => userToken, { agent: short });
    assert.equal(short.requests.length, 2, 'less than 30 seconds left');

    const opaque = fakeAgent({ opaque: true });
    await agentTokenForUser(() => userToken, { agent: opaque });
    await agentTokenForUser(() => userToken, { agent: opaque });
    assert.equal(opaque.requests.length, 2, 'no readable expiry');

    // The user's token ends in 10 seconds: the answer is not served after that, so it is not kept at all.
    const ending = jwt({ sub: 'user_1', exp: now() + 10 });
    const agent = fakeAgent();
    await agentTokenForUser(() => ending, { agent });
    await agentTokenForUser(() => ending, { agent });
    assert.equal(agent.requests.length, 2, 'the user token ends first');
});

test('a refusal of LumoAuth reaches the caller and is not kept', async () => {
    const userToken = jwt({ sub: 'user_1', exp: now() + 300 });
    let calls = 0;
    const agent = {
        async tokenForUser() {
            calls += 1;
            throw Object.assign(new Error('invalid_grant: the issuer is not registered'), { code: 'invalid_grant' });
        },
    };
    await assert.rejects(() => agentTokenForUser(() => userToken, { agent }), { code: 'invalid_grant' });
    await assert.rejects(() => agentTokenForUser(() => userToken, { agent }), { code: 'invalid_grant' });
    assert.equal(calls, 2);
});

test('with a real LumoAgent the token endpoint gets the exchange of the contract', async () => {
    const BASE = 'https://auth.acme.test';
    const seen = [];
    const fetchFn = async (url, init) => {
        const body = new URLSearchParams(String(init?.body ?? ''));
        seen.push({ url: String(url), body });
        const answer = body.get('grant_type') === 'client_credentials' ? { access_token: 'agent-tok', token_type: 'Bearer', expires_in: 3600 } : { access_token: jwt({ sub: 'usr_ext_1', act: { sub: 'agent_agt_1' }, exp: now() + 600 }), token_type: 'Bearer', expires_in: 600 };
        return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const agent = new LumoAgent({ baseUrl: BASE, orgId: 'acme', clientId: 'agt_1', clientSecret: 's', fetch: fetchFn });
    const userToken = jwt({ iss: 'https://idp.example', sub: 'user_1', exp: now() + 300 });

    const token = await agentTokenForUser(() => userToken, { agent, scope: 'invoices:read' });
    assert.equal(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub, 'usr_ext_1');
    const exchange = seen.find((request) => request.body.get('grant_type') === 'urn:ietf:params:oauth:grant-type:token-exchange');
    assert.equal(exchange.url, `${BASE}/orgs/acme/api/v1/oauth/token`);
    assert.deepEqual(Object.fromEntries(exchange.body), {
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: userToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        actor_token: 'agent-tok',
        actor_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        scope: 'invoices:read',
    });
});

test('the helper imports no package of an identity provider', () => {
    const source = readFileSync(new URL('../src/agent-token.ts', import.meta.url), 'utf8');
    // The import statements of the module, not the example in its comment.
    const imported = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
    assert.deepEqual(imported.sort(), ['@lumoauth/agent', '@lumoauth/shared', 'node:crypto']);
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const named = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });
    assert.deepEqual(named.filter((name) => /clerk|auth0|next-auth|supabase|firebase/.test(name)), []);
});
