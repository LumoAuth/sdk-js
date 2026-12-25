// The rules of a DPoP proof (sdk-contract/vectors/dpop-proof.json) in every
// verifier of this package: verifyDpopProof, verifyAccessToken, the verifier
// of createAccessTokenVerifier and the bearer core of the framework
// packages. Also: every signer writes a jti of at least 22 characters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

import {
    AccessTokenError,
    ClientAssertionSigner,
    DpopProofSigner,
    InMemoryDpopReplayCache,
    JwksCache,
    LumoAuthConfigError,
    createAccessTokenVerifier,
    createBearerAuthenticator,
    dpopMaxAgeSeconds,
    verifyAccessToken,
    verifyDpopProof,
} from '../dist/index.mjs';
import { WebCryptoDpopSigner, randomJwtId } from '@lumoauth/shared';
import { dpopProofRuleTests, vector, skip } from './helpers/dpop-proof-cases.mjs';

const ISSUER = 'https://app.lumoauth.dev/orgs/acme/api/v1';
const RESOURCE = 'https://api.acme.com';
const URL_OF_REQUEST = 'https://api.acme.com/api/orders';

const issuerKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const JWKS = { keys: [{ ...issuerKey.publicKey.export({ format: 'jwk' }), kid: 'key-1', use: 'sig', alg: 'ES256' }] };
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** An access token of the organization, bound to the proof key `jkt`. */
function mint(jkt) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: ISSUER, sub: 'agent_agt_1', aud: RESOURCE, iat: now, nbf: now - 120, exp: now + 3600, jti: `at-${Math.random()}`, cnf: { jkt } };
    const input = `${b64({ typ: 'at+jwt', alg: 'ES256', kid: 'key-1' })}.${b64(claims)}`;
    return `${input}.${cryptoSign('sha256', Buffer.from(input), { key: issuerKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

/** True for a pass, false for a refusal of the token or the proof; any other error is a defect. */
async function passed(promise) {
    try {
        await promise;
        return true;
    } catch (error) {
        if (error instanceof AccessTokenError) return false;
        throw error;
    }
}

const common = { method: 'GET', url: URL_OF_REQUEST, mint, supportsReplayCache: true };

dpopProofRuleTests(test, 'verifyDpopProof', {
    ...common,
    create: ({ maxAgeSeconds, replayCache }) => {
        // The function has no creation step: the option is checked here as each call checks it.
        dpopMaxAgeSeconds(maxAgeSeconds);
        return { maxAgeSeconds, replayCache: replayCache ?? new InMemoryDpopReplayCache() };
    },
    accepts: (verifier, { token, proof }) => passed(verifyDpopProof(proof, { method: 'GET', url: URL_OF_REQUEST, accessToken: token, ...verifier })),
});

dpopProofRuleTests(test, 'verifyAccessToken', {
    ...common,
    create: ({ maxAgeSeconds, replayCache }) => {
        dpopMaxAgeSeconds(maxAgeSeconds);
        return { issuer: ISSUER, resource: RESOURCE, jwks: JWKS, dpopMaxAgeSeconds: maxAgeSeconds, replayCache: replayCache ?? new InMemoryDpopReplayCache() };
    },
    accepts: (options, { token, proof }) =>
        passed(verifyAccessToken(token, { ...options, dpop: { method: 'GET', url: URL_OF_REQUEST, proof, authorizationScheme: 'DPoP' } })),
});

dpopProofRuleTests(test, 'createAccessTokenVerifier', {
    ...common,
    create: ({ maxAgeSeconds, replayCache }) => createAccessTokenVerifier({ issuer: ISSUER, resource: RESOURCE, jwks: JWKS, dpopMaxAgeSeconds: maxAgeSeconds, replayCache }),
    accepts: (verifier, { token, proof }) =>
        passed(verifier.verifyRequest({ method: 'GET', url: URL_OF_REQUEST, headers: { authorization: `DPoP ${token}`, dpop: proof } })),
});

dpopProofRuleTests(test, 'createBearerAuthenticator', {
    ...common,
    create: ({ maxAgeSeconds, replayCache }) =>
        createBearerAuthenticator({
            audience: RESOURCE,
            issuer: ISSUER,
            dpopMaxAgeSeconds: maxAgeSeconds,
            replayCache,
            jwksCache: new JwksCache(async (url) =>
                String(url).endsWith('/openid-configuration') ? Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` }) : Response.json(JWKS),
            ),
        }),
    accepts: async (authenticator, { token, proof }) => {
        const result = await authenticator.authenticate({ method: 'GET', url: URL_OF_REQUEST, authorization: `DPoP ${token}`, dpop: proof });
        if (!result.ok) {
            assert.equal(result.status, 401);
            // A refusal says only that the token is not accepted. It never echoes the proof or the token.
            const shown = JSON.stringify(result);
            assert.ok(!shown.includes(proof) && !shown.includes(token));
        }
        return result.ok;
    },
});

// ─── The option ───────────────────────────────────────────────────────

test('the window: 60 seconds by default, up to 300 by option, and no higher', { skip }, () => {
    assert.equal(dpopMaxAgeSeconds(undefined), vector.values.max_age_seconds_default);
    assert.equal(dpopMaxAgeSeconds(null), 60);
    assert.equal(dpopMaxAgeSeconds(1), 1);
    assert.equal(dpopMaxAgeSeconds(vector.values.max_age_seconds_limit), 300);
    for (const bad of [301, 900, 0, -5, 1.5, '60', NaN, Infinity]) {
        assert.throws(() => dpopMaxAgeSeconds(bad), LumoAuthConfigError, String(bad));
    }
    // Refused when the verifier is created, before any token is read.
    assert.throws(() => createAccessTokenVerifier({ issuer: ISSUER, resource: RESOURCE, jwks: JWKS, dpopMaxAgeSeconds: 900 }), LumoAuthConfigError);
    assert.throws(() => createBearerAuthenticator({ audience: RESOURCE, issuer: ISSUER, dpopMaxAgeSeconds: 900 }), LumoAuthConfigError);
});

test('the replay record lives for the age plus the skew: 120 seconds by default, 360 with an age of 300', async () => {
    for (const [maxAgeSeconds, expected] of [[undefined, 120], [300, 360], [10, 70]]) {
        const lifetimes = [];
        const replayCache = { add: (key, ttl) => (lifetimes.push([key, ttl]), true) };
        const signer = DpopProofSigner.generate();
        const proof = signer.createProof({ method: 'GET', url: URL_OF_REQUEST });
        const verified = await verifyDpopProof(proof, { method: 'GET', url: URL_OF_REQUEST, replayCache, maxAgeSeconds });
        assert.equal(lifetimes.length, 1);
        assert.equal(lifetimes[0][1], expected);
        // Kept per key thumbprint and jti.
        assert.equal(lifetimes[0][0], `${signer.thumbprint}:${verified.claims.jti}`);
    }
});

// ─── The signers ──────────────────────────────────────────────────────

test('every signer writes a new jti of at least 22 characters', async () => {
    const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    const seen = new Set();
    const check = (jwt, name) => {
        const { jti, iat } = claimsOf(jwt);
        assert.equal(typeof jti, 'string', name);
        assert.ok(jti.length >= 22, `${name}: jti of ${jti.length} characters`);
        assert.ok(jti.length <= 512, name);
        assert.ok(!seen.has(jti), `${name}: a jti is not reused`);
        seen.add(jti);
        if (iat !== undefined) assert.ok(Number.isInteger(iat), `${name}: iat in whole seconds`);
    };
    for (const alg of ['ES256', 'EdDSA']) {
        const signer = DpopProofSigner.generate(alg);
        for (let i = 0; i < 3; i++) check(signer.createProof({ method: 'POST', url: URL_OF_REQUEST }), `DpopProofSigner ${alg}`);
    }
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const web = await WebCryptoDpopSigner.create(pair);
    for (let i = 0; i < 3; i++) check(await web.createProof({ method: 'POST', url: URL_OF_REQUEST }), 'WebCryptoDpopSigner');
    // The generator behind the shared signers (client assertions, request objects): 24 random bytes, 32 characters.
    assert.equal(randomJwtId().length, 32);
    const assertions = ClientAssertionSigner.generate();
    for (let i = 0; i < 3; i++) check(assertions.create('agt_1', ISSUER), 'ClientAssertionSigner');
});
