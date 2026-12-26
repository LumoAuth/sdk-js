// requireAccessToken(): bearer authentication for an API. Real signed
// tokens and DPoP proofs; the organization's key set comes from a fake fetch.
// The cases come from sdk-contract/vectors/resource-server-bearer.json.
//
// Skips the vector cases when the contract is not checked out next to sdk-js
// (LUMO_SDK_CONTRACT overrides the location).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { inspect } from 'node:util';
import { DpopProofSigner, JwksCache } from '@lumoauth/agent';
import { LumoAuthConfigError, requireAccessToken } from '../dist/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = [process.env.LUMO_SDK_CONTRACT, resolve(HERE, '../../../../sdk-contract')]
    .filter(Boolean)
    .find((d) => existsSync(resolve(d, 'vectors/resource-server-bearer.json')));
const skip = !CONTRACT && 'sdk-contract not found';
// The token that the tests below change. Without the contract (the release workflow has none) they
// still need a valid one; with it, a test checks that this copy is the same as the contract's.
const TEMPLATE = {
    audience: 'https://api.acme.com',
    issuer: 'https://app.lumoauth.dev/orgs/acme/api/v1',
    good_header: { alg: 'ES256', typ: 'at+jwt', kid: 'key-1' },
    good_claims: {
        iss: 'https://app.lumoauth.dev/orgs/acme/api/v1',
        aud: 'https://api.acme.com',
        sub: '0195f3c2-0000-7000-8000-000000000001',
        client_id: 'client_abc',
        scope: 'orders:read',
        iat: '<now>',
        exp: '<now + 600>',
    },
};
const vector = CONTRACT
    ? JSON.parse(readFileSync(resolve(CONTRACT, 'vectors/resource-server-bearer.json'), 'utf8'))
    : { startup_cases: [], request_cases: { ...TEMPLATE, accepted: [], refused: [] } };

const CASES = vector.request_cases;
const AUDIENCE = CASES.audience;
const ISSUER = CASES.issuer;
const API = 'https://api.acme.com';
const PATH = '/api/orders';

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const JWKS = { keys: [{ ...ec.publicKey.export({ format: 'jwk' }), kid: 'key-1', use: 'sig', alg: 'ES256' }] };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

/** `<now>`, `<now + 600>` and `<now - 120>` of the vector. */
function value(v) {
    if (typeof v !== 'string') return v;
    const m = /^<now(?: ([+-]) (\d+))?>$/.exec(v);
    if (!m) return v;
    return now() + (m[1] ? (m[1] === '+' ? 1 : -1) * Number(m[2]) : 0);
}

function mint({ header = {}, claims = {}, key = ec.privateKey } = {}) {
    const h = { ...CASES.good_header, ...header };
    const c = { jti: `jti-${Math.random()}`, ...Object.fromEntries(Object.entries(CASES.good_claims).map(([k, v]) => [k, value(v)])), ...claims };
    for (const k of Object.keys(c)) if (c[k] === null || c[k] === undefined) delete c[k];
    const input = `${b64(h)}.${b64(c)}`;
    let sig;
    if (h.alg === 'none') sig = Buffer.alloc(0);
    else if (h.alg === 'HS256') sig = createHmac('sha256', 'shared-secret').update(input).digest();
    else sig = cryptoSign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
    return `${input}.${sig.toString('base64url')}`;
}

function keyFetch({ reachable = true } = {}) {
    const calls = [];
    const fetch = async (url) => {
        calls.push(String(url));
        if (!reachable) throw new TypeError('fetch failed');
        if (String(url).endsWith('/openid-configuration')) return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
        return Response.json(JWKS);
    };
    return { fetch, calls };
}

function middleware(extra = {}, fetchOptions) {
    const keys = keyFetch(fetchOptions);
    return {
        keys,
        mw: requireAccessToken({
            audience: AUDIENCE,
            baseUrl: 'https://app.lumoauth.dev',
            orgId: 'acme',
            fetch: keys.fetch,
            jwksCache: new JwksCache(),
            ...extra,
        }),
    };
}

async function run(mw, { authorization, dpop, method = 'GET', path = PATH, host = 'api.acme.com' } = {}) {
    const headers = { host, ...(authorization ? { authorization } : {}), ...(dpop ? { dpop } : {}) };
    const req = { method, url: path, originalUrl: path, protocol: 'https', headers, get: (name) => headers[name.toLowerCase()] };
    const out = { status: 200, body: undefined, headers: {}, nextCalled: false, nextError: undefined, req };
    const res = {
        status(code) { out.status = code; return res; },
        json(payload) { out.body = payload; },
        setHeader(name, v) { out.headers[name.toLowerCase()] = v; },
    };
    await mw(req, res, (err) => {
        if (err === undefined) out.nextCalled = true;
        else out.nextError = err;
    });
    return out;
}

/** Apply `change` of a vector case: `claims.x`, `header.x`, `signature`. */
function tokenFor(c, proofSigner) {
    if (c.token) return c.token;
    const header = {};
    const claims = {};
    let key = ec.privateKey;
    for (const [path, v] of Object.entries(c.change ?? {})) {
        if (path === 'signature') key = other.privateKey;
        else if (path.startsWith('header.')) header[path.slice(7)] = v;
        else if (path.startsWith('claims.')) {
            claims[path.slice(7)] = path === 'claims.cnf' ? { jkt: proofSigner.thumbprint } : value(v);
        }
    }
    return mint({ header, claims, key });
}

test('the token template of this file is the one of the contract', { skip }, () => {
    const { audience, issuer, good_header, good_claims } = CASES;
    assert.deepEqual({ audience, issuer, good_header, good_claims }, TEMPLATE);
});

// ── Start-up ──────────────────────────────────────────────────────────

for (const c of vector.startup_cases) {
    test(`start-up: audience ${JSON.stringify(c.audience)}, LUMOAUTH_AUDIENCE ${JSON.stringify(c.env_LUMOAUTH_AUDIENCE)}`, { skip }, async () => {
        const before = process.env.LUMOAUTH_AUDIENCE;
        if (c.env_LUMOAUTH_AUDIENCE === null) delete process.env.LUMOAUTH_AUDIENCE;
        else process.env.LUMOAUTH_AUDIENCE = c.env_LUMOAUTH_AUDIENCE;
        try {
            const keys = keyFetch();
            const make = () =>
                requireAccessToken({
                    ...(c.audience === null ? {} : { audience: c.audience }),
                    orgId: 'acme',
                    fetch: keys.fetch,
                    jwksCache: new JwksCache(),
                });
            if (c.result.startsWith('LumoAuthConfigError')) {
                assert.throws(make, (err) => {
                    assert.ok(err instanceof LumoAuthConfigError);
                    assert.match(err.message, /audience/);
                    assert.match(err.message, /Resource URI/);
                    assert.match(err.message, /LUMOAUTH_AUDIENCE/);
                    return true;
                });
                return;
            }
            const expected = /audience = (\S+)/.exec(c.result)[1];
            const mw = make();
            // The token for the expected audience passes, and one for the other value does not.
            const good = await run(mw, { authorization: `Bearer ${mint({ claims: { aud: expected } })}`, host: 'x.example' });
            assert.equal(good.nextCalled, true, JSON.stringify(good.body));
            if (c.env_LUMOAUTH_AUDIENCE && c.env_LUMOAUTH_AUDIENCE !== expected) {
                const wrong = await run(mw, { authorization: `Bearer ${mint({ claims: { aud: c.env_LUMOAUTH_AUDIENCE } })}`, host: 'x.example' });
                assert.equal(wrong.status, 401);
            }
        } finally {
            if (before === undefined) delete process.env.LUMOAUTH_AUDIENCE;
            else process.env.LUMOAUTH_AUDIENCE = before;
        }
    });
}

test('start-up: no organization is a configuration error', () => {
    const saved = {};
    for (const name of ['LUMOAUTH_ORG_ID', 'LUMO_ORG_ID', 'LUMOAUTH_CUSTOM_DOMAIN']) {
        saved[name] = process.env[name];
        delete process.env[name];
    }
    try {
        assert.throws(() => requireAccessToken({ audience: AUDIENCE }), (err) => err instanceof LumoAuthConfigError && /LUMOAUTH_ORG_ID/.test(err.message));
    } finally {
        for (const [name, v] of Object.entries(saved)) if (v !== undefined) process.env[name] = v;
    }
});

// ── Requests ──────────────────────────────────────────────────────────

for (const c of CASES.accepted) {
    test(`accepted: ${c.name}`, { skip }, async () => {
        const signer = DpopProofSigner.generate('ES256');
        const { mw } = middleware();
        const token = tokenFor(c, signer);
        const scheme = c.scheme ?? 'Bearer';
        const dpop = c.proof === 'valid' ? await signer.createProof({ method: 'GET', url: `${API}${PATH}`, accessToken: token }) : undefined;
        const out = await run(mw, { authorization: `${scheme} ${token}`, dpop });
        assert.equal(out.nextCalled, true, JSON.stringify(out.body));
        assert.equal(out.status, c.status);

        const principal = out.req.principal;
        assert.equal(principal.sub, CASES.good_claims.sub);
        assert.equal(principal.clientId, 'client_abc');
        assert.deepEqual(principal.scopes, ['orders:read']);
        assert.equal(principal.hasScope('orders:read'), true);
        assert.equal(principal.isAgent, false);
        assert.equal(principal.agentId, null);
        assert.equal(principal.dpopBound, scheme === 'DPoP');
        // The raw token is there for the handler and stays out of logs and JSON.
        assert.equal(principal.token, token);
        assert.ok(!JSON.stringify(principal).includes(token.split('.')[2]));
        assert.ok(!inspect(principal, { depth: 5 }).includes(token.split('.')[2]));
    });
}

for (const c of CASES.refused) {
    test(`refused: ${c.name}`, { skip }, async () => {
        const signer = DpopProofSigner.generate('ES256');
        const { mw } = middleware(
            c.required_scopes ? { requiredScopes: c.required_scopes } : {},
            { reachable: c.jwks !== 'unreachable' },
        );
        const token = tokenFor(c, signer);
        const scheme = c.scheme ?? 'Bearer';
        const url = `${API}${PATH}`;
        let dpop;
        let before;
        switch (c.proof) {
            case 'signed with another key':
                dpop = await DpopProofSigner.generate('ES256').createProof({ method: 'GET', url, accessToken: token });
                break;
            case 'htu of another path':
                dpop = await signer.createProof({ method: 'GET', url: `${API}/api/other`, accessToken: token });
                break;
            case 'no ath':
                dpop = await signer.createProof({ method: 'GET', url });
                break;
            case 'the same jti again':
                dpop = await signer.createProof({ method: 'GET', url, accessToken: token });
                before = await run(mw, { authorization: `${scheme} ${token}`, dpop });
                assert.equal(before.nextCalled, true, 'the first use of the proof passes');
                break;
            default:
                break;
        }
        const out = await run(mw, { authorization: `${scheme} ${token}`, dpop });
        assert.equal(out.nextCalled, false, 'the handler does not run');
        assert.equal(out.nextError, undefined);
        assert.equal(out.status, c.status);
        assert.equal(out.req.principal, undefined);

        // The answer never echoes the token and never says which check failed.
        const text = JSON.stringify(out.body) + JSON.stringify(out.headers);
        for (const part of token.split('.')) if (part.length > 12) assert.ok(!text.includes(part));
        if (c.status === 401) {
            assert.equal(out.headers['www-authenticate'], `${scheme} error="invalid_token"`);
            assert.deepEqual(out.body, { error: 'invalid_token', error_description: 'The access token is not accepted.' });
        } else if (c.status === 403) {
            assert.equal(out.headers['www-authenticate'], `Bearer error="insufficient_scope", scope="${c.required_scopes.join(' ')}"`);
            assert.equal(out.body.error, 'insufficient_scope');
        } else {
            assert.equal(out.body.error, 'temporarily_unavailable');
            assert.equal(out.headers['www-authenticate'], undefined);
        }
        assert.equal(out.headers['cache-control'], 'no-store');
    });
}

test('no Authorization header: 401 with a bare challenge', async () => {
    const { mw } = middleware();
    const out = await run(mw, {});
    assert.equal(out.status, 401);
    assert.equal(out.nextCalled, false);
    assert.equal(out.headers['www-authenticate'], 'Bearer');
    const basic = await run(mw, { authorization: 'Basic dXNlcjpwYXNz' });
    assert.equal(basic.status, 401);
});

test('resource_metadata is in the challenge when the API names its metadata', async () => {
    const { mw } = middleware({ resourceMetadata: `${API}/.well-known/oauth-protected-resource` });
    const out = await run(mw, { authorization: `Bearer ${mint({ claims: { aud: 'https://billing.acme.com' } })}` });
    assert.equal(out.headers['www-authenticate'], `Bearer error="invalid_token", resource_metadata="${API}/.well-known/oauth-protected-resource"`);
});

test('requireDpop: a token without a key binding is refused', async () => {
    const { mw } = middleware({ requireDpop: true });
    const out = await run(mw, { authorization: `Bearer ${mint()}` });
    assert.equal(out.status, 401);
    const none = await run(mw, {});
    assert.equal(none.headers['www-authenticate'], 'DPoP');
});

test('UserInfo is never asked: only the discovery document and the key set are fetched', async () => {
    const { mw, keys } = middleware();
    await run(mw, { authorization: `Bearer ${mint()}` });
    await run(mw, { authorization: `Bearer ${mint({ claims: { aud: 'https://billing.acme.com' } })}` });
    assert.ok(keys.calls.length >= 1);
    for (const url of keys.calls) assert.doesNotMatch(url, /userinfo|introspect/);
});

test('an unknown kid causes at most one fetch of the key set in 30 seconds', async () => {
    const { mw, keys } = middleware();
    await run(mw, { authorization: `Bearer ${mint()}` });
    const fetched = keys.calls.length;
    for (let i = 0; i < 5; i++) {
        const out = await run(mw, { authorization: `Bearer ${mint({ header: { kid: `unknown-${i}` } })}` });
        assert.equal(out.status, 401);
    }
    assert.ok(keys.calls.length - fetched <= 2, `fetches after the first: ${keys.calls.length - fetched}`);
});

test('behind a proxy: the proof URL is compared with publicOrigin', async () => {
    const signer = DpopProofSigner.generate('ES256');
    const { mw } = middleware({ publicOrigin: API });
    const token = mint({ claims: { cnf: { jkt: signer.thumbprint } } });
    const dpop = await signer.createProof({ method: 'GET', url: `${API}${PATH}`, accessToken: token });
    // The process sees another host than the client used.
    const out = await run(mw, { authorization: `DPoP ${token}`, dpop, host: '10.0.0.7:3000' });
    assert.equal(out.nextCalled, true, JSON.stringify(out.body));

    const direct = middleware();
    const dpop2 = await signer.createProof({ method: 'GET', url: `${API}${PATH}`, accessToken: token });
    const refused = await run(direct.mw, { authorization: `DPoP ${token}`, dpop: dpop2, host: '10.0.0.7:3000' });
    assert.equal(refused.status, 401);
});

test('a proof older than 60 seconds is refused', async () => {
    const signer = DpopProofSigner.generate('ES256');
    const { mw } = middleware();
    const token = mint({ claims: { cnf: { jkt: signer.thumbprint } } });
    const realNow = Date.now;
    let dpop;
    try {
        Date.now = () => realNow() - 90_000;
        dpop = await signer.createProof({ method: 'GET', url: `${API}${PATH}`, accessToken: token });
    } finally {
        Date.now = realNow;
    }
    const out = await run(mw, { authorization: `DPoP ${token}`, dpop });
    assert.equal(out.status, 401);
});

test('the principal of an agent token: agent id, actor chain, capabilities, authorization details', async () => {
    const { mw } = middleware();
    const details = [{ type: 'file_access', actions: ['read'] }];
    const token = mint({
        claims: {
            sub: 'agent_agt_0123',
            is_agent: true,
            capabilities: ['orders:read'],
            roles: ['auditor'],
            act: { sub: 'agent_agt_parent' },
            authorization_details: details,
        },
    });
    const out = await run(mw, { authorization: `Bearer ${token}` });
    const p = out.req.principal;
    assert.equal(p.isAgent, true);
    assert.equal(p.agentId, 'agt_0123');
    assert.deepEqual(p.capabilities, ['orders:read']);
    assert.deepEqual(p.roles, ['auditor']);
    assert.deepEqual(p.act, { sub: 'agent_agt_parent' });
    assert.deepEqual(p.authorizationDetails, details);
});
