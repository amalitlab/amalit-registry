/**
 * `suspendIdentity` (R8a, amalit-registry#13): a server with `can_suspend` suspends an id. Lock order, the one order everywhere
 * (refreshIdentityState.ts): the server row `FOR SHARE` (re-checked `joined`, `can_suspend` read from it), the identity row, the
 * suspension row, then `refreshIdentityState` (the feed row). The id is checked to exist under its lock BEFORE any insert, so a
 * foreign-key error, which PostgreSQL logs with the id, never happens (U4).
 *
 * Suspending twice by one server is not an error (`ON CONFLICT DO NOTHING` on the partial unique index). It writes no state or change:
 * `refreshIdentityState` writes the change only when the id passes from `active`.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { lockJoinedServer } from './lockServerShared.js';
import { lockIdentityOrThrow, refreshIdentityState, type IdentityStateName } from './refreshIdentityState.js';

export async function suspendIdentity(tx: Prisma.TransactionClient, input: { identityId: string; serverId: string }): Promise<{ state: IdentityStateName }> {
  const server = await lockJoinedServer(tx, input.serverId);
  if (!server.canSuspend) throw new RegistryError('NOT_PERMITTED');
  await lockIdentityOrThrow(tx, input.identityId);
  await tx.$executeRaw`INSERT INTO identity_suspensions (identity_id, server_id) VALUES (${input.identityId}, ${input.serverId}) ON CONFLICT DO NOTHING`;
  return { state: await refreshIdentityState(tx, input.identityId) };
}
