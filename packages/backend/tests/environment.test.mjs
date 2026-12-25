// LumoAuthBackend reads LUMOAUTH_CUSTOM_DOMAIN and LUMOAUTH_URL when the
// options are not given (sdk-contract/vectors/custom-domain.json): an explicit
// option wins over the variable of the same setting, and a custom domain from
// either source wins over a base URL from any source.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LumoAuthBackend, LumoAuthConfigError } from '../dist/index.mjs';

const saved = { url: process.env.LUMOAUTH_URL, domain: process.env.LUMOAUTH_CUSTOM_DOMAIN };
afterEach(() => {
    for (const [name, value] of [['LUMOAUTH_URL', saved.url], ['LUMOAUTH_CUSTOM_DOMAIN', saved.domain]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
});

async function firstUrl(config) {
    const calls = [];
    const lumo = new LumoAuthBackend({
        secretKey: 'lmk_test',
        orgId: 'acme',
        cache: false,
        fetch: async (url) => {
            calls.push(String(url));
            return new Response(JSON.stringify({ allowed: true, action: 'x', permission: 'p' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
        ...config,
    });
    await lumo.agents.ask('x');
    return calls[0];
}

test('LUMOAUTH_CUSTOM_DOMAIN is used when no customDomain is passed, and wins over baseUrl', async () => {
    process.env.LUMOAUTH_CUSTOM_DOMAIN = 'auth.acme.com';
    assert.equal(await firstUrl({ baseUrl: 'https://app.lumoauth.dev' }), 'https://auth.acme.com/api/v1/agents/ask');
    assert.equal(await firstUrl({}), 'https://auth.acme.com/api/v1/agents/ask');
});

test('an explicit customDomain wins over LUMOAUTH_CUSTOM_DOMAIN', async () => {
    process.env.LUMOAUTH_CUSTOM_DOMAIN = 'auth.other.com';
    assert.equal(await firstUrl({ customDomain: 'auth.acme.com' }), 'https://auth.acme.com/api/v1/agents/ask');
});

test('LUMOAUTH_URL is the base URL when none is passed; an empty variable counts as unset', async () => {
    process.env.LUMOAUTH_URL = 'https://eu.app.lumoauth.dev';
    process.env.LUMOAUTH_CUSTOM_DOMAIN = '';
    assert.equal(await firstUrl({}), 'https://eu.app.lumoauth.dev/orgs/acme/api/v1/agents/ask');
    assert.equal(await firstUrl({ baseUrl: 'https://app.lumoauth.dev' }), 'https://app.lumoauth.dev/orgs/acme/api/v1/agents/ask');
});

test('a malformed LUMOAUTH_CUSTOM_DOMAIN is a configuration error; nothing set is the old error', () => {
    process.env.LUMOAUTH_CUSTOM_DOMAIN = 'https://auth.acme.com/orgs/acme';
    assert.throws(() => new LumoAuthBackend({ secretKey: 'lmk_test', baseUrl: 'https://app.lumoauth.dev' }), LumoAuthConfigError);
    delete process.env.LUMOAUTH_CUSTOM_DOMAIN;
    delete process.env.LUMOAUTH_URL;
    assert.throws(() => new LumoAuthBackend({ secretKey: 'lmk_test' }), /baseUrl is required/);
});

// ── The other names of sdk-contract/env.json ──────────────────────────

const OTHER = ['LUMOAUTH_API_KEY', 'LUMOAUTH_ORG_ID', 'LUMO_ORG_ID', 'LUMOAUTH_CLIENT_ID', 'LUMO_CLIENT_ID', 'LUMOAUTH_CLIENT_SECRET', 'LUMO_CLIENT_SECRET', 'LUMOAUTH_SECRET_KEY'];
const clearOther = () => { for (const name of OTHER) delete process.env[name]; };
clearOther();
afterEach(clearOther);

/** A backend with no options, and the requests that it sends. */
function fromEnvironment(config = {}) {
    const calls = [];
    const lumo = new LumoAuthBackend({
        cache: false,
        fetch: async (url, init = {}) => {
            calls.push({ url: String(url), headers: init.headers ?? {}, form: Object.fromEntries(new URLSearchParams(String(init.body ?? ''))) });
            return new Response(JSON.stringify({ allowed: true, action: 'x', access_token: 'at', token_type: 'Bearer', expires_in: 60 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
        ...config,
    });
    return { lumo, calls };
}

test('new LumoAuthBackend() reads the standard names', async () => {
    Object.assign(process.env, { LUMOAUTH_URL: 'https://eu.app.lumoauth.dev', LUMOAUTH_ORG_ID: 'acme', LUMOAUTH_API_KEY: 'lmk_env', LUMOAUTH_CLIENT_ID: 'app-env', LUMOAUTH_CLIENT_SECRET: 'secret-env' });
    assert.ok(new LumoAuthBackend());
    const { lumo, calls } = fromEnvironment();
    await lumo.agents.ask('x');
    assert.equal(calls[0].url, 'https://eu.app.lumoauth.dev/orgs/acme/api/v1/agents/ask');
    assert.equal(calls[0].headers['X-API-Key'], 'lmk_env');
    await lumo.auth.clientCredentials();
    assert.equal(calls[1].form.client_id, 'app-env');
    assert.equal(calls[1].form.client_secret, 'secret-env');
});

test('the standard name wins, the earlier name works alone, and an empty standard name falls back', async () => {
    Object.assign(process.env, { LUMOAUTH_URL: 'https://app.lumoauth.dev', LUMOAUTH_API_KEY: 'lmk_env' });
    const orgOf = async () => {
        const { lumo, calls } = fromEnvironment();
        await lumo.agents.ask('x');
        return /\/orgs\/([^/]+)\//.exec(calls[0].url)[1];
    };
    Object.assign(process.env, { LUMOAUTH_ORG_ID: 'standard', LUMO_ORG_ID: 'old' });
    assert.equal(await orgOf(), 'standard');
    process.env.LUMOAUTH_ORG_ID = '';
    assert.equal(await orgOf(), 'old');
    delete process.env.LUMOAUTH_ORG_ID;
    assert.equal(await orgOf(), 'old');

    const client = async () => {
        const { lumo, calls } = fromEnvironment();
        await lumo.auth.clientCredentials();
        return [calls[0].form.client_id, calls[0].form.client_secret];
    };
    Object.assign(process.env, { LUMOAUTH_CLIENT_ID: 'standard', LUMO_CLIENT_ID: 'old', LUMOAUTH_CLIENT_SECRET: 's-standard', LUMO_CLIENT_SECRET: 's-old' });
    assert.deepEqual(await client(), ['standard', 's-standard']);
    Object.assign(process.env, { LUMOAUTH_CLIENT_ID: '', LUMOAUTH_CLIENT_SECRET: '' });
    assert.deepEqual(await client(), ['old', 's-old']);
    delete process.env.LUMOAUTH_CLIENT_ID;
    delete process.env.LUMOAUTH_CLIENT_SECRET;
    assert.deepEqual(await client(), ['old', 's-old']);
});

test('an option wins over the environment, and a client ID of your own never gets the secret of the environment', async () => {
    Object.assign(process.env, { LUMOAUTH_URL: 'https://app.lumoauth.dev', LUMOAUTH_ORG_ID: 'env-org', LUMOAUTH_API_KEY: 'lmk_env', LUMOAUTH_CLIENT_ID: 'app-env', LUMOAUTH_CLIENT_SECRET: 'secret-env' });
    const { lumo, calls } = fromEnvironment({ orgId: 'acme', secretKey: 'lmk_option', clientId: 'other-app' });
    await lumo.agents.ask('x');
    assert.equal(calls[0].url, 'https://app.lumoauth.dev/orgs/acme/api/v1/agents/ask');
    assert.equal(calls[0].headers['X-API-Key'], 'lmk_option');
    // The secret of app-env is not sent for other-app.
    await assert.rejects(lumo.auth.clientCredentials(), /clientSecret/);
    assert.equal(calls.length, 1);
    assert.ok(!JSON.stringify(calls).includes('secret-env'));
});

test('LUMOAUTH_SECRET_KEY is not read: it never was, and in this SDK it named another value', () => {
    Object.assign(process.env, { LUMOAUTH_URL: 'https://app.lumoauth.dev', LUMOAUTH_SECRET_KEY: 'lmk_convention' });
    assert.throws(() => new LumoAuthBackend(), /LUMOAUTH_API_KEY/);
    const { lumo } = fromEnvironment({ secretKey: 'lmk_option', clientId: undefined });
    assert.ok(lumo);
});

test('the configuration errors name the standard names', () => {
    delete process.env.LUMOAUTH_URL;
    delete process.env.LUMOAUTH_CUSTOM_DOMAIN;
    assert.throws(() => new LumoAuthBackend(), /LUMOAUTH_URL/);
    process.env.LUMOAUTH_URL = 'https://app.lumoauth.dev';
    assert.throws(() => new LumoAuthBackend(), /LUMOAUTH_API_KEY/);
});
