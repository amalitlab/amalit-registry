/**
 * `liftSuspensionByOperator` (R3b): the operator lifts ONE server's suspension of ONE identity. It never touches `operator_blocks`:
 * `refreshIdentityState` decides the id's state afterwards (another server's suspension or a block keeps it blocked).
 *
 * Lock order (the one order everywhere, see refreshIdentityState.ts): the identity row FIRST, then the suspension row, then the
 * feed row. `revokeServer` takes the same order. Every open suspension of that server and id is lifted (the unique index allows
 * one); none open: `suspension-not-open`, also for an id that does not exist (one answer, no probe of the id).
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { lockIdentities, refreshIdentityState, type IdentityStateName } from './refreshIdentityState.js';

export async function liftSuspensionByOperator(tx: Prisma.TransactionClient, input: { serverId: string; identityId: string }): Promise<IdentityStateName> {
  await lockIdentities(tx, [input.identityId]);
  const lifted = await tx.$executeRaw`UPDATE identity_suspensions SET lifted_at = now() WHERE server_id = ${input.serverId} AND identity_id = ${input.identityId} AND lifted_at IS NULL`;
  if (lifted === 0) throw new OperatorError('suspension-not-open');
  return refreshIdentityState(tx, input.identityId);
}
