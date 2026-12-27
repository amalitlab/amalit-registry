/**
 * The first statement of a server's suspend or lift (R8a, amalit-registry#13): read the server's row `FOR SHARE` and check that it is
 * `joined`. `revokeServer`'s `UPDATE servers SET state` takes `FOR NO KEY UPDATE`, and a suspension insert takes only `FOR KEY SHARE`
 * on the server row through its foreign key: those two do NOT conflict (pinned in servers.test.ts, "lock modes"). `FOR SHARE` does
 * conflict with the revoke's update, so a suspend and a revoke of one server run one after the other: a suspend that starts after the
 * revoke sees `revoked` and writes nothing, and one that started first is closed by the revoke (which locks its identity and closes
 * its row). Two writers of one server do not block each other (`FOR SHARE` is shared).
 *
 * `can_suspend` is read from this row, not from what the request was authenticated with: the operator may withdraw it between
 * the authentication and this statement.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';

export async function lockJoinedServer(tx: Prisma.TransactionClient, serverId: string): Promise<{ canSuspend: boolean }> {
  const rows = await tx.$queryRaw<{ state: string; can_suspend: boolean }[]>`SELECT state::text AS state, can_suspend FROM servers WHERE id = ${serverId} FOR SHARE`;
  const row = rows[0];
  if (!row || row.state !== 'joined') throw new RegistryError('NOT_PERMITTED');
  return { canSuspend: row.can_suspend };
}
