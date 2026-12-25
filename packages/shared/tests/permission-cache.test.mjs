// Whether the SDK keeps the answer of a permission check
// (sdk-contract/vectors/permission-cache.json). By default it keeps nothing.
// A cache is an option with a stated lifetime of at most 60 seconds, and an
// entry is used only for a question that is equal in every input, with the
// credential that the request carries.
//
// Skips the vector cases when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { inspect } from 'node:util';
import {
    AbacModule,
    AgentsModule,
    HttpClient,
    LumoAuthConfigError,
    PERMISSION_CACHE_MAX_ENTRIES,
    PERMISSION_CACHE_MAX_TTL_MS,
    PermissionCache,
    PermissionsModule,
    ZanzibarModule,
    permissionCacheOptions,
} from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/permission-cache.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT
    ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/permission-cache.json'), 'utf8'))
    : { option_cases: [], key_cases: [] };

const BASE = 'https://app.lumoauth.dev';

/**
 * A LumoAuth that answers every check and keeps every request. `answer`
 * gets the parsed body and the number of the request, and returns
 * `{ status, body }` or throws.
 */
function recording(config = {}, answer = () => ({ status: 200, body: { allowed: true, permission: 'p', results: { 'document.edit': true } } })) {
    const calls = [];
    const http = new HttpClient({
        baseUrl: BASE,
        token: 'tok_A',
        ...config,
        fetch: async (url, init) => {
            const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
            const call = { url: String(url), headers, body: init.body ? JSON.parse(init.body) : undefined };
            calls.push(call);
            const made = await answer(call, calls.length);
            return new Response(typeof made.body === 'string' ? made.body : JSON.stringify(made.body), {
                status: made.status,
                headers: { 'Content-Type': 'application/json' },
            });
        },
    });
    return { http, calls };
}

/** The option of the vector (`lifetime_seconds`) in the spelling of this SDK (`ttl`, milliseconds). */
function optionOf(c) {
    if (c.option === null || typeof c.option !== 'object') return c.option === null ? undefined : c.option;
    if (!('lifetime_seconds' in c.option)) return {};
    const seconds = c.option.lifetime_seconds === 'NaN' ? NaN : c.option.lifetime_seconds;
    return { ttl: seconds * 1000 };
}

/** The subject of the vector as the third argument of `check()`. */
const subjectOf = (subject) => (subject === null ? undefined : subject.type === 'user' ? { userId: subject.id } : { agentId: subject.id });

// ── The default, and the option ───────────────────────────────────────

test('by default nothing is kept: two equal checks are two requests', async () => {
    for (const options of [undefined, {}, { cache: false }, { cache: undefined }, { cache: null }]) {
        const { http, calls } = recording();
        const permissions = options === undefined ? new PermissionsModule(http) : new PermissionsModule(http, options);
        assert.equal(await permissions.check('document.edit'), true);
        assert.equal(await permissions.check('document.edit'), true);
        await permissions.checkBulk(['document.edit']);
        assert.equal(await permissions.check('document.edit'), true);
        assert.equal(calls.length, 4, JSON.stringify(options));
        // clearCache() is harmless without a cache.
        permissions.clearCache();
    }
});

for (const c of vector.option_cases) {
    test(`option ${JSON.stringify(c.option)}: ${c.error ? 'a configuration error' : c.caches ? 'a cache' : 'no cache'}`, { skip }, async () => {
        const { http, calls } = recording();
        const create = () => new PermissionsModule(http, { cache: optionOf(c) });
        if (c.error) {
            assert.throws(create, (error) => {
                assert.ok(error instanceof LumoAuthConfigError, String(error));
                // The message says what to write.
                assert.match(error.message, /cache: \{ ttl: 30_000 \}/);
                assert.match(error.message, /60000/);
                return true;
            });
            assert.equal(calls.length, 0);
            return;
        }
        const permissions = create();
        await permissions.check('document.edit');
        await permissions.check('document.edit');
        assert.equal(calls.length, c.caches ? 1 : 2);
    });
}

test('the option: a lifetime is never cut to the maximum, and other values are refused', { skip }, () => {
    assert.equal(PERMISSION_CACHE_MAX_TTL_MS, vector.max_lifetime_seconds * 1000);
    assert.equal(PERMISSION_CACHE_MAX_ENTRIES, vector.default_max_entries);
    assert.deepEqual(permissionCacheOptions({ ttl: 60_000 }), { ttl: 60_000, maxSize: 1000 });
    assert.deepEqual(permissionCacheOptions({ ttl: 1, maxSize: 10 }), { ttl: 1, maxSize: 10 });
    assert.equal(permissionCacheOptions(false), null);
    assert.equal(permissionCacheOptions(undefined), null);
    const bad = [
        true, {}, { ttl: 60_001 }, { ttl: 300_000 }, { ttl: 0 }, { ttl: -1 }, { ttl: NaN }, { ttl: Infinity }, { ttl: '30000' }, { ttl: null },
        { maxSize: 10 }, { ttl: 1000, maxSize: 0 }, { ttl: 1000, maxSize: 1001 }, { ttl: 1000, maxSize: 1.5 }, { ttl: 1000, maxSize: '10' },
        'on', 30_000, [30_000],
    ];
    for (const option of bad) {
        assert.throws(() => permissionCacheOptions(option), LumoAuthConfigError, inspect(option));
        if (typeof option === 'object') assert.throws(() => new PermissionCache(option), LumoAuthConfigError, inspect(option));
    }
    // The class itself has no default lifetime either.
    assert.throws(() => new PermissionCache(), LumoAuthConfigError);
    assert.throws(() => new PermissionCache(false), LumoAuthConfigError);
});

// ── The key ───────────────────────────────────────────────────────────

for (const c of vector.key_cases) {
    test(`key: ${c.name} is ${c.same_entry ? 'one entry' : 'two entries'}`, { skip }, async () => {
        // One client whose credential is a function: question a, then question b.
        let current = c.a.credential;
        const { http, calls } = recording({ token: () => current });
        const permissions = new PermissionsModule(http, { cache: { ttl: 30_000 } });
        const ask = (q) => {
            current = q.credential;
            return permissions.check(q.permission, q.context ?? undefined, subjectOf(q.subject));
        };
        await ask(c.a);
        assert.equal(calls.length, 1);
        await ask(c.b);
        assert.equal(calls.length, c.same_entry ? 1 : 2);
        // Each question is kept for itself: asking both again makes no request.
        await ask(c.a);
        await ask(c.b);
        assert.equal(calls.length, c.same_entry ? 1 : 2);
    });
}

test('one client, a credential function with the token of user A and then of user B: B gets a request of its own', async () => {
    const tokens = ['tok_user_A', 'tok_user_B', 'tok_user_A', 'tok_user_B'];
    let reads = 0;
    const { http, calls } = recording({ token: () => tokens[reads++] }, (call) => ({
        status: 200,
        // A may edit, B may not.
        body: { allowed: call.headers.authorization === 'Bearer tok_user_A', permission: 'document.edit' },
    }));
    const permissions = new PermissionsModule(http, { cache: { ttl: 60_000 } });

    assert.equal(await permissions.check('document.edit'), true, 'user A');
    assert.equal(await permissions.check('document.edit'), false, 'user B is asked for, and is not given the answer of A');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((call) => call.headers.authorization), ['Bearer tok_user_A', 'Bearer tok_user_B']);
    // The credential function is read once per check, and the request carries that very value.
    assert.equal(reads, 2);

    // Each user now has an entry of its own.
    assert.equal(await permissions.check('document.edit'), true, 'user A again');
    assert.equal(await permissions.check('document.edit'), false, 'user B again');
    assert.equal(calls.length, 2);
    assert.equal(reads, 4);
});

test('the credential is in the key as a digest: every kind of credential, and the default headers', async () => {
    const kinds = [
        [{ token: 'tok_A' }, { token: 'tok_B' }],
        [{ token: 'lmk_key_1' }, { token: 'lmk_key_2' }],
        [{ token: undefined, apiKey: 'lmk_key_1' }, { token: undefined, apiKey: 'lmk_key_2' }],
        [{ token: undefined, basic: { username: 'app', password: 'one' } }, { token: undefined, basic: { username: 'app', password: 'two' } }],
        [{ token: 'tok_A', headers: { Cookie: 'session=1' } }, { token: 'tok_A', headers: { Cookie: 'session=2' } }],
        [{ token: 'tok_A' }, { token: 'tok_A', headers: { authorization: 'Bearer other' } }],
        // A bearer token and an API key with the same text are two credentials.
        [{ token: 'same_value' }, { token: undefined, apiKey: 'same_value' }],
    ];
    for (const [first, second] of kinds) {
        // Two transports that share one cache: only the credential differs.
        const a = recording(first);
        const permissions = new PermissionsModule(a.http, { cache: { ttl: 30_000 } });
        await permissions.check('document.edit');
        await permissions.check('document.edit');
        assert.equal(a.calls.length, 1, JSON.stringify(first));
        const digestOfFirst = (await a.http.resolveCredential()).digest;
        const b = recording(second);
        const digestOfSecond = (await b.http.resolveCredential()).digest;
        assert.match(digestOfFirst, /^[0-9a-f]{64}$/);
        assert.notEqual(digestOfFirst, digestOfSecond, `${JSON.stringify(first)} and ${JSON.stringify(second)}`);
        // The same credential gives the same digest.
        assert.equal((await recording(first).http.resolveCredential()).digest, digestOfFirst);
    }
});

test('no text form of the cache, of the module or of a resolved credential shows the credential', async () => {
    const secret = 'tok_SECRET_0123456789';
    const { http } = recording({ token: secret });
    const permissions = new PermissionsModule(http, { cache: { ttl: 30_000 } });
    await permissions.check('document.edit', { resource_id: 'doc-1' });
    const resolved = await http.resolveCredential();
    for (const value of [permissions, resolved, permissions.cache]) {
        const shown = `${inspect(value, { depth: 6, showHidden: true })} ${JSON.stringify(value)}`;
        assert.ok(!shown.includes(secret), shown.slice(0, 200));
    }
    // The key of an entry is a digest: it holds neither the permission nor the context.
    const keys = [...permissions.cache.store.keys()];
    assert.equal(keys.length, 1);
    assert.match(keys[0], /^[0-9a-f]{64}$/);
});

test('a resolved credential of another client is refused', async () => {
    const one = recording({ token: 'tok_A' });
    const two = recording({ token: 'tok_B' });
    const credential = await one.http.resolveCredential();
    await assert.rejects(two.http.post('/api/v1/authz/check', {}, undefined, undefined, { credential }), LumoAuthConfigError);
    await assert.rejects(two.http.post('/api/v1/authz/check', {}, undefined, undefined, { credential: { digest: 'x', scope: 'y' } }), LumoAuthConfigError);
    assert.equal(two.calls.length, 0);
});

// ── What is kept, and for how long ────────────────────────────────────

test('allowed and denied answers are both kept, and an entry ends after its lifetime, counted from the answer', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { http, calls } = recording({}, (call) => ({ status: 200, body: { allowed: call.body.permission === 'document.read', permission: call.body.permission } }));
    const permissions = new PermissionsModule(http, { cache: { ttl: 5_000 } });
    assert.equal(await permissions.check('document.read'), true);
    assert.equal(await permissions.check('document.delete'), false);
    assert.equal(calls.length, 2);

    // A read does not extend an entry.
    t.mock.timers.tick(4_000);
    assert.equal(await permissions.check('document.read'), true);
    assert.equal(await permissions.check('document.delete'), false);
    assert.equal(calls.length, 2);
    t.mock.timers.tick(999);
    assert.equal(await permissions.check('document.read'), true);
    assert.equal(calls.length, 2);
    t.mock.timers.tick(1);
    assert.equal(await permissions.check('document.read'), true);
    assert.equal(await permissions.check('document.delete'), false);
    assert.equal(calls.length, 4, 'after 5 seconds both are asked again');
});

test('an error, an answer that cannot be read and a timeout are never kept, and they never extend an entry', async (t) => {
    const failures = [
        () => ({ status: 500, body: { error: 'server_error' } }),
        () => ({ status: 429, body: { error: 'rate_limited' } }),
        () => ({ status: 403, body: { error: 'forbidden' } }),
        () => ({ status: 401, body: { error: 'invalid_token' } }),
        () => ({ status: 200, body: '<html>' }),
        () => ({ status: 200, body: {} }),
        () => ({ status: 200, body: { allowed: 'yes', permission: 'p' } }),
        () => {
            throw new TypeError('fetch failed');
        },
    ];
    for (const failure of failures) {
        const { http, calls } = recording({}, (call, number) => (number === 1 ? failure() : { status: 200, body: { allowed: true, permission: 'p' } }));
        const permissions = new PermissionsModule(http, { cache: { ttl: 30_000 } });
        await assert.rejects(permissions.check('document.edit'));
        assert.equal(permissions.cache.size, 0, 'nothing is kept after a failure');
        assert.equal(await permissions.check('document.edit'), true);
        assert.equal(calls.length, 2, 'the next check asks again');
    }

    // A failure does not extend an entry, and does not remove one.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    let down = false;
    const { http, calls } = recording({}, () => (down ? { status: 503, body: {} } : { status: 200, body: { allowed: true, permission: 'p' } }));
    const permissions = new PermissionsModule(http, { cache: { ttl: 5_000 } });
    assert.equal(await permissions.check('document.edit'), true);
    down = true;
    await assert.rejects(permissions.checkBulk(['document.edit']));
    t.mock.timers.tick(5_000);
    await assert.rejects(permissions.check('document.edit'), 'after the lifetime the outage is an error, not a kept yes');
    assert.equal(calls.length, 3);
});

test('checkBulk always asks, and keeps each asked permission for check(); nothing else is kept', async () => {
    const { http, calls } = recording({}, (call) =>
        call.url.endsWith('/check-bulk') || Array.isArray(call.body.permissions)
            ? { status: 200, body: { results: { 'document.read': true, 'document.delete': false, 'not.asked': true } } }
            : { status: 200, body: { allowed: true, permission: call.body.permission } },
    );
    const permissions = new PermissionsModule(http, { cache: { ttl: 30_000 } });
    await permissions.checkBulk(['document.read', 'document.delete']);
    await permissions.checkBulk(['document.read', 'document.delete']);
    assert.equal(calls.length, 2, 'a bulk check is never answered from the cache');
    assert.equal(await permissions.check('document.read'), true);
    assert.equal(await permissions.check('document.delete'), false);
    assert.equal(calls.length, 2);
    // A member of the answer that was not asked is not kept.
    await permissions.check('not.asked');
    assert.equal(calls.length, 3);
    // Another context is another question.
    await permissions.check('document.read', { resource_id: 'doc-2' });
    assert.equal(calls.length, 4);

    // Detailed checks, any/all and the list are never kept.
    const other = recording({}, (call) => {
        if (call.url.endsWith('/permissions')) return { status: 200, body: { permissions: [] } };
        return { status: 200, body: { allowed: true, permission: 'p', permissions: ['p'], results: {} } };
    });
    const module = new PermissionsModule(other.http, { cache: { ttl: 30_000 } });
    for (const call of [
        () => module.checkDetailed('p'),
        () => module.checkAny(['p']),
        () => module.checkAll(['p']),
        () => module.checkAnyDetailed(['p']),
        () => module.checkAllDetailed(['p']),
    ]) {
        const before = other.calls.length;
        await call().catch(() => undefined);
        await call().catch(() => undefined);
        assert.equal(other.calls.length, before + 2);
    }
    assert.equal(module.cache.size, 0);
});

test('clearCache removes every entry at once, and an answer to a request from before the call is not kept', async () => {
    let release;
    const gate = new Promise((resolveGate) => (release = resolveGate));
    let slow = false;
    const { http, calls } = recording({}, async () => {
        if (slow) await gate;
        return { status: 200, body: { allowed: true, permission: 'p' } };
    });
    const permissions = new PermissionsModule(http, { cache: { ttl: 30_000 } });
    await permissions.check('a');
    await permissions.check('b');
    assert.equal(permissions.cache.size, 2);
    permissions.clearCache();
    assert.equal(permissions.cache.size, 0);
    await permissions.check('a');
    assert.equal(calls.length, 3);

    // A check is under way while the roles change.
    slow = true;
    const underWay = permissions.check('c');
    await new Promise((r) => setImmediate(r));
    permissions.clearCache();
    release();
    assert.equal(await underWay, true);
    slow = false;
    assert.equal(permissions.cache.size, 0, 'the late answer is returned and not kept');
});

test('the cache holds a bounded number of entries and drops the oldest first', async () => {
    const { http, calls } = recording({}, (call) => ({ status: 200, body: { allowed: true, permission: call.body.permission } }));
    const permissions = new PermissionsModule(http, { cache: { ttl: 30_000, maxSize: 3 } });
    for (const name of ['p1', 'p2', 'p3', 'p4']) await permissions.check(name);
    assert.equal(permissions.cache.size, 3);
    assert.equal(calls.length, 4);
    await permissions.check('p4');
    await permissions.check('p2');
    assert.equal(calls.length, 4, 'the newer three are kept');
    await permissions.check('p1');
    assert.equal(calls.length, 5, 'the oldest was dropped');

    const cache = new PermissionCache({ ttl: 1_000, maxSize: 2 });
    cache.set('a', true);
    cache.set('b', false);
    cache.set('a', false); // written again: now the newest
    cache.set('c', true);
    assert.equal(cache.get('b'), undefined);
    assert.equal(cache.get('a'), false);
    assert.equal(cache.get('c'), true);
});

// ── What is never kept ────────────────────────────────────────────────

test('Ask, isAllowed, Zanzibar and ABAC answers are never kept, with or without the option', async () => {
    const { http, calls } = recording({}, () => ({ status: 200, body: { allowed: true, action: 'reports:send', decision: 'allow' } }));
    const agents = new AgentsModule(http, 'acme');
    const zanzibar = new ZanzibarModule(http);
    const abac = new AbacModule(http, 'acme');
    const questions = [
        () => agents.ask('reports:send'),
        () => agents.isAllowed('reports:send'),
        () => zanzibar.check({ object: 'document:1', relation: 'viewer', subject: 'user:1' }),
        () => abac.check({ resourceType: 'document', action: 'read' }),
    ];
    for (const question of questions) {
        const before = calls.length;
        await question().catch(() => undefined);
        await question().catch(() => undefined);
        assert.equal(calls.length, before + 2);
    }
});
