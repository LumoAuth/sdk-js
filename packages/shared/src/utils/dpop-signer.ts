// ─── DPoP proof signer on Web Crypto ──────────────────────────────────
//
// A `DpopProofProvider` (RFC 9449) that signs with the Web Crypto API, so it
// runs in Node.js 19+, browsers and edge runtimes (Next.js middleware). The
// web helpers of @lumoauth/express and @lumoauth/nextjs use it for a FAPI 2
// sign-in. @lumoauth/agent keeps its node:crypto `DpopProofSigner` for
// agents; both produce the same proofs.

import { LumoAuthConfigError } from '../errors';
import { dpopHtu, type DpopProofProvider, type DpopProofRequest } from './dpop';
import {
    base64UrlEncode,
    defaultJwsAlgorithm,
    isJwsAlgorithm,
    jwkThumbprint,
    publicJwkOf,
    randomJwtId,
    signJws,
    type JwsAlgorithm,
    type JwsPrivateKey,
} from './jose';

/** Options of {@link WebCryptoDpopSigner.create}. */
export interface WebCryptoDpopSignerOptions {
    /** ES256–ES512, RS256–RS512 or PS256–PS512. Default: ES256/ES384/ES512 by curve, PS256 for RSA. */
    alg?: JwsAlgorithm;
}

/**
 * Signs DPoP proofs with one key: header `typ: dpop+jwt`, `alg` and the
 * public `jwk`; claims `jti`, `htm`, `htu` (without query and fragment),
 * `iat`, `ath` with an access token, and `nonce` (the one given, else the
 * latest that the server sent to that origin).
 *
 * Tokens issued with a proof are bound to the key (`cnf.jkt` =
 * {@link thumbprint}). Keep the key for as long as the sessions that hold
 * such tokens: load it from your secret store rather than generating one at
 * start-up, or every running instance has another key.
 */
export class WebCryptoDpopSigner implements DpopProofProvider {
    private readonly nonces = new Map<string, string>();

    private constructor(
        private readonly key: JwsPrivateKey,
        /** The proof algorithm. */
        readonly algorithm: JwsAlgorithm,
        /** The public key, as the proof header carries it. */
        readonly jwk: JsonWebKey,
        /** RFC 7638 thumbprint of `jwk`: the `cnf.jkt` of bound tokens. */
        readonly thumbprint: string,
    ) {}

    /**
     * A signer for a private key: PKCS#8 PEM, a private JWK, or a Web Crypto
     * key pair (a non-extractable private key needs its pair).
     *
     * @throws {LumoAuthConfigError} for a public key, or a key without a known algorithm.
     */
    static async create(key: JwsPrivateKey | CryptoKeyPair, options: WebCryptoDpopSignerOptions = {}): Promise<WebCryptoDpopSigner> {
        const isPair = typeof key === 'object' && key !== null && 'privateKey' in key && 'publicKey' in key;
        const privateKey = isPair ? (key as CryptoKeyPair).privateKey : (key as JwsPrivateKey);
        if (!isPair && typeof key === 'object' && key !== null && 'kty' in key && typeof (key as JsonWebKey).d !== 'string') {
            throw new LumoAuthConfigError('A DPoP signer needs a private key, not a public JWK.');
        }
        const alg = options.alg ?? defaultJwsAlgorithm(privateKey);
        if (!alg || !isJwsAlgorithm(alg)) {
            throw new LumoAuthConfigError('The DPoP key has no known algorithm; pass alg (ES256, PS256, …).');
        }
        const jwk = await publicJwkOf(isPair ? (key as CryptoKeyPair) : privateKey, alg);
        // Sign once now: a key that does not fit the algorithm fails here, not at the first request.
        await signJws({ typ: 'dpop+jwt' }, {}, privateKey, alg);
        return new WebCryptoDpopSigner(privateKey, alg, jwk, await jwkThumbprint(jwk));
    }

    /** One proof for a request. */
    async createProof(input: DpopProofRequest): Promise<string> {
        const claims: Record<string, unknown> = {
            jti: randomJwtId(),
            htm: input.method.toUpperCase(),
            htu: dpopHtu(input.url),
            iat: Math.floor(Date.now() / 1000),
        };
        if (input.accessToken) {
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.accessToken));
            claims.ath = base64UrlEncode(new Uint8Array(digest));
        }
        const nonce = input.nonce ?? this.nonces.get(new URL(input.url).origin);
        if (nonce) claims.nonce = nonce;
        return signJws({ typ: 'dpop+jwt', jwk: this.jwk }, claims, this.key, this.algorithm);
    }

    /** Remember the latest server nonce for the origin of `url`. */
    setNonce(url: string, nonce: string): void {
        this.nonces.set(new URL(url).origin, nonce);
    }
}
