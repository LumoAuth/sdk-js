// ─── Compact JWS on Web Crypto ────────────────────────────────────────
//
// The one JWS implementation of the SDK for the OAuth calls that sign or
// verify a JWT: signed request objects (JAR, RFC 9101), signed authorization
// responses (JARM) and the client attestation proof of possession. It uses
// the Web Crypto API (`crypto.subtle`), so it runs unchanged in browsers,
// Node.js 19+ and edge runtimes. Asymmetric algorithms only: no `none`, no
// HMAC. (The node:crypto signers of @lumoauth/agent are a separate,
// Node-only surface for agents.)

import { LumoAuthConfigError } from '../errors';
import { keySizeAccepted } from './key-set';

/** The JWS algorithms LumoAuth accepts and signs with (RS, PS, ES with 256, 384, 512). */
export type JwsAlgorithm = 'RS256' | 'RS384' | 'RS512' | 'PS256' | 'PS384' | 'PS512' | 'ES256' | 'ES384' | 'ES512';

/** Every {@link JwsAlgorithm}. */
export const JWS_ALGORITHMS: readonly JwsAlgorithm[] = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512'];

/**
 * A private signing key: a Web Crypto key, a private JWK (for example
 * `keyObject.export({ format: 'jwk' })`), or PKCS#8 PEM text
 * (`-----BEGIN PRIVATE KEY-----`, as `openssl genpkey` writes it).
 */
export type JwsPrivateKey = CryptoKey | JsonWebKey | string;

/** A decoded compact JWS. Nothing in it is verified yet. */
export interface JwsParts {
    header: Record<string, unknown>;
    payload: Record<string, unknown>;
    /** `<header>.<payload>`, the signed bytes. */
    signingInput: string;
    signature: Uint8Array;
}

const CURVES: Record<string, string> = { ES256: 'P-256', ES384: 'P-384', ES512: 'P-521' };
const PUBLIC_MEMBERS = ['kty', 'crv', 'x', 'y', 'n', 'e'] as const;
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi'] as const;

/** `true` for one of {@link JWS_ALGORITHMS}. */
export function isJwsAlgorithm(alg: unknown): alg is JwsAlgorithm {
    return typeof alg === 'string' && (JWS_ALGORITHMS as readonly string[]).includes(alg);
}

function subtle(): SubtleCrypto {
    const s = (globalThis as { crypto?: Crypto }).crypto?.subtle;
    if (!s) {
        throw new LumoAuthConfigError('This call needs the Web Crypto API (crypto.subtle): a browser on https, Node.js 19 or later, or an edge runtime.');
    }
    return s;
}

const hashOf = (alg: JwsAlgorithm): string => `SHA-${alg.slice(2)}`;

function importAlgorithm(alg: JwsAlgorithm): RsaHashedImportParams | EcKeyImportParams {
    if (alg.startsWith('RS')) return { name: 'RSASSA-PKCS1-v1_5', hash: hashOf(alg) };
    if (alg.startsWith('PS')) return { name: 'RSA-PSS', hash: hashOf(alg) };
    return { name: 'ECDSA', namedCurve: CURVES[alg] };
}

function signatureAlgorithm(alg: JwsAlgorithm): AlgorithmIdentifier | RsaPssParams | EcdsaParams {
    if (alg.startsWith('RS')) return { name: 'RSASSA-PKCS1-v1_5' };
    // RFC 7518 §3.5: the salt is as long as the hash.
    if (alg.startsWith('PS')) return { name: 'RSA-PSS', saltLength: Number(alg.slice(2)) / 8 };
    // ECDSA in Web Crypto is r || s (IEEE P1363), the JWS form.
    return { name: 'ECDSA', hash: hashOf(alg) };
}

/** Why a JWK does not fit `alg`, or `undefined`. */
function jwkMismatch(jwk: JsonWebKey, alg: JwsAlgorithm): string | undefined {
    if (alg.startsWith('ES')) {
        if (jwk.kty !== 'EC' || jwk.crv !== CURVES[alg]) return `${alg} needs an EC ${CURVES[alg]} key`;
    } else if (jwk.kty !== 'RSA') {
        return `${alg} needs an RSA key`;
    }
    if (typeof jwk.alg === 'string' && jwk.alg !== alg) return `the key is for ${jwk.alg}`;
    return undefined;
}

function pick(jwk: JsonWebKey, members: readonly string[]): JsonWebKey {
    const out: Record<string, unknown> = {};
    for (const m of members) {
        const v = (jwk as Record<string, unknown>)[m];
        if (v !== undefined) out[m] = v;
    }
    return out as JsonWebKey;
}

// ─── PKCS#8 PEM ───────────────────────────────────────────────────────

const PKCS8_PEM = /^-----BEGIN PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----\s*$/;

/** The DER bytes of PKCS#8 PEM. @throws {LumoAuthConfigError} for another PEM form. */
function pkcs8Der(pem: string): Uint8Array {
    const match = PKCS8_PEM.exec(pem.trim());
    if (!match) {
        throw new LumoAuthConfigError(
            'The key must be PKCS#8 PEM (-----BEGIN PRIVATE KEY-----) or a JWK. Convert another PEM form with: openssl pkcs8 -topk8 -nocrypt -in key.pem',
        );
    }
    const binary = atob(match[1].replace(/\s+/g, ''));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

function hasBytes(haystack: Uint8Array, needle: number[]): boolean {
    outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
        for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
        return true;
    }
    return false;
}

/** The natural algorithm of a PKCS#8 key, from the OIDs in its AlgorithmIdentifier. */
function pkcs8Algorithm(der: Uint8Array): JwsAlgorithm | undefined {
    if (hasBytes(der, [0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07])) return 'ES256'; // prime256v1
    if (hasBytes(der, [0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22])) return 'ES384'; // secp384r1
    if (hasBytes(der, [0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x23])) return 'ES512'; // secp521r1
    if (hasBytes(der, [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01])) return 'PS256'; // rsaEncryption
    return undefined;
}

/** Imported PEM keys, so that a signer does not parse the same key for every request. */
const importedPem = new Map<string, Promise<CryptoKey>>();

function importPem(pem: string, alg: JwsAlgorithm, extractable: boolean): Promise<CryptoKey> {
    const cacheKey = `${alg}|${extractable}|${pem}`;
    let key = importedPem.get(cacheKey);
    if (!key) {
        const der = pkcs8Der(pem);
        key = subtle()
            .importKey('pkcs8', new Uint8Array(der), importAlgorithm(alg), extractable, ['sign'])
            .catch((error: unknown) => {
                importedPem.delete(cacheKey);
                throw new LumoAuthConfigError(`The PEM key cannot be used for ${alg}: ${error instanceof Error ? error.message : String(error)}`);
            });
        if (importedPem.size >= 32) importedPem.delete(importedPem.keys().next().value as string);
        importedPem.set(cacheKey, key);
    }
    return key;
}

function isCryptoKey(key: unknown): key is CryptoKey {
    if (typeof CryptoKey !== 'undefined' && key instanceof CryptoKey) return true;
    return typeof key === 'object' && key !== null && 'algorithm' in key && 'usages' in key && 'type' in key && !('kty' in key);
}

/** Why a Web Crypto key cannot sign with `alg`, or `undefined`. */
function cryptoKeyMismatch(key: CryptoKey, alg: JwsAlgorithm): string | undefined {
    if (key.type !== 'private' || !key.usages.includes('sign')) return 'the key cannot sign (it must be a private key with the "sign" usage)';
    const expected = importAlgorithm(alg);
    const algorithm = key.algorithm as { name?: string; hash?: { name?: string }; namedCurve?: string };
    if (algorithm.name !== expected.name) return `${alg} needs a ${expected.name} key, not ${algorithm.name}`;
    if ('hash' in expected && algorithm.hash?.name !== expected.hash) return `${alg} needs a key for ${String(expected.hash)}`;
    if ('namedCurve' in expected && algorithm.namedCurve !== expected.namedCurve) return `${alg} needs a ${expected.namedCurve} key`;
    return undefined;
}

/**
 * The natural algorithm of a private key: the JWK's own `alg`, else
 * ES256 / ES384 / ES512 by curve, PS256 for RSA (FAPI 2 allows PS256 and
 * ES256, not RS256); for a Web Crypto key, its algorithm and hash.
 * `undefined` when none follows.
 */
export function defaultJwsAlgorithm(key: JwsPrivateKey): JwsAlgorithm | undefined {
    const byCurve: Record<string, JwsAlgorithm> = { 'P-256': 'ES256', 'P-384': 'ES384', 'P-521': 'ES512' };
    if (typeof key === 'string') {
        try {
            return pkcs8Algorithm(pkcs8Der(key));
        } catch {
            return undefined;
        }
    }
    if (isCryptoKey(key)) {
        const algorithm = key.algorithm as { name?: string; namedCurve?: string; hash?: { name?: string } };
        const bits = algorithm.hash?.name?.replace('SHA-', '');
        if (algorithm.name === 'ECDSA' && algorithm.namedCurve) return byCurve[algorithm.namedCurve];
        if (algorithm.name === 'RSA-PSS' && isJwsAlgorithm(`PS${bits}`)) return `PS${bits}` as JwsAlgorithm;
        if (algorithm.name === 'RSASSA-PKCS1-v1_5' && isJwsAlgorithm(`RS${bits}`)) return `RS${bits}` as JwsAlgorithm;
        return undefined;
    }
    const jwk = key as JsonWebKey;
    if (isJwsAlgorithm(jwk?.alg)) return jwk.alg;
    if (jwk?.kty === 'EC' && jwk.crv) return byCurve[jwk.crv];
    if (jwk?.kty === 'RSA') return 'PS256';
    return undefined;
}

// ─── Base64url ────────────────────────────────────────────────────────

/** Base64url without padding (RFC 7515 §2) of bytes, or of a string's UTF-8 bytes. */
export function base64UrlEncode(input: Uint8Array | string): string {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The bytes of a base64url string. @throws {TypeError} for other characters. */
export function base64UrlDecode(input: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]*$/.test(input)) throw new TypeError('not base64url');
    const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

/** A random identifier (base64url of `bytes` random bytes), for `jti`. */
export function randomJwtId(bytes = 24): string {
    return base64UrlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

// ─── Sign and verify ──────────────────────────────────────────────────

/**
 * Sign a compact JWS. The header's `alg` is set to `alg`.
 *
 * @throws {LumoAuthConfigError} for another algorithm than {@link JWS_ALGORITHMS},
 *   a public key, or a key that does not fit `alg` (key type, curve, the
 *   JWK's own `alg`, a Web Crypto key's algorithm).
 */
export async function signJws(
    header: Record<string, unknown>,
    payload: Record<string, unknown>,
    key: JwsPrivateKey,
    alg: JwsAlgorithm,
): Promise<string> {
    if (!isJwsAlgorithm(alg)) {
        throw new LumoAuthConfigError(`JWS algorithm ${String(alg)} is not accepted; use one of ${JWS_ALGORITHMS.join(', ')}.`);
    }
    let cryptoKey: CryptoKey;
    if (typeof key === 'string') {
        const natural = pkcs8Algorithm(pkcs8Der(key));
        if (natural && natural.slice(0, 2) !== alg.slice(0, 2) && !(natural === 'PS256' && alg.startsWith('RS'))) {
            throw new LumoAuthConfigError(`The signing key does not fit ${alg}: it is a key for ${natural.startsWith('ES') ? natural : 'RS/PS'} algorithms.`);
        }
        if (natural?.startsWith('ES') && natural !== alg) {
            throw new LumoAuthConfigError(`The signing key does not fit ${alg}: it signs with ${natural}.`);
        }
        cryptoKey = await importPem(key, alg, false);
    } else if (isCryptoKey(key)) {
        const mismatch = cryptoKeyMismatch(key, alg);
        if (mismatch) throw new LumoAuthConfigError(`The signing key does not fit ${alg}: ${mismatch}.`);
        cryptoKey = key;
    } else {
        if (typeof key !== 'object' || key === null || typeof (key as JsonWebKey).d !== 'string') {
            throw new LumoAuthConfigError('Signing needs a private key: a Web Crypto key, or a JWK with its private members.');
        }
        const mismatch = jwkMismatch(key, alg);
        if (mismatch) throw new LumoAuthConfigError(`The signing key does not fit ${alg}: ${mismatch}.`);
        try {
            cryptoKey = await subtle().importKey('jwk', pick(key, [...PUBLIC_MEMBERS, ...PRIVATE_MEMBERS]), importAlgorithm(alg), false, ['sign']);
        } catch (error) {
            if (error instanceof LumoAuthConfigError) throw error;
            throw new LumoAuthConfigError(`The signing key cannot be used for ${alg}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    const signingInput = `${base64UrlEncode(JSON.stringify({ ...header, alg }))}.${base64UrlEncode(JSON.stringify(payload))}`;
    const signature = new Uint8Array(await subtle().sign(signatureAlgorithm(alg), cryptoKey, new TextEncoder().encode(signingInput)));
    return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * The public JWK of a private key (members `kty`, `crv`, `x`, `y`, `n`, `e`
 * only). A Web Crypto private key must be extractable; pass the key pair
 * otherwise.
 *
 * @throws {LumoAuthConfigError} when the public key cannot be derived.
 */
export async function publicJwkOf(key: JwsPrivateKey | CryptoKeyPair, alg?: JwsAlgorithm): Promise<JsonWebKey> {
    if (typeof key === 'object' && key !== null && 'publicKey' in key && 'privateKey' in key) {
        return pick(await subtle().exportKey('jwk', (key as CryptoKeyPair).publicKey), PUBLIC_MEMBERS);
    }
    if (typeof key === 'string') {
        const algorithm = alg ?? defaultJwsAlgorithm(key);
        if (!algorithm) throw new LumoAuthConfigError('The algorithm of the PEM key is not known; pass alg.');
        return pick(await subtle().exportKey('jwk', await importPem(key, algorithm, true)), PUBLIC_MEMBERS);
    }
    if (isCryptoKey(key)) {
        if (!key.extractable) {
            throw new LumoAuthConfigError('The public key of a non-extractable Web Crypto key cannot be read; pass the key pair ({ privateKey, publicKey }).');
        }
        return pick(await subtle().exportKey('jwk', key), PUBLIC_MEMBERS);
    }
    if (typeof key !== 'object' || key === null || typeof key.kty !== 'string') {
        throw new LumoAuthConfigError('A key is needed: PKCS#8 PEM, a JWK or a Web Crypto key.');
    }
    return pick(key, PUBLIC_MEMBERS);
}

/** The RFC 7638 thumbprint (SHA-256, base64url) of a public JWK: the `cnf.jkt` of a DPoP-bound token. */
export async function jwkThumbprint(jwk: JsonWebKey): Promise<string> {
    const members =
        jwk.kty === 'EC' ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }
        : jwk.kty === 'RSA' ? { e: jwk.e, kty: jwk.kty, n: jwk.n }
        : { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
    const digest = await subtle().digest('SHA-256', new TextEncoder().encode(JSON.stringify(members)));
    return base64UrlEncode(new Uint8Array(digest));
}

/**
 * Decode a compact JWS without verifying it. `undefined` when it is not
 * three base64url parts with a JSON object as header and payload and a
 * signature.
 */
export function decodeJws(token: string): JwsParts | undefined {
    if (typeof token !== 'string') return undefined;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[2] === '') return undefined;
    try {
        const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0])));
        const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
        const isObject = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);
        if (!isObject(header) || !isObject(payload)) return undefined;
        return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: base64UrlDecode(parts[2]) };
    } catch {
        return undefined;
    }
}

/**
 * Check the signature of a decoded JWS with a public JWK and `alg`.
 * `false` for a wrong signature, and for a key that does not fit `alg`
 * (type, curve or its own `alg`) or is an RSA key outside 2048 to 8192 bits;
 * private members of the JWK are ignored.
 */
export async function verifyJwsSignature(parts: JwsParts, jwk: JsonWebKey, alg: JwsAlgorithm): Promise<boolean> {
    if (!isJwsAlgorithm(alg) || typeof jwk !== 'object' || jwk === null || jwkMismatch(jwk, alg) || !keySizeAccepted(jwk)) return false;
    let key: CryptoKey;
    try {
        key = await subtle().importKey('jwk', pick(jwk, PUBLIC_MEMBERS), importAlgorithm(alg), false, ['verify']);
    } catch {
        return false;
    }
    try {
        return await subtle().verify(signatureAlgorithm(alg), key, new Uint8Array(parts.signature), new TextEncoder().encode(parts.signingInput));
    } catch {
        return false;
    }
}
