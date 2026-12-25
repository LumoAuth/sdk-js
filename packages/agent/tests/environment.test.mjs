// The environment names of @lumoauth/agent (sdk-contract/env.json): the
// standard LUMOAUTH_ name is read first, the earlier name still works alone,
// and an empty standard name falls back to the earlier one.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AAuthClient, ClientAssertionSigner, LumoAgent, attestWorkload, generateKeypair } from '../dist/index.mjs';

const clear = () => {
    for (const name of Object.keys(process.env)) {
        if (/^(LUMOAUTH_|LUMO_|AGENT_)/.test(name)) delete process.env[name];
    }
};
clear();
afterEach(clear);

const BASE = 'https://app.lumoauth.dev';
const HOME = '/nonexistent/lumoauth-home';

function jsonResponse(body) {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

/** The form of the agent's token request. */
async function tokenForm(options = {}) {
    let form;
    const agent = new LumoAgent({
        home: HOME,
        fetch: async (url, init) => {
            form = Object.fromEntries(new URLSearchParams(String(init.body)));
            form.url = String(url);
            return jsonResponse({ access_token: 'at', token_type: 'Bearer', expires_in: 3600 });
        },
        ...options,
    });
    await agent.authenticate();
    return form;
}

test('the standard names configure the agent', async () => {
    process.env.LUMOAUTH_ORG_ID = 'acme';
    process.env.LUMOAUTH_AGENT_CLIENT_ID = 'agt_standard';
    process.env.LUMOAUTH_AGENT_CLIENT_SECRET = 'secret-standard';
    const form = await tokenForm();
    assert.equal(form.url, `${BASE}/orgs/acme/api/v1/oauth/token`);
    assert.equal(form.client_id, 'agt_standard');
    assert.equal(form.client_secret, 'secret-standard');
});

test('the standard name wins over the earlier name', async () => {
    Object.assign(process.env, {
        LUMOAUTH_ORG_ID: 'acme', LUMO_ORG_ID: 'old-org',
        LUMOAUTH_AGENT_CLIENT_ID: 'agt_standard', AGENT_CLIENT_ID: 'agt_old',
        LUMOAUTH_AGENT_CLIENT_SECRET: 'secret-standard', AGENT_CLIENT_SECRET: 'secret-old',
    });
    const form = await tokenForm();
    assert.equal(form.url, `${BASE}/orgs/acme/api/v1/oauth/token`);
    assert.equal(form.client_id, 'agt_standard');
    assert.equal(form.client_secret, 'secret-standard');
});

test('the earlier names still work alone', async () => {
    Object.assign(process.env, { LUMO_ORG_ID: 'old-org', AGENT_CLIENT_ID: 'agt_old', AGENT_CLIENT_SECRET: 'secret-old' });
    const form = await tokenForm();
    assert.equal(form.url, `${BASE}/orgs/old-org/api/v1/oauth/token`);
    assert.equal(form.client_id, 'agt_old');
    assert.equal(form.client_secret, 'secret-old');
});

test('an empty standard name falls back to the earlier name', async () => {
    Object.assign(process.env, {
        LUMOAUTH_ORG_ID: '', LUMO_ORG_ID: 'old-org',
        LUMOAUTH_AGENT_CLIENT_ID: '', AGENT_CLIENT_ID: 'agt_old',
        LUMOAUTH_AGENT_CLIENT_SECRET: '', AGENT_CLIENT_SECRET: 'secret-old',
    });
    const form = await tokenForm();
    assert.equal(form.url, `${BASE}/orgs/old-org/api/v1/oauth/token`);
    assert.equal(form.client_id, 'agt_old');
    assert.equal(form.client_secret, 'secret-old');
});

test('an option wins over every environment name', async () => {
    Object.assign(process.env, { LUMOAUTH_ORG_ID: 'env-org', LUMOAUTH_AGENT_CLIENT_ID: 'agt_env', LUMOAUTH_AGENT_CLIENT_SECRET: 'secret-env', LUMOAUTH_URL: 'https://eu.app.lumoauth.dev' });
    const form = await tokenForm({ baseUrl: BASE, orgId: 'acme', clientId: 'agt_option', clientSecret: 'secret-option' });
    assert.equal(form.url, `${BASE}/orgs/acme/api/v1/oauth/token`);
    assert.equal(form.client_id, 'agt_option');
    assert.equal(form.client_secret, 'secret-option');
});

test('the private key and its key ID: standard names, and the earlier names alone', async () => {
    const pem = ClientAssertionSigner.generate().privateKeyPem ?? generateKeypair().privateKeyPem;
    const header = (form) => JSON.parse(Buffer.from(form.client_assertion.split('.')[0], 'base64url').toString());

    Object.assign(process.env, { LUMOAUTH_ORG_ID: 'acme', LUMOAUTH_AGENT_CLIENT_ID: 'agt_1', LUMOAUTH_AGENT_PRIVATE_KEY: pem, LUMOAUTH_AGENT_KEY_ID: 'kid-standard', AGENT_KEY_ID: 'kid-old' });
    assert.equal(header(await tokenForm()).kid, 'kid-standard');

    clear();
    Object.assign(process.env, { LUMOAUTH_ORG_ID: 'acme', AGENT_CLIENT_ID: 'agt_1', AGENT_PRIVATE_KEY: pem, AGENT_KEY_ID: 'kid-old' });
    const form = await tokenForm();
    assert.equal(header(form).kid, 'kid-old');
    assert.equal(form.client_secret, undefined);
});

test('LUMOAUTH_AGENT_API_KEY: the key is the bearer credential, and a secret of the environment wins over it', async () => {
    Object.assign(process.env, { LUMOAUTH_ORG_ID: 'acme', LUMOAUTH_AGENT_API_KEY: 'agk_env' });
    const calls = [];
    const agent = new LumoAgent({ home: HOME, fetch: async (url, init) => { calls.push(init.headers); return jsonResponse({ allowed: true, action: 'a:b' }); } });
    assert.equal(await agent.isAllowed('a:b'), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].Authorization, 'Bearer agk_env');

    Object.assign(process.env, { LUMOAUTH_AGENT_CLIENT_ID: 'agt_1', LUMOAUTH_AGENT_CLIENT_SECRET: 's' });
    assert.equal((await tokenForm()).client_secret, 's');
});

test('error messages name the standard names only', async () => {
    process.env.LUMOAUTH_ORG_ID = 'acme';
    const agent = new LumoAgent({ home: HOME });
    const error = await agent.authenticate().catch((e) => e);
    assert.match(error.message, /LUMOAUTH_AGENT_CLIENT_SECRET/);
    assert.doesNotMatch(error.message, /(^|[^_])AGENT_(CLIENT|PRIVATE|KEY)/);
    assert.doesNotMatch(error.message, /LUMO_ORG_ID|LUMOAUTH_AGENT_TOKEN/);
    assert.throws(() => new LumoAgent({ home: HOME, clientSecret: 's' }), (err) => /LUMOAUTH_AGENT_CLIENT_ID/.test(err.message) && !/(^|[^_])AGENT_CLIENT_ID/.test(err.message));
});

test('attestWorkload and AAuthClient read the organization the same way, and attestWorkload reads LUMOAUTH_AGENT_ID', async () => {
    Object.assign(process.env, { LUMO_ORG_ID: 'old-org', LUMOAUTH_AGENT_ID: 'agt_env' });
    const urls = [];
    const fetch = async (url) => { urls.push(String(url)); return jsonResponse({ access_token: 'at', token_type: 'Bearer', expires_in: 300 }); };
    await attestWorkload({ attestationToken: 'oidc.token', fetch });
    assert.equal(urls[0], `${BASE}/orgs/old-org/api/v1/agents/agt_env/attest`);
    process.env.LUMOAUTH_ORG_ID = 'acme';
    await attestWorkload({ agentId: 'agt_option', attestationToken: 'oidc.token', fetch });
    assert.equal(urls[1], `${BASE}/orgs/acme/api/v1/agents/agt_option/attest`);

    const client = new AAuthClient({ agentIdentifier: 'https://agent.example/agent.json', privateKeyPem: generateKeypair().privateKeyPem, fetch });
    assert.match(client.issuer, /\/orgs\/acme\//);
    delete process.env.LUMOAUTH_AGENT_ID;
    await assert.rejects(attestWorkload({ attestationToken: 'oidc.token', fetch }), /LUMOAUTH_AGENT_ID/);
});
