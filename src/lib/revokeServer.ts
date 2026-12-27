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
  // RETURNING: a suspension this server wrote after the SELECT above is closed too, so its identity is locked and refreshed as
  // well, before the first refresh can take the feed lock. THIS LATE PATH IS NOT PINNED BY A TEST, and it can deadlock against a
  // lifter: its extra ids are locked after the first batch, not in one id order with it. It is reachable only until R8a
  // (amalit-registry#13) is built. R8a's suspension writer must take `FOR SHARE` (or stronger) on the server row and re-check
  // `joined`: the insert's foreign key takes only `FOR KEY SHARE` on that row, and the `UPDATE servers SET state` above takes
  // `FOR NO KEY UPDATE`, which do NOT conflict (a test in servers.test.ts pins this), so the foreign key alone would let a
  // suspension appear after the SELECT. With `FOR SHARE` the writer waits for this transaction and then sees `revoked`. This
  // comment is the whole protection until then (#41 item 4, #50 item 1; the condition is on #13).
  const closed = await tx.$queryRaw<{ identity_id: string }[]>`UPDATE identity_suspensions SET lifted_at = now() WHERE server_id = ${id} AND lifted_at IS NULL RETURNING identity_id`;
  const all = [...new Set([...ids, ...closed.map((r) => r.identity_id)])].sort();
  if (all.length !== ids.length) await lockIdentities(tx, all);
  for (const identityId of all) await refreshIdentityState(tx, identityId);
}
