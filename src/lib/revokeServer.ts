/**
 * `revokeServer`, from `joined` or `suspended` only, in ONE transaction: the server and all its keys become `revoked`, every open
 * suspension this server set is closed (`lifted_at = now()`), and `refreshIdentityState` runs for each of those ids. An id that
 * another server suspended or the operator blocked stays blocked.
 *
 * Lock order (amalit-registry#5 gate, point 1): the server row (the conditional update), then EVERY affected identity row in id
 * order, then each refresh (identity row, then the feed row). A refresh that took the feed lock before the next identity row would
 * deadlock against another transaction that holds that row and waits for the feed. The caller raises the transaction timeout:
 * Prisma's default is 5 seconds, and a server can hold many suspensions.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { lockIdentities, refreshIdentityState } from './refreshIdentityState.js';
import { stateOfServer } from './serverInput.js';

export async function revokeServer(tx: Prisma.TransactionClient, id: string): Promise<void> {
  const changed = await tx.$executeRaw`UPDATE servers SET state = 'revoked', revoked_at = now() WHERE id = ${id} AND state IN ('joined', 'suspended')`;
  if (changed !== 1) {
    await stateOfServer(tx, id);
    throw new OperatorError('server-not-revocable');
  }
  await tx.$executeRaw`UPDATE server_keys SET state = 'revoked', revoked_at = now() WHERE server_id = ${id} AND state <> 'revoked'`;

  const closed = await tx.$queryRaw<{ identity_id: string }[]>`UPDATE identity_suspensions SET lifted_at = now() WHERE server_id = ${id} AND lifted_at IS NULL RETURNING identity_id`;
  const ids = [...new Set(closed.map((r) => r.identity_id))].sort();
  await lockIdentities(tx, ids); // every affected row, in id order, before any refresh can take the feed lock
  for (const identityId of ids) await refreshIdentityState(tx, identityId);
}
