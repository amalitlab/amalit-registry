/**
 * `revokeServer`, from `joined` or `suspended` only, in ONE transaction: the server and all its keys become `revoked`, every open
 * suspension this server set is closed (`lifted_at = now()`), and `refreshIdentityState` runs for each of those ids. An id that
 * another server suspended or the operator blocked stays blocked.
 *
 * Lock order, the one order everywhere (amalit-registry#5 gate point 1, #37): the server row (the conditional update), then
 * EVERY affected identity row in id order, then the suspension rows, then each refresh (the identity row again, then the feed
 * row). The identities are locked before the suspensions are closed, as a lifter does (identity, then its suspension row). A
 * refresh that took the feed lock before the next identity row would deadlock against another transaction that holds that row
 * and waits for the feed. The caller raises the transaction timeout:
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

  // The identities of the open suspensions are locked BEFORE the suspension rows are written, so a lifter (R3b, R8a) that
  // locks the identity and then updates its suspension row meets this transaction in the same order (no deadlock).
  const open = await tx.$queryRaw<{ identity_id: string }[]>`SELECT identity_id FROM identity_suspensions WHERE server_id = ${id} AND lifted_at IS NULL`;
  const ids = [...new Set(open.map((r) => r.identity_id))].sort();
  await lockIdentities(tx, ids); // every affected row, in id order, before any refresh can take the feed lock
  // RETURNING: a suspension this server wrote after the SELECT above is closed too, so its identity is locked and refreshed as well
  // (no id is left suspended with no open suspension). THE LATE PATH RELIES ON R8a (amalit-registry#13): its writer of a suspension
  // must lock the server's row and check again that the server is `joined`, which this transaction's update of the server row
  // conflicts with, so that a revoked server writes none and the path is never taken. Until R8a exists no writer exists either.
  // If the path is taken, the extra identity is locked after the suspension rows are updated, the opposite of a lifter's order
  // (identity, then its suspension row): that can deadlock, and Postgres aborts one transaction, which leaves nothing stale.
  const closed = await tx.$queryRaw<{ identity_id: string }[]>`UPDATE identity_suspensions SET lifted_at = now() WHERE server_id = ${id} AND lifted_at IS NULL RETURNING identity_id`;
  const all = [...new Set([...ids, ...closed.map((r) => r.identity_id)])].sort();
  if (all.length !== ids.length) await lockIdentities(tx, all);
  for (const identityId of all) await refreshIdentityState(tx, identityId);
}
