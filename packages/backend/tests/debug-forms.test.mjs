// What console.log(), util.inspect() and JSON.stringify() show of the backend
// client and of its parts: public values, and never an API key, a client
// secret, a private key or a token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import { LumoAuthBackend } from '../dist/index.mjs';

const SECRETS = {
    'API key': 'lmk_BACKEND_API_KEY_VALUE',
    'client secret': 'BACKEND_CLIENT_SECRET_VALUE',
    'Basic credential': Buffer.from('app_client:BACKEND_CLIENT_SECRET_VALUE').toString('base64'),
    'header value': 'CUSTOM_HEADER_SECRET_VALUE',
};

const forms = (value) => ({
    inspect: inspect(value, { depth: 8 }),
    'inspect with hidden members': inspect(value, { depth: 8, showHidden: true }),
    'JSON.stringify': JSON.stringify(value) ?? '',
    String: String(value),
    'inside another object': inspect({ lumo: value }, { depth: 8 }),
});

function assertNoSecret(name, value) {
    for (const [form, text] of Object.entries(forms(value))) {
        for (const [what, secret] of Object.entries(SECRETS)) {
            assert.ok(!text.includes(secret), `${name}: ${form} shows the ${what}`);
        }
    }
}

function backend(extra = {}) {
    return new LumoAuthBackend({
        baseUrl: 'https://app.lumoauth.dev',
        orgId: 'acme',
        secretKey: SECRETS['API key'],
        clientId: 'app_client',
        clientSecret: SECRETS['client secret'],
        headers: { 'X-Custom-Auth': SECRETS['header value'] },
        fetch: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
        ...extra,
    });
}

test('LumoAuthBackend shows its address and client ID, and no credential', () => {
    const lumo = backend();
    assertNoSecret('LumoAuthBackend', lumo);
    assert.deepEqual(JSON.parse(JSON.stringify(lumo)), { baseUrl: 'https://app.lumoauth.dev', orgId: 'acme', clientId: 'app_client' });
    assert.match(inspect(lumo), /^LumoAuthBackend \{/);
});

test('no part of the backend client shows a credential, before or after a request', async () => {
    const lumo = backend();
    const parts = ['permissions', 'zanzibar', 'abac', 'auth', 'agents', 'approvals', 'delegation', 'jit', 'mcp', 'poppy'];
    for (const part of parts) {
        assert.ok(lumo[part] !== undefined, part);
        assertNoSecret(`lumo.${part}`, lumo[part]);
    }
    await lumo.permissions.check('documents.read').catch(() => undefined);
    await lumo.poppy.introspect?.({ method: 'GET', target: '/x', headers: {} }).catch(() => undefined);
    for (const part of parts) assertNoSecret(`lumo.${part} after a request`, lumo[part]);
    assertNoSecret('LumoAuthBackend after a request', lumo);
});

test('a secret key that is a function, and a key in the place of the client ID, are not shown', () => {
    assertNoSecret('LumoAuthBackend(function)', backend({ secretKey: () => SECRETS['API key'] }));
    const odd = backend({ clientId: SECRETS['API key'] });
    assertNoSecret('LumoAuthBackend(key as client ID)', odd);
    assertNoSecret('auth(key as client ID)', odd.auth);
    assertNoSecret('delegation(key as client ID)', odd.delegation);
});
