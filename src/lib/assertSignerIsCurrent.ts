/**
 * The boot check of A7: the registry signs only with the key `registry_keys` names `current`. Called at boot after the
 * configuration check; on a refusal `src/index.ts` prints `signer.not_current` and exits 1.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { isExactPublicP256 } from './p256Jwk.js';
import type { DigestSigner } from './signer.js';

/** Its message is the fixed line `signer.not_current`: it never names a key. */
export class SignerNotCurrentError extends Error {
  constructor() {
    super('signer.not_current');
    this.name = 'SignerNotCurrentError';
  }
}

/**
 * Refuses unless the `current` row of `registry_keys` has the signer's `kid` and exactly its public key. A row whose
 * `public_jwk` holds anything beyond `kty`, `crv`, `x` and `y` (a private `d`) is refused too: no private key belongs
 * in the database.
 */
export async function assertSignerIsCurrent(db: PrismaClient, signer: Pick<DigestSigner, 'kid' | 'publicJwk'>): Promise<void> {
  const row = await db.registryKey.findFirst({ where: { state: 'current' } });
  if (!row || row.kid !== signer.kid || !isExactPublicP256(row.publicJwk)) throw new SignerNotCurrentError();
  const jwk = row.publicJwk as Record<string, unknown>;
  if (jwk.x !== signer.publicJwk.x || jwk.y !== signer.publicJwk.y) throw new SignerNotCurrentError();
}
