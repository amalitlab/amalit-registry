/** `suspendServer`: one atomic update from `joined` to `suspended`. It changes ONLY `state`: keys, flags, limit, push_acked_seq and open suspensions stay. */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { stateOfServer } from './serverInput.js';

export async function suspendServer(tx: Prisma.TransactionClient, id: string): Promise<void> {
  const changed = await tx.$executeRaw`UPDATE servers SET state = 'suspended' WHERE id = ${id} AND state = 'joined'`;
  if (changed === 1) return;
  await stateOfServer(tx, id);
  throw new OperatorError('server-not-joined');
}
