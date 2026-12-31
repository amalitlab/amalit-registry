/**
 * Adds a registry key (A7, `pnpm admin:registry-key-add`). The first key is `current`; any later one is `verify_only`:
 * published ahead, signing nothing until `rotateRegistryKey` makes it current. Writes one `operator_events` row in
 * the same transaction (`targetKind: 'registry_key'`, `target: <kid>`).
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { OperatorError } from './operatorError.js';
import { isExactPublicP256, kidOf, publicP256Of } from './p256Jwk.js';
import { recordOperatorEvent } from './recordOperatorEvent.js';

/** Refuses with `BAD_REQUEST` a JWK that is not exactly a P-256 public key, and a key the table already holds. */
export async function addRegistryKey(db: PrismaClient, input: { publicJwk: unknown; actor: string }): Promise<{ kid: string; state: 'current' | 'verify_only' }> {
  if (!isExactPublicP256(input.publicJwk)) throw new RegistryError('BAD_REQUEST');
  const publicJwk = publicP256Of(input.publicJwk)!;
  const kid = await kidOf(publicJwk);
  return db.$transaction(async (tx) => {
    // One writer at a time: two first keys added at once must not both become current.
    await tx.$executeRaw`LOCK TABLE registry_keys IN SHARE ROW EXCLUSIVE MODE`;
    // R14a: a key operation beside a running reissue could demote or promote the run's keys (Riana's P3-3).
    if ((await tx.reissueRun.count()) > 0) throw new OperatorError('reissue-running');
    if (await tx.registryKey.findUnique({ where: { kid } })) throw new RegistryError('BAD_REQUEST');
    const state = (await tx.registryKey.count()) === 0 ? 'current' : 'verify_only';
    await tx.registryKey.create({ data: { kid, publicJwk: { ...publicJwk }, state } });
    await recordOperatorEvent(tx, { actor: input.actor, action: 'registry-key-add', targetKind: 'registry_key', target: kid, detail: { state } });
    return { kid, state };
  });
}
