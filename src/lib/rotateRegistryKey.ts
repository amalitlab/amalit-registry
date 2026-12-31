/**
 * Routine rotation (A7, `pnpm admin:registry-key-rotate`): a `verify_only` key becomes `current`, and the old `current`
 * key becomes `verify_only` and stays published for good. In one transaction, the old key first:
 * `registry_keys_one_current` allows one `current` row at any moment (settled at the gate of #4). Writes one
 * `operator_events` row in that transaction.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { OperatorError } from './operatorError.js';
import { recordOperatorEvent } from './recordOperatorEvent.js';

/**
 * Refuses an unknown kid with `BAD_REQUEST`, and with `NOT_PERMITTED` a kid that is not `verify_only` (the current key,
 * a `revoked` one, a `reissue_only` one). Returns the kid made current and the kid it retired, if there was one.
 */
export async function rotateRegistryKey(db: PrismaClient, input: { kid: string; actor: string }): Promise<{ kid: string; retired: string | null }> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`LOCK TABLE registry_keys IN SHARE ROW EXCLUSIVE MODE`;
    // R14a: a key operation beside a running reissue could demote or promote the run's keys (Riana's P3-3).
    if ((await tx.reissueRun.count()) > 0) throw new OperatorError('reissue-running');
    const next = await tx.registryKey.findUnique({ where: { kid: input.kid } });
    if (!next) throw new RegistryError('BAD_REQUEST');
    if (next.state !== 'verify_only') throw new RegistryError('NOT_PERMITTED');
    const old = await tx.registryKey.findFirst({ where: { state: 'current' } });
    if (old) await tx.registryKey.update({ where: { kid: old.kid }, data: { state: 'verify_only' } });
    await tx.registryKey.update({ where: { kid: next.kid }, data: { state: 'current' } });
    const retired = old?.kid ?? null;
    await recordOperatorEvent(tx, { actor: input.actor, action: 'registry-key-rotate', targetKind: 'registry_key', target: next.kid, detail: { retired } });
    return { kid: next.kid, retired };
  });
}
