/** `liftServerSuspension`: one atomic update from `suspended` to `joined`. Nothing else changes. */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { stateOfServer } from './serverInput.js';

export async function liftServerSuspension(tx: Prisma.TransactionClient, id: string): Promise<void> {
  const changed = await tx.$executeRaw`UPDATE servers SET state = 'joined' WHERE id = ${id} AND state = 'suspended'`;
  if (changed === 1) return;
  await stateOfServer(tx, id);
  throw new OperatorError('server-not-suspended');
}
