import { WebCryptoDpopSigner, type ClientAuthentication, type DpopProofProvider, type RequestObjectSigningOptions } from '@lumoauth/shared';
import type { LumoAuthNextConfig } from './config';

/**
 * How the application authenticates: `clientAuth` (a private key from the
 * environment, or the app's own), else its client secret, else `client_id`
 * only (a public client). One rule for the push, the code exchange, the
 * refresh and the revocation.
 */
export function clientAuthOf(cfg: LumoAuthNextConfig): ClientAuthentication {
    if (cfg.clientAuth) return cfg.clientAuth;
    return cfg.clientSecret ? { method: 'client_secret_post', clientSecret: cfg.clientSecret } : { method: 'none' };
}

/** The credential option of the code exchange, the refresh and the revocation. */
export function credentialOf(cfg: LumoAuthNextConfig): { clientAuth: ClientAuthentication } | { clientSecret?: string } {
    return cfg.clientAuth ? { clientAuth: cfg.clientAuth } : { clientSecret: cfg.clientSecret };
}

/** The key that signs request objects, when `requestObject` is on. */
export function requestObjectSigningOf(cfg: LumoAuthNextConfig): RequestObjectSigningOptions | undefined {
    if (!cfg.requestObject) return undefined;
    const auth = cfg.clientAuth;
    if (auth?.method === 'private_key_jwt' && 'privateKey' in auth) return { key: auth.privateKey, kid: auth.kid, alg: auth.alg };
    return cfg.clientPrivateKey !== undefined ? { key: cfg.clientPrivateKey, kid: cfg.clientKeyId } : undefined;
}

/** One signer per key, for every request of the process (the key is imported once). */
const signers = new Map<unknown, Promise<WebCryptoDpopSigner>>();

/** The DPoP signer of a config: `dpop`, or one for `dpopPrivateKey`; `undefined` without DPoP. */
export async function dpopOf(cfg: LumoAuthNextConfig): Promise<DpopProofProvider | undefined> {
    if (cfg.dpop) return cfg.dpop;
    const key = cfg.dpopPrivateKey;
    if (key === undefined) return undefined;
    // A Web Crypto key has no JSON form (it is `{}` for every key): the object
    // itself is its cache key. A JWK is one by its members.
    const cacheKey = typeof key === 'string' || !('kty' in key) ? key : JSON.stringify(key);
    let signer = signers.get(cacheKey);
    if (!signer) {
        signer = WebCryptoDpopSigner.create(key);
        signer.catch(() => signers.delete(cacheKey));
        signers.set(cacheKey, signer);
    }
    return signer;
}
