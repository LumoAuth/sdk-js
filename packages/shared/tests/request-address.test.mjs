// A credential goes to LumoAuth's own origin and to no other. The address of
// a request is a path that starts with "/": any other text is refused before
// a credential is read, because `@other.example/x` after the base URL names
// another host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { HttpClient, DelegationModule, LumoAuthAddress, LumoAuthValidationError } from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/request-address.json')));
const skip = !CONTRACT && 'sdk-contract not found';
const vector = CONTRACT ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/request-address.json'), 'utf8')) : { cases: [] };

const BASE = 'https://app.lumoauth.dev';
const TOKEN = 'SECRET_ACCESS_TOKEN';

/** Addresses that are neither a path with a leading "/" nor acceptable in another way. */
const REFUSED = [
    '@other.example/x',
    '.other.example/x',
    ':8443/x',
    'other.example/x',
    'api/v1/agents/me',
    '',
    '//other.example/x',
    '/\\other.example/x',
    '\\\\other.example/x',
    '/x\r\nHost: other.example',
    '/x\tx',
    'https://other.example/x',
    'http://app.lumoauth.dev/x',
    'https://app.lumoauth.dev:8443/x',
    'https://app.lumoauth.dev.other.example/x',
    'https://app.lumoauth.dev@other.example/x',
    'https://user:pw@app.lumoauth.dev/x',
    'https://app.lumoauth.dev\\@other.example/x',
    'javascript:alert(1)',
    'file:///etc/passwd',
    undefined,
    null,
    7,
    {},
];

function client(extra = {}) {
    const calls = [];
    let credentialReads = 0;
    const http = new HttpClient({
        baseUrl: BASE,
        orgId: 'acme',
        token: () => {
            credentialReads += 1;
            return TOKEN;
        },
        fetch: async (url, init) => {
            calls.push({ url: String(url), headers: init.headers });
            return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
        ...extra,
    });
    return { http, calls, reads: () => credentialReads };
}

test('HttpClient refuses an address that is not a path with a leading "/", before it reads the credential', async () => {
    for (const address of REFUSED) {
        for (const method of ['get', 'post', 'put', 'delete', 'postWithStatus']) {
            const { http, calls, reads } = client();
            const error = await http[method](address).then(() => null, (e) => e);
            assert.ok(error instanceof LumoAuthValidationError, `${method} ${JSON.stringify(address)}: ${error}`);
            assert.equal(calls.length, 0, `no request for ${JSON.stringify(address)}`);
            assert.equal(reads(), 0, 'the credential is not read');
            // The message holds neither the address nor the token.
            if (typeof address === 'string' && address.length > 3) assert.ok(!error.message.includes(address), address);
            assert.ok(!inspect(error, { depth: 6 }).includes(TOKEN));
        }
    }
});

test('HttpClient sends every accepted request to the origin of the base URL', async () => {
    for (const path of ['/api/v1/oauth/userinfo', '/orgs/acme/api/v1/agents/me', '/x?next=https://other.example/&a=@b', '/x/@other.example', '/a:b/c', '/%2F%2Fother.example']) {
        const { http, calls } = client();
        await http.get(path);
        assert.equal(calls.length, 1);
        assert.equal(new URL(calls[0].url).origin, BASE, path);
        assert.equal(calls[0].url, BASE + path);
        assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    }
    // The same rule on a custom domain, on a base URL with a port, and for Basic credentials.
    for (const extra of [{ customDomain: 'https://auth.acme.com', baseUrl: undefined }, { baseUrl: 'http://localhost:8080' }, { basic: { username: 'cid', password: 'SECRET' }, token: undefined }]) {
        const { http, calls } = client(extra);
        await http.get('/api/v1/x');
        const origin = extra.customDomain ?? extra.baseUrl ?? BASE;
        assert.equal(new URL(calls[0].url).origin, origin);
        await assert.rejects(http.get('@other.example/x'), LumoAuthValidationError);
        await assert.rejects(http.get(':9/x'), LumoAuthValidationError);
        assert.equal(calls.length, 1);
    }
});

test('LumoAuthAddress.requestUrl: the result has the origin of the base URL, or the call throws', () => {
    const address = new LumoAuthAddress({ baseUrl: `${BASE}/`, orgId: 'acme' });
    assert.equal(address.requestUrl('/api/v1/x'), `${BASE}/api/v1/x`);
    for (const bad of REFUSED) assert.throws(() => address.requestUrl(bad), LumoAuthValidationError, JSON.stringify(bad));
    // A base URL that is not an http(s) origin gives no request at all.
    for (const baseUrl of ['app.lumoauth.dev', 'https://user:pw@app.lumoauth.dev']) {
        let made;
        try {
            made = new LumoAuthAddress({ baseUrl, orgId: 'acme' });
        } catch {
            continue; // refused when the address is built: also fine
        }
        assert.throws(() => made.requestUrl('/x'), LumoAuthValidationError, baseUrl);
    }
});

test('delegation.request refuses an address that is neither a full http(s) URL nor a path, before a token is read', async () => {
    for (const address of REFUSED.filter((a) => typeof a !== 'string' || !/^https?:\/\//.test(a)).concat(['httpx://other.example/x', 'http:other.example', 'https://user:pw@other.example/x', 'HTTPS//other.example'])) {
        const calls = [];
        let tokenReads = 0;
        const delegation = new DelegationModule({
            baseUrl: BASE,
            orgId: 'acme',
            clientId: 'cid',
            clientSecret: 'SECRET',
            agentToken: () => {
                tokenReads += 1;
                return TOKEN;
            },
            fetch: async (url) => {
                calls.push(String(url));
                return new Response('{}', { status: 200 });
            },
        });
        const error = await delegation.request('s-1', 'GET', address).then(() => null, (e) => e);
        assert.ok(error instanceof LumoAuthValidationError, `${JSON.stringify(address)}: ${error}`);
        assert.equal(calls.length, 0, `no request for ${JSON.stringify(address)}`);
        assert.equal(tokenReads, 0);
    }
});

// ── The cases of sdk-contract/vectors/request-address.json ───────────
//
// HttpClient takes a path from the root of the host, so the path of a case
// is the organization prefix of the vector and the address of the case.

for (const c of vector.cases) {
    test(`request-address: ${JSON.stringify(c.address)} is ${c.result}`, { skip }, async () => {
        const calls = [];
        let credentialReads = 0;
        const http = new HttpClient({
            baseUrl: vector.base_url,
            orgId: 'acme-corp',
            token: () => {
                credentialReads += 1;
                return TOKEN;
            },
            headers: { 'X-Developer-Header': 'DEVELOPER_HEADER_VALUE' },
            fetch: async (url, init) => {
                calls.push({ url: String(url), headers: init.headers });
                return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
            },
        });
        const isPath = c.address.startsWith('/') && !c.address.startsWith('//');
        const address = isPath ? vector.org_prefix + c.address : c.address;
        const outcome = await http.get(address).then(() => null, (e) => e);
        if (c.result === 'sent with the credential') {
            assert.equal(outcome, null, String(outcome));
            assert.equal(calls.length, 1);
            assert.equal(calls[0].url, c.url ?? c.address);
            assert.equal(new URL(calls[0].url).origin, vector.base_url);
            assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
            return;
        }
        // "LumoAuthValidationError" and "never with the credential": this client
        // has no request without a credential, so both are an error before any request.
        assert.ok(outcome instanceof LumoAuthValidationError, `${c.address}: ${outcome}`);
        assert.equal(calls.length, 0, 'no request');
        assert.equal(credentialReads, 0, 'the credential is not read');
        assert.ok(!inspect(outcome, { depth: 6 }).includes(TOKEN));
    });
}

test('a full URL of the own origin is sent with the credential, and of no other origin', async () => {
    const { http, calls } = client();
    await http.get(`${BASE}/orgs/acme/api/v1/agents/me?x=1`);
    assert.equal(calls[0].url, `${BASE}/orgs/acme/api/v1/agents/me?x=1`);
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    await http.get('HTTPS://APP.LUMOAUTH.DEV/x');
    assert.equal(new URL(calls[1].url).origin, BASE);
    assert.equal(calls.length, 2);
});

// ── token_destination: a token that the SDK holds, sent to an address of the caller ──

test('token_destination: a delegated token goes to LumoAuth and to the listed origins only', { skip }, async () => {
    const { allowed_origins: allowedOrigins, sent, refused, origins_not_valid: notValid } = vector.token_destination;
    const calls = [];
    const delegation = new DelegationModule({
        baseUrl: vector.base_url, orgId: 'acme-corp', clientId: 'cid', agentToken: () => TOKEN,
        fetch: async (url, init) => {
            calls.push({ url: String(url), headers: init.headers });
            return new Response('{"access_token":"DELEGATED","expires_in":3600}', { status: 200 });
        },
    });
    delegation.setUserToken('s-1', 'USER');
    await delegation.exchange('s-1');
    calls.length = 0;
    const refuse = async (address, options) => {
        await assert.rejects(delegation.request('s-1', 'GET', address, options), LumoAuthValidationError, JSON.stringify([address, options]));
        assert.equal(calls.length, 0);
    };
    for (const address of sent) {
        await delegation.request('s-1', 'GET', address, { allowedOrigins });
        assert.equal(calls.length, 1, address);
        assert.equal(calls[0].headers.Authorization, 'Bearer DELEGATED');
        calls.length = 0;
        if (new URL(address).origin !== vector.base_url) {
            await refuse(address);
            await refuse(address, { allowedOrigins: [] });
        }
    }
    await delegation.request('s-1', 'GET', `${vector.base_url}/x`);
    calls.length = 0;
    for (const address of refused) await refuse(address, { allowedOrigins });
    for (const origin of [...notValid, null, 7]) await refuse(`${vector.base_url}/x`, { allowedOrigins: [origin] });
    await refuse(`${vector.base_url}/x`, { allowedOrigins: 'https://api.acme.example' });
    await refuse(`${vector.base_url}/x`, { allowedOrigins: null });
});
