// Private keys for the JWTs that a server signs (request objects, the
// client attestation proof). A server keeps its key as PEM or as a Node
// `KeyObject`; the shared Web Crypto signer takes a JWK or a `CryptoKey`.
// This file converts, and picks the natural algorithm of a key. The signing
// itself is `signJws()` of @lumoauth/shared.

import { createPrivateKey, KeyObject } from 'node:crypto';
import { LumoAuthConfigError, defaultJwsAlgorithm, isJwsAlgorithm, type JwsAlgorithm, type JwsPrivateKey } from '@lumoauth/shared';

/** A private key for signing: PEM (PKCS#8, SEC 1 or PKCS#1), a Node `KeyObject`, a private JWK, or a Web Crypto key. */
export type ServerSigningKey = string | KeyObject | JsonWebKey | CryptoKey;

/**
 * The key as the shared signer takes it.
 *
 * @throws {LumoAuthConfigError} for PEM that is not a private key, or a public `KeyObject`.
 */
export function toJwsPrivateKey(key: ServerSigningKey, caller: string): JwsPrivateKey {
    if (typeof key === 'string') {
        let parsed: KeyObject;
        try {
            parsed = createPrivateKey(key);
        } catch (error) {
            throw new LumoAuthConfigError(`${caller}(): the key is not a private key in PEM: ${error instanceof Error ? error.message : String(error)}`);
        }
        return parsed.export({ format: 'jwk' });
    }
    if (key instanceof KeyObject) {
        if (key.type !== 'private') {
            throw new LumoAuthConfigError(`${caller}() needs a private key, not a ${key.type} key.`);
        }
        return key.export({ format: 'jwk' });
    }
    if (typeof key !== 'object' || key === null) {
        throw new LumoAuthConfigError(`${caller}() needs a key: PEM, a KeyObject, a private JWK or a Web Crypto key.`);
    }
    return key as JwsPrivateKey;
}

/**
 * The algorithm to sign with: `alg` when given, else the key's natural one
 * (`defaultJwsAlgorithm()` of @lumoauth/shared: ES256 / ES384 / ES512 by
 * curve, PS256 for RSA).
 *
 * @throws {LumoAuthConfigError} when no algorithm follows from the key.
 */
export function signingAlgorithm(key: JwsPrivateKey, alg: JwsAlgorithm | undefined, caller: string): JwsAlgorithm {
    if (alg !== undefined) {
        if (!isJwsAlgorithm(alg)) throw new LumoAuthConfigError(`${caller}(): algorithm ${String(alg)} is not accepted.`);
        return alg;
    }
    const natural = defaultJwsAlgorithm(key);
    if (!natural) throw new LumoAuthConfigError(`${caller}(): pass alg; it does not follow from this key.`);
    return natural;
}
