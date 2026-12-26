// lumo.api: the generated classes get an axios instance of the backend's own,
// on the platform host too. It follows no redirect, so the credential in
// `X-API-Key` never goes to another origin. The generated client and axios
// are optional and not installed here: two small packages stand in for them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

let root;
let LumoAuthBackend;

before(async () => {
    const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
    const packageDir = (name) => dirname(dirname(fileURLToPath(import.meta.resolve(name))));
    root = mkdtempSync(join(tmpdir(), 'lumoauth-backend-'));
    const modules = join(root, 'node_modules');
    const write = (name, source) => {
        mkdirSync(join(modules, name), { recursive: true });
        writeFileSync(join(modules, name, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js' }));
        writeFileSync(join(modules, name, 'index.js'), source);
    };
    write('@lumoauth/api-client', 'exports.Configuration = class { constructor(p) { Object.assign(this, p); } }; exports.Api = class { constructor(configuration, basePath, axios) { Object.assign(this, { configuration, axios }); } };');
    write('axios', 'exports.create = (defaults) => ({ defaults, interceptors: { request: { use() {} } } });');
    for (const name of ['@lumoauth/shared', '@lumoauth/agent']) symlinkSync(packageDir(name), join(modules, name), 'dir');
    cpSync(dist, join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
    ({ LumoAuthBackend } = await import(pathToFileURL(join(root, 'dist', 'index.mjs')).href));
});
after(() => rmSync(root, { recursive: true, force: true }));

const create = (options = {}) => {
    const lumo = new LumoAuthBackend({ baseUrl: 'https://app.lumoauth.dev', orgId: 'acme', secretKey: 'lmk_test', ...options });
    return lumo.api.create(lumo.api.module.Api);
};

test('the generated classes get an axios instance that follows no redirect and has limits', () => {
    for (const options of [{}, { baseUrl: undefined, customDomain: 'auth.acme.com' }]) {
        const { axios } = create(options);
        assert.ok(axios, 'an instance of the backend, not the global one');
        assert.equal(axios.defaults.maxRedirects, 0);
        assert.equal(axios.defaults.adapter, 'http', 'the only adapter with maxRedirects');
        assert.equal(axios.defaults.maxContentLength, 32 * 1024 * 1024);
        assert.equal(axios.defaults.timeout, 30_000);
    }
    assert.equal(create({ timeout: 5000 }).axios.defaults.timeout, 5000);
});

test('a credential function that returns an unusable value is refused without the value', async () => {
    for (const value of ['', 'lmk_SECRET\n']) {
        const { configuration } = create({ secretKey: () => value || undefined });
        await assert.rejects(async () => (configuration.apiKey ?? configuration.accessToken)(), (error) => !/SECRET/.test(inspect(error, { depth: 9 })));
    }
});

test('an empty secretKey is refused although the environment has one', () => {
    const saved = process.env.LUMOAUTH_API_KEY;
    process.env.LUMOAUTH_API_KEY = 'lmk_environment';
    try {
        for (const secretKey of ['', null]) assert.throws(() => create({ secretKey }), /secretKey is required/);
    } finally {
        if (saved === undefined) delete process.env.LUMOAUTH_API_KEY;
        else process.env.LUMOAUTH_API_KEY = saved;
    }
});

test('a malformed CIBA answer is not in the error', async () => {
    const lumo = new LumoAuthBackend({
        baseUrl: 'https://app.lumoauth.dev', orgId: 'acme', secretKey: 'lmk_test', clientId: 'c', clientSecret: 's',
        fetch: async () => Response.json({ auth_req_id: 'ar-SECRET', expires_in: 'soon' }),
    });
    await assert.rejects(lumo.auth.backchannelAuthorize({ loginHint: 'a@example.com', scope: 'openid' }), (error) => {
        assert.doesNotMatch(inspect(error, { depth: 9 }), /ar-SECRET/);
        assert.deepEqual(error.issues, [{ members: ['auth_req_id', 'expires_in'] }]);
        return true;
    });
});
