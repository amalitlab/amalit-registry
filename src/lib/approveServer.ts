/**
 * `approveServer`: one atomic update from `pending` to `joined`, setting `approved_at = now()`. A server with no push_url is not approved.
 * R8b (#14, D-2026-12-25-010: "no server copies the whole list"): it also sets `push_acked_seq` to the feed's `last_seq`, in the same
 * statement, so a new server is sent only the changes made after it joined; older suspensions reach it by the prefix query when it
 * accepts a link. A server lifted from a suspension keeps its position (`liftServerSuspension` does not touch it).
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { stateOfServer } from './serverInput.js';

export async function approveServer(tx: Prisma.TransactionClient, id: string): Promise<void> {
  const changed = await tx.$executeRaw`UPDATE servers SET state = 'joined', approved_at = now(), push_acked_seq = (SELECT last_seq FROM feed_state WHERE id = 1) WHERE id = ${id} AND state = 'pending' AND push_url IS NOT NULL`;
  if (changed === 1) return;
  if ((await stateOfServer(tx, id)) !== 'pending') throw new OperatorError('server-not-pending');
  throw new OperatorError('push-url-missing');
}
