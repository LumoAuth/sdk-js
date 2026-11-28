// The isomorphic JWS helper (Web Crypto) behind JAR, JARM and the client
// attestation proof: compact JWS signing and verification for RS/PS/ES 256-512,
// checked against node:crypto, which signs and verifies independently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey, sign as nodeSign, verify as nodeVerify, constants } from 'node:crypto';
import { signJws, verifyJwsSignature, decodeJws, base64UrlEncode, base64UrlDecode, JWS_ALGORITHMS, LumoAuthConfigError } from '../dist/index.mjs';

const KEYS = {
    RS: () => generateKeyPairSync('rsa', { modulusLength: 2048 }),
    PS: () => generateKeyPairSync('rsa', { modulusLength: 2048 }),
    ES256: () => generateKeyPairSync('ec', { namedCurve: 'P-256' }),
    ES384: () => generateKeyPairSync('ec', { namedCurve: 'P-384' }),
    ES512: () => generateKeyPairSync('ec', { namedCurve: 'P-521' }),
};
const keysFor = (alg) => (KEYS[alg] ?? KEYS[alg.slice(0, 2)])();

function nodeVerifies(alg, token, publicKey) {
    const [h, p, s] = token.split('.');
    const data = Buffer.from(`${h}.${p}`);
    const sig = Buffer.from(s, 'base64url');
    const hash = `sha${alg.slice(2)}`;
    if (alg.startsWith('ES')) return nodeVerify(hash, data, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig);
    if (alg.startsWith('PS')) return nodeVerify(hash, data, { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, sig);
    return nodeVerify(hash, data, publicKey, sig);
}

function nodeSigns(alg, input, privateKey) {
    const hash = `sha${alg.slice(2)}`;
    const data = Buffer.from(input);
    if (alg.startsWith('ES')) return nodeSign(hash, data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
    if (alg.startsWith('PS')) return nodeSign(hash, data, { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST });
    return nodeSign(hash, data, privateKey);
}

test('JWS_ALGORITHMS lists the nine asymmetric algorithms LumoAuth accepts', () => {
    assert.deepEqual([...JWS_ALGORITHMS].sort(), ['ES256', 'ES384', 'ES512', 'PS256', 'PS384', 'PS512', 'RS256', 'RS384', 'RS512']);
});

for (const alg of ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512']) {
    test(`${alg}: a private JWK signs what node:crypto verifies, and the reverse`, async () => {
        const { privateKey, publicKey } = keysFor(alg);
        const privateJwk = { ...privateKey.export({ format: 'jwk' }), kid: 'k1', alg, use: 'sig' };
        const token = await signJws({ alg, typ: 'test+jwt', kid: 'k1' }, { iss: 'me', n: 1 }, privateJwk, alg);
        assert.ok(nodeVerifies(alg, token, publicKey), 'node:crypto verifies the signature');
        const parts = decodeJws(token);
        assert.deepEqual(parts.header, { alg, typ: 'test+jwt', kid: 'k1' });
        assert.deepEqual(parts.payload, { iss: 'me', n: 1 });

        const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg };
        assert.equal(await verifyJwsSignature(parts, publicJwk, alg), true);
        // node:crypto signs, the helper verifies.
        const input = `${base64UrlEncode(JSON.stringify({ alg }))}.${base64UrlEncode(JSON.stringify({ x: 1 }))}`;
        const foreign = decodeJws(`${input}.${Buffer.from(nodeSigns(alg, input, privateKey)).toString('base64url')}`);
        assert.equal(await verifyJwsSignature(foreign, publicJwk, alg), true);
        // A changed payload does not verify.
        const tampered = decodeJws(`${token.split('.')[0]}.${base64UrlEncode(JSON.stringify({ iss: 'me', n: 2 }))}.${token.split('.')[2]}`);
        assert.equal(await verifyJwsSignature(tampered, publicJwk, alg), false);
    });
}

test('a Web Crypto key signs too', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const token = await signJws({ alg: 'ES256' }, { a: 1 }, pair.privateKey, 'ES256');
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    assert.equal(await verifyJwsSignature(decodeJws(token), publicJwk, 'ES256'), true);
});

test('keys that do not fit the algorithm are refused', async () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
    await assert.rejects(signJws({ alg: 'ES384' }, {}, ec, 'ES384'), LumoAuthConfigError, 'P-256 key for ES384');
    await assert.rejects(signJws({ alg: 'RS256' }, {}, ec, 'RS256'), LumoAuthConfigError, 'EC key for RS256');
    await assert.rejects(signJws({ alg: 'ES256' }, {}, rsa, 'ES256'), LumoAuthConfigError, 'RSA key for ES256');
    await assert.rejects(signJws({ alg: 'HS256' }, {}, rsa, 'HS256'), LumoAuthConfigError, 'HMAC');
    await assert.rejects(signJws({ alg: 'none' }, {}, rsa, 'none'), LumoAuthConfigError, 'none');
    await assert.rejects(signJws({ alg: 'RS256' }, {}, { ...rsa, alg: 'PS256' }, 'RS256'), LumoAuthConfigError, 'JWK alg of another algorithm');
    const pub = createPublicKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey).export({ format: 'jwk' });
    await assert.rejects(signJws({ alg: 'ES256' }, {}, pub, 'ES256'), LumoAuthConfigError, 'a public key cannot sign');
    // Verification: a key of another type is no match, not an exception.
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const token = await signJws({ alg: 'ES256' }, {}, privateKey.export({ format: 'jwk' }), 'ES256');
    assert.equal(await verifyJwsSignature(decodeJws(token), createPublicKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey).export({ format: 'jwk' }), 'ES256'), false);
});

test('decodeJws() refuses what is not a compact JWS', () => {
    for (const bad of ['', 'a.b', 'a.b.c.d', 'not base64!.e30.sig', `${base64UrlEncode('[1]')}.e30.c2ln`, `${base64UrlEncode('{"alg":"RS256"}')}.bm90IGpzb24.c2ln`]) {
        assert.equal(decodeJws(bad), undefined, bad);
    }
    assert.deepEqual(base64UrlDecode(base64UrlEncode('héllo ✓')), new TextEncoder().encode('héllo ✓'));
});
