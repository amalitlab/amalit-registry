/**
 * The signer the host serves with (R14a; Baloo's P2): the boot check of A7 and then the sign-time guard, in one function so a test can pin both and
 * `src/index.ts` cannot drop the guard without a test failing. Refuses with {@link SignerNotCurrentError} unless the signer is the `current` key; the
 * signer it returns signs nothing once its key is `reissue_only` or `revoked` (see {@link guardSignerState}).
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { assertSignerIsCurrent } from './assertSignerIsCurrent.js';
import { guardSignerState } from './guardSignerState.js';
import type { DigestSigner } from './signer.js';

/** `opts` is for tests: the guard's cache of a pass (default a few seconds). */
export async function bootSigner(db: PrismaClient, signer: DigestSigner, opts: { ttlMs?: number } = {}): Promise<DigestSigner> {
  await assertSignerIsCurrent(db, signer);
  return guardSignerState(db, signer, opts);
}
