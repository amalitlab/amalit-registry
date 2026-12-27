/**
 * `liftSuspension` (R8a, amalit-registry#13): a joined server lifts ITS OWN suspension of an id. No `can_suspend` check (Bo, delta 4):
 * a server that lost the permission still lifts what it set. The lift DELETES the open row (Bo: once lifted, the row has no purpose
 * and would keep an id beside a server for good). A server reaches only its own rows. Lock order as `suspendIdentity`.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { lockJoinedServer } from './lockServerShared.js';
import { lockIdentityOrThrow, refreshIdentityState, type IdentityStateName } from './refreshIdentityState.js';

export async function liftSuspension(tx: Prisma.TransactionClient, input: { identityId: string; serverId: string }): Promise<{ state: IdentityStateName }> {
  await lockJoinedServer(tx, input.serverId);
  await lockIdentityOrThrow(tx, input.identityId);
  await tx.$executeRaw`DELETE FROM identity_suspensions WHERE identity_id = ${input.identityId} AND server_id = ${input.serverId} AND lifted_at IS NULL`;
  return { state: await refreshIdentityState(tx, input.identityId) };
}
