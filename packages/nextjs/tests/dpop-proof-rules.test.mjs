// The rules of a DPoP proof (sdk-contract/vectors/dpop-proof.json) in the
// two bearer wrappers of route handlers: withAccessToken and the older
// withBearerToken / verifyBearerRequest. Also the address of the protected
// resource metadata in the 401 challenge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { InMemoryDpopReplayCache, JwksCache } from '@lumoauth/agent';
import { LumoAuthConfigError } from '@lumoauth/shared';
import { verifyBearerRequest, withBearerToken, withAccessToken } from './.build/bearer.mjs';
import { dpopProofRuleTests, proofKey, proofWith } from '../../agent/tests/helpers/dpop-proof-cases.mjs';

const ISSUER = 'https://app.lumoauth.dev/orgs/acme/api/v1';
const AUDIENCE = 'https://api.acme.com';
const URL_OF_REQUEST = 'https://api.acme.com/api/orders';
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

const keys = async (url) =>
    String(url).endsWith('/openid-configuration') ? Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` }) : Response.json(JWKS);

const request = ({ token, proof, scheme = 'DPoP' } = {}) =>
    new Request(URL_OF_REQUEST, { headers: { ...(token ? { authorization: `${scheme} ${token}` } : {}), ...(proof ? { dpop: proof } : {}) } });

async function passed(response, { token, proof }) {
    if (response.status === 200) return true;
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /^DPoP /);
    const shown = `${await response.text()} ${JSON.stringify([...response.headers])}`;
    assert.ok(!shown.includes(proof) && !shown.includes(token), 'the answer shows neither the proof nor the token');
    return false;
}

const accessTokenOptions = (extra = {}) => ({ audience: AUDIENCE, issuer: ISSUER, jwksCache: new JwksCache(keys), ...extra });
const bearerOptions = (extra = {}) => ({ resource: AUDIENCE, issuer: ISSUER, fetch: keys, jwksCache: new JwksCache(), replayCache: new InMemoryDpopReplayCache(), ...extra });

dpopProofRuleTests(test, 'withAccessToken', {
    method: 'GET',
    url: URL_OF_REQUEST,
    mint,
    supportsReplayCache: true,
    create: ({ maxAgeSeconds, replayCache }) =>
        withAccessToken(accessTokenOptions({ dpopMaxAgeSeconds: maxAgeSeconds, replayCache }), async () => Response.json({ ok: true })),
    accepts: async (handler, sent) => passed(await handler(request(sent), {}), sent),
});

dpopProofRuleTests(test, 'withBearerToken', {
    method: 'GET',
    url: URL_OF_REQUEST,
    mint,
    supportsReplayCache: true,
    create: ({ maxAgeSeconds, replayCache }) =>
        withBearerToken(bearerOptions({ dpopMaxAgeSeconds: maxAgeSeconds, ...(replayCache ? { replayCache } : {}) }), async () => Response.json({ ok: true })),
    accepts: async (handler, sent) => passed(await handler(request(sent), {}), sent),
});

test('a proof age above 300 seconds is refused when the route module loads', async () => {
    const handler = async () => Response.json({});
    for (const dpopMaxAgeSeconds of [301, 900, 0, -1, 1.5, '60']) {
        assert.throws(() => withAccessToken(accessTokenOptions({ dpopMaxAgeSeconds }), handler), LumoAuthConfigError, String(dpopMaxAgeSeconds));
        assert.throws(() => withBearerToken(bearerOptions({ dpopMaxAgeSeconds }), handler), LumoAuthConfigError, String(dpopMaxAgeSeconds));
        await assert.rejects(verifyBearerRequest(request({ token: mint(), scheme: 'Bearer' }), bearerOptions({ dpopMaxAgeSeconds })), LumoAuthConfigError);
    }
});

test('resourceMetadata: every 401 challenge of both wrappers names the protected resource metadata', async () => {
    const expected = `resource_metadata="${METADATA}"`;
    const handler = async () => Response.json({ ok: true });
    const wrappers = {
        withAccessToken: withAccessToken(accessTokenOptions({ resourceMetadata: METADATA }), handler),
        withBearerToken: withBearerToken(bearerOptions({ resourceMetadata: METADATA }), handler),
    };
    for (const [name, wrapped] of Object.entries(wrappers)) {
        // No credential.
        const none = await wrapped(request(), {});
        assert.equal(none.status, 401, name);
        assert.ok(none.headers.get('www-authenticate').includes(expected), `${name}: ${none.headers.get('www-authenticate')}`);

        // A token that is not accepted.
        const bad = await wrapped(request({ token: 'not-a-token', scheme: 'Bearer' }), {});
        assert.equal(bad.status, 401, name);
        assert.ok(bad.headers.get('www-authenticate').includes(expected), name);

        // A bound token whose proof is too old.
        const key = proofKey();
        const token = mint(key.thumbprint);
        const proof = proofWith(key, { method: 'GET', url: URL_OF_REQUEST, accessToken: token, iat: Math.floor(Date.now() / 1000) - 600 });
        const refused = await wrapped(request({ token, proof }), {});
        assert.equal(refused.status, 401, name);
        assert.match(refused.headers.get('www-authenticate'), /^DPoP /);
        assert.ok(refused.headers.get('www-authenticate').includes(expected), name);

        // An accepted request gets no challenge.
        const good = await wrapped(request({ token: mint(), scheme: 'Bearer' }), {});
        assert.equal(good.status, 200, name);
        assert.equal(good.headers.get('www-authenticate'), null);
    }
    // Without the option, no challenge names an address.
    const plain = await withAccessToken(accessTokenOptions(), handler)(request(), {});
    assert.ok(!plain.headers.get('www-authenticate').includes('resource_metadata'));
});

test('resourceMetadata must be one address, and it is checked when the route module loads', () => {
    const handler = async () => Response.json({});
    for (const resourceMetadata of ['not a url', 'ftp://api.acme.com/x', 'https://api.acme.com/x" injected="1', 'https://api.acme.com/x\r\nSet-Cookie: a=b']) {
        assert.throws(() => withAccessToken(accessTokenOptions({ resourceMetadata }), handler), LumoAuthConfigError, resourceMetadata);
        assert.throws(() => withBearerToken(bearerOptions({ resourceMetadata }), handler), LumoAuthConfigError, resourceMetadata);
    }
});
