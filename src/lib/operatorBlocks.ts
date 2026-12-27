/**
 * The operator's blocks (R8a, amalit-registry#13). They change `operator_blocks` only and never touch `identity_suspensions`:
 * `refreshIdentityState` decides the state afterwards. Lock order: the identity row, then the block row, then the refresh.
 *
 * `setOperatorBlock` checks that the id exists under its lock before the upsert (no foreign-key error, U4). An existing block of the
 * other kind is replaced: `--as suspended` turns a `deleted` block into `suspended`. `clearOperatorBlock` deletes the row; an id with
 * no block, or no such id, is one answer, `block-not-found`.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { lockIdentities, lockIdentityOrThrow, refreshIdentityState, type IdentityStateName } from './refreshIdentityState.js';

export async function setOperatorBlock(tx: Prisma.TransactionClient, input: { identityId: string; kind: 'suspended' | 'deleted' }): Promise<{ state: IdentityStateName }> {
  await lockIdentityOrThrow(tx, input.identityId);
  await tx.$executeRaw`INSERT INTO operator_blocks (identity_id, kind) VALUES (${input.identityId}, ${input.kind}::operator_block_kind) ON CONFLICT (identity_id) DO UPDATE SET kind = EXCLUDED.kind`;
  return { state: await refreshIdentityState(tx, input.identityId) };
}

export async function clearOperatorBlock(tx: Prisma.TransactionClient, input: { identityId: string }): Promise<{ state: IdentityStateName }> {
  await lockIdentities(tx, [input.identityId]);
  const removed = await tx.$executeRaw`DELETE FROM operator_blocks WHERE identity_id = ${input.identityId}`;
  if (removed === 0) throw new OperatorError('block-not-found');
  return { state: await refreshIdentityState(tx, input.identityId) };
}
