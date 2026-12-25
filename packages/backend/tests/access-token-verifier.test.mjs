// @lumoauth/backend exports the access token verifier of @lumoauth/agent:
// the same functions, not a second implementation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import * as agent from '@lumoauth/agent';
import * as backend from '../dist/index.mjs';
import { dpopProofRuleTests } from '../../agent/tests/helpers/dpop-proof-cases.mjs';

const ISSUER = 'https://app.lumoauth.dev/orgs/acme/api/v1';
const RESOURCE = 'https://api.acme.com';
const URL_OF_REQUEST = 'https://api.acme.com/api/orders';

const issuerKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const JWKS = { keys: [{ ...issuerKey.publicKey.export({ format: 'jwk' }), kid: 'key-1', use: 'sig', alg: 'ES256' }] };
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function mint(jkt, claims = {}) {
    const now = Math.floor(Date.now() / 1000);
    const all = { iss: ISSUER, sub: 'agent_agt_1', aud: RESOURCE, iat: now, nbf: now - 120, exp: now + 3600, jti: `at-${Math.random()}`, ...(jkt ? { cnf: { jkt } } : {}), ...claims };
    const input = `${b64({ typ: 'at+jwt', alg: 'ES256', kid: 'key-1' })}.${b64(all)}`;
    return `${input}.${cryptoSign('sha256', Buffer.from(input), { key: issuerKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

test('one implementation: the exports are the functions and classes of @lumoauth/agent', () => {
    for (const name of ['verifyAccessToken', 'createAccessTokenVerifier', 'AccessTokenError', 'JwksCache', 'InMemoryDpopReplayCache']) {
        assert.equal(typeof backend[name], 'function', name);
        assert.equal(backend[name], agent[name], `${name} is the same object in both packages`);
    }
});

test('verifyAccessToken accepts a token for this API and refuses one for another API', async () => {
    const options = { issuer: ISSUER, resource: RESOURCE, jwks: JWKS };
    const claims = await backend.verifyAccessToken(mint(), options);
    assert.equal(claims.sub, 'agent_agt_1');
    await assert.rejects(backend.verifyAccessToken(mint(undefined, { aud: 'https://other.example.com' }), options), (error) => {
        assert.ok(error instanceof backend.AccessTokenError);
        assert.equal(error.code, 'invalid_token');
        return true;
    });
    assert.throws(() => backend.createAccessTokenVerifier({ ...options, dpopMaxAgeSeconds: 900 }), backend.LumoAuthConfigError);
});

dpopProofRuleTests(test, '@lumoauth/backend createAccessTokenVerifier', {
    method: 'GET',
    url: URL_OF_REQUEST,
    mint,
    supportsReplayCache: true,
    create: ({ maxAgeSeconds, replayCache }) => backend.createAccessTokenVerifier({ issuer: ISSUER, resource: RESOURCE, jwks: JWKS, dpopMaxAgeSeconds: maxAgeSeconds, replayCache }),
    accepts: async (verifier, { token, proof }) => {
        try {
            await verifier.verifyRequest({ method: 'GET', url: URL_OF_REQUEST, headers: { authorization: `DPoP ${token}`, dpop: proof } });
            return true;
        } catch (error) {
            if (error instanceof backend.AccessTokenError) return false;
            throw error;
        }
    },
});
