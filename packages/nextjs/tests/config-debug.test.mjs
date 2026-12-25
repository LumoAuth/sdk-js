// What console.log(), util.inspect() and JSON.stringify() show of the
// resolved config: public members, and never the session secret, the client
// secret or a private key.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { generateKeyPairSync } from 'node:crypto';

import { resolveConfig } from './.build/config.mjs';

const KEYS = ['NEXT_PUBLIC_LUMOAUTH_URL', 'NEXT_PUBLIC_LUMOAUTH_DOMAIN', 'NEXT_PUBLIC_LUMOAUTH_ORG_ID', 'NEXT_PUBLIC_LUMOAUTH_CLIENT_ID', 'NEXT_PUBLIC_LUMOAUTH_REDIRECT_URI', 'NEXT_PUBLIC_REDIRECT_URI', 'NEXT_PUBLIC_LUMOAUTH_CUSTOM_DOMAIN', 'LUMOAUTH_SECRET', 'LUMOAUTH_CLIENT_SECRET', 'LUMO_CLIENT_SECRET', 'LUMOAUTH_CLIENT_PRIVATE_KEY', 'LUMOAUTH_CLIENT_KEY_ID', 'LUMOAUTH_DPOP_PRIVATE_KEY'];
let saved;
beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, { NEXT_PUBLIC_LUMOAUTH_ORG_ID: 'acme', NEXT_PUBLIC_LUMOAUTH_CLIENT_ID: 'app_client' });
});
afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

const SESSION = 'SESSION_SECRET_VALUE_'.repeat(4);
const CLIENT = 'NEXT_CLIENT_SECRET_VALUE';
const pem = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });

function assertNoSecret(name, value, secrets) {
    const forms = {
        inspect: inspect(value, { depth: 8 }),
        'inspect with hidden members': inspect(value, { depth: 8, showHidden: true }),
        'JSON.stringify': JSON.stringify(value),
        'inside another object': JSON.stringify({ config: value }) + inspect({ config: value }, { depth: 8 }),
    };
    for (const [form, text] of Object.entries(forms)) {
        for (const [what, secret] of Object.entries(secrets)) assert.ok(!text.includes(secret), `${name}: ${form} shows the ${what}`);
    }
}

test('the resolved config shows no session secret and no client secret', () => {
    Object.assign(process.env, { LUMOAUTH_SECRET: SESSION, LUMOAUTH_CLIENT_SECRET: CLIENT });
    const cfg = resolveConfig();
    assertNoSecret('resolveConfig()', cfg, { 'session secret': SESSION, 'client secret': CLIENT });
    // The public members stay readable in a log.
    const shown = JSON.parse(JSON.stringify(cfg));
    assert.equal(shown.orgId, 'acme');
    assert.equal(shown.clientId, 'app_client');
    assert.equal(shown.secret, '[redacted]');
    assert.equal(shown.clientSecret, '[redacted]');
    // The members themselves are unchanged: the SDK and a spread copy read them.
    assert.equal(cfg.secret, SESSION);
    assert.equal(cfg.clientSecret, CLIENT);
    assert.equal({ ...cfg }.secret, SESSION);
    assert.ok(!Object.keys(cfg).includes('toJSON'));
});

test('the resolved config shows no private key, from an option or from the environment', () => {
    const key = pem();
    const body = key.split('\n')[1];
    process.env.LUMOAUTH_SECRET = SESSION;
    assertNoSecret('clientAuth option', resolveConfig({ clientAuth: { method: 'private_key_jwt', privateKey: key } }), { 'private key': body, 'session secret': SESSION });
    assertNoSecret('clientSecret option', resolveConfig({ clientSecret: CLIENT, secret: SESSION }), { 'client secret': CLIENT, 'session secret': SESSION });
    process.env.LUMOAUTH_CLIENT_PRIVATE_KEY = key;
    assertNoSecret('LUMOAUTH_CLIENT_PRIVATE_KEY', resolveConfig(), { 'private key': body });
    process.env.LUMOAUTH_DPOP_PRIVATE_KEY = key;
    assertNoSecret('LUMOAUTH_DPOP_PRIVATE_KEY', resolveConfig(), { 'private key': body });
});

test('a member that this SDK version does not list as public is not shown', () => {
    process.env.LUMOAUTH_SECRET = SESSION;
    const cfg = resolveConfig({ authorizationParams: { login_hint: 'ada@acme.com' } });
    const shown = JSON.parse(JSON.stringify(cfg));
    assert.equal(shown.authorizationParams, '[redacted]');
    assert.ok(!inspect(cfg).includes('ada@acme.com'));
});
