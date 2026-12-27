/**
 * `revokeServerKey` (R3b), for the operator only: one key becomes `revoked` (`revoked_at = now()`), from `active` or `retired`. A
 * key that is revoked already keeps its first `revoked_at` and nothing changes: it returns `false`, so a caller records no event for
 * a change that did not happen (`true` when a row was changed). It never revokes the last `active` key (`last-active-key`): the
 * operator uses `replaceServerKeys` for that. Refusals: `server-unknown`, `key-unknown` (no such key on this server).
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { activeKidsOf, lockServer } from './lockServer.js';

export async function revokeServerKey(tx: Prisma.TransactionClient, input: { serverId: string; kid: string }): Promise<boolean> {
  if ((await lockServer(tx, input.serverId)) === null) throw new OperatorError('server-unknown');
  const rows = await tx.$queryRaw<{ state: string }[]>`SELECT state::text AS state FROM server_keys WHERE kid = ${input.kid} AND server_id = ${input.serverId}`;
  const state = rows[0]?.state;
  if (state === undefined) throw new OperatorError('key-unknown');
  if (state === 'revoked') return false;
  if (state === 'active' && (await activeKidsOf(tx, input.serverId)).length === 1) throw new OperatorError('last-active-key');
  return (await tx.$executeRaw`UPDATE server_keys SET state = 'revoked', revoked_at = now() WHERE kid = ${input.kid} AND server_id = ${input.serverId} AND state <> 'revoked'`) === 1;
}
