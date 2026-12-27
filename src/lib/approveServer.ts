/** `approveServer`: one atomic update from `pending` to `joined`, setting `approved_at = now()`. A server with no push_url is not approved. */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { stateOfServer } from './serverInput.js';

export async function approveServer(tx: Prisma.TransactionClient, id: string): Promise<void> {
  const changed = await tx.$executeRaw`UPDATE servers SET state = 'joined', approved_at = now() WHERE id = ${id} AND state = 'pending' AND push_url IS NOT NULL`;
  if (changed === 1) return;
  if ((await stateOfServer(tx, id)) !== 'pending') throw new OperatorError('server-not-pending');
  throw new OperatorError('push-url-missing');
}
