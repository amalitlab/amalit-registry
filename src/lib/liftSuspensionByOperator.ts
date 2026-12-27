/**
 * `liftSuspensionByOperator` (R3b): the operator lifts ONE server's suspension of ONE identity. It never touches `operator_blocks`:
 * `refreshIdentityState` decides the id's state afterwards (another server's suspension or a block keeps it blocked).
 *
 * Lock order (the one order everywhere, see refreshIdentityState.ts): the identity row FIRST, then the suspension row, then the
 * feed row. `revokeServer` takes the same order. A lift DELETES the suspension row of that server and id (the unique index allows
 * one; the `suspended` and `lifted` changes of the feed are the record, #111); none: `suspension-not-open`, also for an id that does
 * not exist (one answer, no probe of the id).
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { lockIdentities, refreshIdentityState, type IdentityStateName } from './refreshIdentityState.js';

export async function liftSuspensionByOperator(tx: Prisma.TransactionClient, input: { serverId: string; identityId: string }): Promise<IdentityStateName> {
  await lockIdentities(tx, [input.identityId]);
  const lifted = await tx.$executeRaw`DELETE FROM identity_suspensions WHERE server_id = ${input.serverId} AND identity_id = ${input.identityId}`;
  if (lifted === 0) throw new OperatorError('suspension-not-open');
  return refreshIdentityState(tx, input.identityId);
}
