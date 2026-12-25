// The rules of a DPoP proof (sdk-contract/vectors/dpop-proof.json) in the
// bearer middleware: jti length, the iat window, the replay record. Also
// the address of the protected resource metadata in the 401 challenge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { JwksCache } from '@lumoauth/agent';
import { LumoAuthConfigError, requireAccessToken } from '../dist/index.mjs';
import { dpopProofRuleTests, proofKey, proofWith } from '../../agent/tests/helpers/dpop-proof-cases.mjs';

const ISSUER = 'https://app.lumoauth.dev/orgs/acme/api/v1';
const AUDIENCE = 'https://api.acme.com';
const PATH = '/api/orders';
const URL_OF_REQUEST = `${AUDIENCE}${PATH}`;
const METADATA = 'https://api.acme.com/.well-known/oauth-protected-resource';

const issuerKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const JWKS = { keys: [{ ...issuerKey.publicKey.export({ format: 'jwk' }), kid: 'key-1', use: 'sig', alg: 'ES256' }] };
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function mint(jkt) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: ISSUER, sub: 'agent_agt_1', aud: AUDIENCE, iat: now, nbf: now - 120, exp: now + 3600, jti: `at-${Math.random()}`, ...(jkt ? { cnf: { jkt } } : {}) };
    const input = `${b64({ typ: 'at+jwt', alg: 'ES256', kid: 'key-1' })}.${b64(claims)}`;
    return `${input}.${cryptoSign('sha256', Buffer.from(input), { key: issuerKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

function middleware(extra = {}) {
    return requireAccessToken({
        audience: AUDIENCE,
        baseUrl: 'https://app.lumoauth.dev',
        orgId: 'acme',
        jwksCache: new JwksCache(async (url) =>
            String(url).endsWith('/openid-configuration') ? Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` }) : Response.json(JWKS),
        ),
        ...extra,
    });
}

async function run(mw, { authorization, dpop } = {}) {
    const headers = { host: 'api.acme.com', ...(authorization ? { authorization } : {}), ...(dpop ? { dpop } : {}) };
    const req = { method: 'GET', url: PATH, originalUrl: PATH, protocol: 'https', headers, get: (name) => headers[name.toLowerCase()] };
    const out = { status: 200, body: undefined, headers: {}, nextCalled: false, nextError: undefined };
    const res = {
        status(code) { out.status = code; return res; },
        json(payload) { out.body = payload; },
        setHeader(name, value) { out.headers[name.toLowerCase()] = value; },
    };
    await mw(req, res, (error) => {
        if (error === undefined) out.nextCalled = true;
        else out.nextError = error;
    });
    return out;
}

dpopProofRuleTests(test, 'requireAccessToken', {
    method: 'GET',
    url: URL_OF_REQUEST,
    mint,
    supportsReplayCache: true,
    create: ({ maxAgeSeconds, replayCache }) => middleware({ dpopMaxAgeSeconds: maxAgeSeconds, replayCache }),
    accepts: async (mw, { token, proof }) => {
        const out = await run(mw, { authorization: `DPoP ${token}`, dpop: proof });
        assert.equal(out.nextError, undefined, 'a refused proof is an answer, not an error of the process');
        if (!out.nextCalled) {
            assert.equal(out.status, 401);
            assert.match(out.headers['www-authenticate'], /^DPoP /);
            const shown = JSON.stringify([out.body, out.headers]);
            assert.ok(!shown.includes(proof) && !shown.includes(token), 'the answer shows neither the proof nor the token');
        }
        return out.nextCalled;
    },
});

test('a proof age above 300 seconds is refused when the application is set up', () => {
    for (const dpopMaxAgeSeconds of [301, 900, 0, -1, 1.5, '60']) {
        assert.throws(() => middleware({ dpopMaxAgeSeconds }), LumoAuthConfigError, String(dpopMaxAgeSeconds));
    }
    assert.doesNotThrow(() => middleware({ dpopMaxAgeSeconds: 300 }));
});

test('resourceMetadata: every 401 challenge names the protected resource metadata', async () => {
    const mw = middleware({ resourceMetadata: METADATA });
    const expected = `resource_metadata="${METADATA}"`;

    // No credential.
    const none = await run(mw);
    assert.equal(none.status, 401);
    assert.ok(none.headers['www-authenticate'].includes(expected), none.headers['www-authenticate']);

    // A token that is not accepted.
    const bad = await run(mw, { authorization: 'Bearer not-a-token' });
    assert.equal(bad.status, 401);
    assert.ok(bad.headers['www-authenticate'].includes(expected), bad.headers['www-authenticate']);

    // A bound token with a proof that is refused.
    const key = proofKey();
    const token = mint(key.thumbprint);
    const old = proofWith(key, { method: 'GET', url: URL_OF_REQUEST, accessToken: token, iat: Math.floor(Date.now() / 1000) - 600 });
    const refused = await run(mw, { authorization: `DPoP ${token}`, dpop: old });
    assert.equal(refused.status, 401);
    assert.match(refused.headers['www-authenticate'], /^DPoP /);
    assert.ok(refused.headers['www-authenticate'].includes(expected), refused.headers['www-authenticate']);

    // An accepted request gets no challenge.
    const good = await run(mw, { authorization: `Bearer ${mint()}` });
    assert.equal(good.nextCalled, true);

    // Without the option, no challenge names an address.
    const plain = await run(middleware());
    assert.ok(!plain.headers['www-authenticate'].includes('resource_metadata'));
});

test('resourceMetadata must be an https address, and it is checked at set-up', () => {
    for (const resourceMetadata of ['not a url', 'ftp://api.acme.com/x', 'https://api.acme.com/x" injected="1']) {
        assert.throws(() => middleware({ resourceMetadata }), LumoAuthConfigError, resourceMetadata);
    }
});
