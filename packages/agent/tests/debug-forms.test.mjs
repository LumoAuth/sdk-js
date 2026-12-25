// What console.log(), util.inspect() and JSON.stringify() show of a client:
// public values, and never a secret, a private key or a token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { generateKeyPairSync } from 'node:crypto';

import { LumoAgent, AAuthClient } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';
const pem = (type, options) => generateKeyPairSync(type, options).privateKey.export({ type: 'pkcs8', format: 'pem' });
const keyText = (value) => value.split('\n')[1];

const forms = (value) => ({
    inspect: inspect(value, { depth: 8 }),
    'inspect with hidden members': inspect(value, { depth: 8, showHidden: true }),
    'JSON.stringify': JSON.stringify(value) ?? '',
    String: String(value),
    'console.log format': `${inspect({ wrapped: value }, { depth: 8 })}`,
});

function assertNoSecret(name, value, secrets) {
    for (const [form, text] of Object.entries(forms(value))) {
        for (const [what, secret] of Object.entries(secrets)) {
            assert.ok(!text.includes(secret), `${name}: ${form} shows the ${what}`);
        }
    }
}

test('AAuthClient shows no private key', () => {
    const key = pem('ed25519');
    const client = new AAuthClient({ agentIdentifier: 'https://agent.example', privateKeyPem: key, baseUrl: BASE, orgId: 'acme' });
    assertNoSecret('AAuthClient', client, { 'private key': keyText(key), 'PEM header': 'PRIVATE KEY' });
    assert.deepEqual(JSON.parse(JSON.stringify(client)), { baseUrl: BASE, orgId: 'acme', agentIdentifier: 'https://agent.example', kid: 'key-1' });
    assert.match(inspect(client), /^AAuthClient \{/);
});

test('LumoAgent and each of its parts show no client secret, no key and no token', async () => {
    const secrets = { 'client secret': 'AGENT_CLIENT_SECRET_VALUE', 'access token': 'AGENT_ACCESS_TOKEN_VALUE', 'user token': 'USER_ACCESS_TOKEN_VALUE' };
    const agent = new LumoAgent({
        baseUrl: BASE,
        orgId: 'acme',
        clientId: 'agt_report_bot',
        clientSecret: secrets['client secret'],
        fetch: async () => new Response(JSON.stringify({ access_token: secrets['access token'], token_type: 'Bearer', expires_in: 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    await agent.authenticate();
    for (const [name, value] of Object.entries(agent.delegation)) {
        if (value instanceof Map && /userTokens|delegatedTokens/.test(name)) value.set('session-1', name === 'userTokens' ? { accessToken: secrets['user token'] } : secrets['user token']);
    }
    assertNoSecret('LumoAgent', agent, secrets);
    for (const part of ['agents', 'approvals', 'jit', 'mcp', 'delegation', 'vault', 'grants', 'usage']) {
        assert.ok(agent[part] !== undefined, part);
        assertNoSecret(`LumoAgent.${part}`, agent[part], secrets);
    }
});

test('an agent with a private key shows no key', () => {
    const key = pem('ec', { namedCurve: 'P-256' });
    const agent = new LumoAgent({ baseUrl: BASE, orgId: 'acme', clientId: 'agt_report_bot', privateKey: key, keyId: 'k1' });
    assertNoSecret('LumoAgent(private key)', agent, { 'private key': keyText(key) });
    assertNoSecret('clientAssertionSigner', agent.clientAssertionSigner, { 'private key': keyText(key) });
});
