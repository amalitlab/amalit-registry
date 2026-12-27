/**
 * The ONE writer of `identities.state` and of `identity_changes` (a test fails if another source file writes either).
 *
 * Under the identity row's lock: `deleted` if the operator's block says so; else `suspended` if the operator blocks the id or
 * any suspension of it is open; else `active`. When the id passes from `active` to blocked (suspended or deleted) or back to
 * `active`, it takes `last_seq + 1` under the `feed_state` row's lock and writes one `identity_changes` row (`suspended` or
 * `lifted`), in the same transaction. A move between `suspended` and `deleted` writes none.
 *
 * Lock order, everywhere: the server row, then the identity rows (several: in id order), then the suspension and block rows, then
 * the `feed_state` row. The feed lock is held to commit, so the numbers come out in commit order, and a rolled-back change leaves
 * no gap (the one gap is the operator's: `raiseFeed` after a restore, R12b, which moves `last_seq` up under the same lock). A caller that refreshes several ids locks them all first, in id order (revokeServer does: it locks the identities of
 * the server's open suspensions, then closes the suspensions, then refreshes each).
 *
 * Contract for a writer of a suspension or a block row (R8a, amalit-registry#13) and for a lifter (R3b, #6): call
 * `lockIdentities` for the id BEFORE inserting or updating the row. The insert takes a key-share lock on the identity row
 * (foreign key); a refresh that then asks for FOR UPDATE can deadlock against another writer doing the same. The test
 * "a writer that does not lock the identity first deadlocks" in refreshIdentityState.test.ts shows it.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';

export type IdentityStateName = 'active' | 'suspended' | 'deleted';

export async function lockIdentities(tx: Prisma.TransactionClient, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const sorted = [...new Set(ids)].sort();
  await tx.$queryRaw`SELECT id FROM identities WHERE id = ANY(${sorted}::text[]) ORDER BY id FOR UPDATE`;
}

/** Locks one identity row and says it exists: `IDENTITY_UNKNOWN` before any insert, so no foreign-key error (which PostgreSQL logs with the id) can happen (U4). */
export async function lockIdentityOrThrow(tx: Prisma.TransactionClient, id: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM identities WHERE id = ${id} FOR UPDATE`;
  if (rows.length === 0) throw new RegistryError('IDENTITY_UNKNOWN');
}

export async function refreshIdentityState(tx: Prisma.TransactionClient, identityId: string): Promise<IdentityStateName> {
  const rows = await tx.$queryRaw<{ state: IdentityStateName }[]>`SELECT state::text AS state FROM identities WHERE id = ${identityId} FOR UPDATE`;
  const current = rows[0]?.state;
  if (current === undefined) throw new RegistryError('IDENTITY_UNKNOWN');

  const [{ deleted, blocked, open }] = await tx.$queryRaw<{ deleted: boolean; blocked: boolean; open: boolean }[]>`
    SELECT
      EXISTS (SELECT 1 FROM operator_blocks WHERE identity_id = ${identityId} AND kind = 'deleted') AS deleted,
      EXISTS (SELECT 1 FROM operator_blocks WHERE identity_id = ${identityId}) AS blocked,
      EXISTS (SELECT 1 FROM identity_suspensions WHERE identity_id = ${identityId}) AS open`;
  const next: IdentityStateName = deleted ? 'deleted' : blocked || open ? 'suspended' : 'active';
  if (next === current) return current;

  if (current === 'active' || next === 'active') {
    const [{ last_seq }] = await tx.$queryRaw<{ last_seq: bigint }[]>`SELECT last_seq FROM feed_state WHERE id = 1 FOR UPDATE`;
    const seq = last_seq + 1n;
    const change = next === 'active' ? 'lifted' : 'suspended';
    await tx.$executeRaw`INSERT INTO identity_changes (seq, identity_id, change) VALUES (${seq}, ${identityId}, ${change}::identity_change_kind)`;
    await tx.$executeRaw`UPDATE feed_state SET last_seq = ${seq} WHERE id = 1`;
    // R8b (#14): wakes the push holder. The payload is EMPTY on purpose (any session can read a channel), and `pg_notify` inside a
    // transaction is delivered only at its commit, so the holder never wakes for a change that rolled back.
    await tx.$executeRaw`SELECT pg_notify('amalit_changes', '')`;
  }
  await tx.$executeRaw`UPDATE identities SET state = ${next}::identity_state WHERE id = ${identityId}`;
  return next;
}
