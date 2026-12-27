/**
 * The registry's signer (U12, B7, A7). The registry signs with ECDSA P-256 (ES256): it hashes what it signs itself and
 * hands the signer a 32-byte SHA-256 digest, so the key service sees digests only. In production the key lives in a
 * KMS and never leaves it (`signerKms.ts`); the software signer is for development and tests, and production refuses
 * it (`src/config.ts`).
 */
import { p256 } from '@noble/curves/nist.js';
import type { Config } from '../config.js';
import { assertDigest } from './digest.js';
import { RegistryError } from './errors.js';
import { kidOf, privateP256Of, type PublicP256Jwk } from './p256Jwk.js';
import { createKmsSigner } from './signerKms.js';

export { createKmsSigner } from './signerKms.js';

export interface DigestSigner {
  /** The RFC 7638 thumbprint of the public key. */
  readonly kid: string;
  /** P-256, public half only: `{ kty, crv, x, y }`. */
  readonly publicJwk: PublicP256Jwk;
  /** Signs a SHA-256 digest. `digest` must be exactly 32 bytes; anything else throws. Returns the 64-byte R||S signature. */
  signDigest(digest: Uint8Array): Promise<Uint8Array>;
}

export { assertDigest, DIGEST_BYTES } from './digest.js';

/**
 * A signer that holds a P-256 private key in the process: for development and tests only. Its `d` must be a valid
 * scalar that gives the JWK's `x` and `y`. (Async, unlike the issue's sketch: the kid is jose's thumbprint, which is.)
 */
export async function createSoftwareSigner(privateJwk: unknown): Promise<DigestSigner> {
  const key = privateP256Of(privateJwk);
  if (!key) throw new RegistryError('INTERNAL');
  const { secret, publicJwk } = key;
  return Object.freeze({
    kid: await kidOf(publicJwk),
    publicJwk: Object.freeze(publicJwk),
    async signDigest(digest: Uint8Array): Promise<Uint8Array> {
      assertDigest(digest);
      // `prehash: false`: the digest is signed as it is, not hashed again. `lowS`: one form per signature.
      return p256.sign(digest, secret, { prehash: false, lowS: true });
    },
  });
}

/** The signer the configuration names. */
export function createSigner(config: Pick<Config, 'signer'>): Promise<DigestSigner> {
  const s = config.signer;
  return s.kind === 'kms' ? createKmsSigner({ kmsKeyId: s.kmsKeyId }) : createSoftwareSigner(s.privateJwk);
}
