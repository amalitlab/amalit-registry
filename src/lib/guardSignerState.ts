/**
 * The sign-time check of the signer's own key (R14a, amalit-registry#21; Riana's P1-1(c), defence in depth for Ruth's F1): the boot check
 * ({@link assertSignerIsCurrent}) looks once, so a host that has not restarted after `reissue-open` would go on signing receipts and changes
 * under the exposed key. The guarded signer reads the state of its own `kid` in `registry_keys` before it signs, cached for a few seconds,
 * and signs nothing when the key is `reissue_only`, `revoked` or gone.
 *
 * `current` and `verify_only` both sign. `verify_only` is the routine rotation's grace (`registry-key-rotate`: "until a host restarts it
 * signs with the old key, whose receipts still verify"), and a refusal there would break a rotation that is not an emergency. A refusal is
 * never cached (the next call looks again); a pass is, for `ttlMs`. The cache is a freshness bound, not a window of a name or a
 * reservation, so it reads the host clock.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { SignerNotCurrentError } from './assertSignerIsCurrent.js';
import type { DigestSigner } from './signer.js';

export const SIGNER_STATE_TTL_MS = 5000;

export function guardSignerState(
  db: Pick<PrismaClient, 'registryKey'>,
  signer: DigestSigner,
  opts: { ttlMs?: number; now?: () => number } = {},
): DigestSigner {
  const ttlMs = opts.ttlMs ?? SIGNER_STATE_TTL_MS;
  const now = opts.now ?? Date.now;
  let okUntil = -Infinity;
  return Object.freeze({
    kid: signer.kid,
    publicJwk: signer.publicJwk,
    async signDigest(digest: Uint8Array): Promise<Uint8Array> {
      if (now() >= okUntil) {
        const row = await db.registryKey.findUnique({ where: { kid: signer.kid } });
        if (!row || (row.state !== 'current' && row.state !== 'verify_only')) throw new SignerNotCurrentError();
        okUntil = now() + ttlMs;
      }
      return signer.signDigest(digest);
    },
  });
}
