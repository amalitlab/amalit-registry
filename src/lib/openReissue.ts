/**
 * `openReissue` (R14a, amalit-registry#21; plan R14 step 1): the registry opens a reissue after its signing key was exposed.
 * ONE transaction, in this order, so the one-`current`-key index (`registry_keys_one_current`) holds at every step:
 *
 *  1. `LOCK TABLE registry_keys`, as the other key operations do, so no key script runs beside it;
 *  2. refusals, each an {@link OperatorError} with one fixed reason: a run exists (`reissue-already-open`); a key is already in
 *     `reissue_only` (`reissue-key-left`, a leftover of another run); the new kid is in the table in ANY state (`key-known`: a key added
 *     ahead under the old access is never promoted, Ruth's F1(3), Riana's P1-1(b)); there is no `current` key (`no-current-key`);
 *  3. the old `current` key becomes `reissue_only`, then the new key is inserted as `current`;
 *  4. the run row, with the KMS-ENCRYPTED digest key ({@link DigestKeyVault}); the plain key was made outside this transaction;
 *  5. every `pending` name is released (Riana's P2-3). A pending name was confirmed, and its receipt sealed, under the old key, and the
 *     seal cannot be opened without its token, so none is kept: a claim that confirmed before the open and commits after it would hand
 *     its server a `reissue_only` receipt for a name that is then `active`. Its commit now answers `RESERVATION_NOT_FOUND` and the
 *     server's claim fails and is retried, under the new key.
 *
 * It signs nothing and calls no KMS: the new key's public half and the encrypted data key come from the script. The push of the no-op
 * token that tells the servers about the new key is the push job's (`reissue_told`), not written here.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';

export interface OpenReissueInput {
  newKid: string;
  newPublicJwk: Record<string, unknown>;
  /** The data key of the notes' digests, ENCRYPTED by the KMS. Never the plain key. */
  encryptedDigestKey: Uint8Array;
}

export async function openReissue(tx: Prisma.TransactionClient, input: OpenReissueInput): Promise<{ oldKid: string; released: number }> {
  await tx.$executeRaw`LOCK TABLE registry_keys IN SHARE ROW EXCLUSIVE MODE`;
  if ((await tx.reissueRun.count()) > 0) throw new OperatorError('reissue-already-open');
  if ((await tx.registryKey.count({ where: { state: 'reissue_only' } })) > 0) throw new OperatorError('reissue-key-left');
  if (await tx.registryKey.findUnique({ where: { kid: input.newKid } })) throw new OperatorError('key-known');
  const old = await tx.registryKey.findFirst({ where: { state: 'current' } });
  if (!old) throw new OperatorError('no-current-key');

  await tx.registryKey.update({ where: { kid: old.kid }, data: { state: 'reissue_only' } });
  await tx.registryKey.create({ data: { kid: input.newKid, publicJwk: input.newPublicJwk as Prisma.InputJsonObject, state: 'current' } });
  await tx.reissueRun.create({ data: { oldKid: old.kid, newKid: input.newKid, digestKey: Buffer.from(input.encryptedDigestKey) } });
  const released = await tx.$executeRaw`DELETE FROM handles WHERE state = 'pending'`;
  // Wakes the push holder at commit: every joined server is to be told of the new key by one no-op token (the push job's, `reissue_told`).
  await tx.$executeRaw`SELECT pg_notify('amalit_changes', '')`;
  return { oldKid: old.kid, released };
}
