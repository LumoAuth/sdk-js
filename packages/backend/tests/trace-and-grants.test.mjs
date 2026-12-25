// LumoAuthBackend: every request to LumoAuth carries a W3C `traceparent`
// (sdk-contract/vectors/trace-context.json), and the token calls that the
// contract added authenticate with the configured client secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { LumoAuthBackend, LumoAuthConfigError, TRANSACTION_TOKEN, IDENTITY_ASSERTION, isValidTraceparent, newTraceparent, traceIdOf } from '../dist/index.mjs';

const BASE = 'https://app.lumoauth.dev';

function backend(config = {}, answer) {
    const calls = [];
    const lumo = new LumoAuthBackend({
        baseUrl: BASE,
        orgId: 'acme',
        secretKey: 'lmk_test',
        clientId: 'gateway-client',
        clientSecret: 'APP_SECRET',
        cache: false,
        fetch: async (url, init = {}) => {
            const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers) : { ...(init.headers ?? {}) };
            const call = { url: String(url), headers, form: Object.fromEntries(new URLSearchParams(typeof init.body === 'string' || init.body instanceof URLSearchParams ? String(init.body) : '')) };
            calls.push(call);
            const body = answer?.(call) ?? { allowed: true, action: 'x', permission: 'p', object: 'document:1', relation: 'viewer', access_token: 'at', token_type: 'Bearer', expires_in: 60, ended: true, status: 'pending' };
            return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
        ...config,
    });
    return { lumo, calls };
}
const traceparentOf = (call) => Object.entries(call.headers).find(([name]) => name.toLowerCase() === 'traceparent')?.[1];

test('every namespace of LumoAuthBackend sends traceparent', async () => {
    const { lumo, calls } = backend();
    await lumo.permissions.check('documents.edit');
    await lumo.zanzibar.check({ object: 'document:1', relation: 'viewer', subject: 'user:u-1' });
    await lumo.abac.check({ resourceType: 'document', action: 'read' });
    await lumo.agents.ask('documents:read');
    await lumo.approvals.getStatus('apt_1');
    await lumo.auth.clientCredentials();
    await lumo.auth.getUserInfo('user-at');
    await lumo.poppy.endSession('ses_1').catch(() => undefined);
    assert.ok(calls.length >= 7);
    for (const call of calls) assert.equal(isValidTraceparent(traceparentOf(call)), true, call.url);
});

test('traceparentProvider names the trace of every request, and a per-call value wins over it', async () => {
    const mine = newTraceparent();
    const { lumo, calls } = backend({ traceparentProvider: () => mine });
    await lumo.agents.ask('documents:read');
    await lumo.auth.clientCredentials();
    for (const call of calls) assert.equal(traceIdOf(traceparentOf(call)), traceIdOf(mine));
    const other = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    await lumo.agents.ask('documents:read', undefined, { traceparent: other });
    assert.equal(traceparentOf(calls[2]), other);
});

test('auth.requestTransactionToken authenticates with the configured client', async () => {
    const { lumo, calls } = backend({}, () => ({ access_token: 'TXN.TOKEN.VALUE', issued_token_type: TRANSACTION_TOKEN.TOKEN_TYPE, token_type: 'N_A', expires_in: 300 }));
    const result = await lumo.auth.requestTransactionToken('USER_ACCESS_TOKEN', { purpose: 'schedule-meeting' });
    assert.equal(result.token, 'TXN.TOKEN.VALUE');
    assert.equal(calls[0].form.client_id, 'gateway-client');
    assert.equal(calls[0].form.client_secret, 'APP_SECRET');
    assert.equal(calls[0].form.requested_token_type, TRANSACTION_TOKEN.TOKEN_TYPE);
    assert.ok(!inspect(result).includes('TXN.TOKEN.VALUE'));
    // The organization API key is never the credential of a token request.
    assert.ok(!JSON.stringify(calls).includes('lmk_test'));
});

test('the ID-JAG calls authenticate with the configured client, and need a client secret', async () => {
    const { lumo, calls } = backend({}, (call) =>
        call.form.grant_type === IDENTITY_ASSERTION.GRANT_TYPE
            ? { access_token: 'ACCESS.TOKEN.VALUE', token_type: 'Bearer', expires_in: 3600 }
            : { access_token: 'ID.JAG.VALUE', issued_token_type: IDENTITY_ASSERTION.TOKEN_TYPE, token_type: 'N_A', expires_in: 300 },
    );
    const { assertion, audience } = await lumo.auth.requestIdentityAssertion('USER.ID.TOKEN', 'https://auth.wiki-app.example.com');
    assert.equal(assertion, 'ID.JAG.VALUE');
    assert.equal(audience, 'https://auth.wiki-app.example.com');
    const tokens = await lumo.auth.redeemIdentityAssertion(assertion);
    assert.equal(tokens.access_token, 'ACCESS.TOKEN.VALUE');
    for (const call of calls) assert.equal(call.form.client_secret, 'APP_SECRET');

    const publicClient = backend({ clientSecret: undefined });
    await assert.rejects(publicClient.lumo.auth.requestIdentityAssertion('USER.ID.TOKEN', 'https://auth.wiki-app.example.com'), LumoAuthConfigError);
    await assert.rejects(publicClient.lumo.auth.redeemIdentityAssertion('ID.JAG.VALUE'), LumoAuthConfigError);
    assert.equal(publicClient.calls.length, 0);
});
