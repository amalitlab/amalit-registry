/** What a signer is handed (U12): a SHA-256 digest, exactly 32 bytes. Its own file so both signers import it without a cycle. */
import { RegistryError } from './errors.js';

export const DIGEST_BYTES = 32;

/** Throws unless `digest` is exactly 32 bytes: a signer is never handed anything that could be a token's text. */
export function assertDigest(digest: unknown): asserts digest is Uint8Array {
  if (!(digest instanceof Uint8Array) || digest.length !== DIGEST_BYTES) throw new RegistryError('INTERNAL');
}
