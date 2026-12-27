/**
 * The prefix query (R8a, amalit-registry#13, D-2026-12-25-010): every id under `prefix` that is not `active`. The prefix is 0 to
 * `feed_state.prefix_length` lower-case hex characters, so a group is never smaller than about 1,000 ids. `LIKE $prefix || '%'`
 * is safe only because the prefix was checked to be hex here, in the function, not only in the route. No prefix is stored or logged.
 * `identities_blocked_idx` (R1) serves the query.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';

const HEX_PREFIX = /^[0-9a-f]*$/;

export async function suspendedByPrefix(db: Pick<PrismaClient, '$queryRaw'>, prefix: string): Promise<{ ids: string[] }> {
  if (typeof prefix !== 'string' || !HEX_PREFIX.test(prefix) || prefix.length > 32) throw new RegistryError('BAD_REQUEST');
  const [{ prefix_length }] = await db.$queryRaw<{ prefix_length: number }[]>`SELECT prefix_length FROM feed_state WHERE id = 1`;
  if (prefix.length > prefix_length) throw new RegistryError('PREFIX_TOO_LONG');
  const rows = await db.$queryRaw<{ id: string }[]>`SELECT id FROM identities WHERE state <> 'active' AND id LIKE ${prefix} || '%' ORDER BY id`;
  return { ids: rows.map((r) => r.id) };
}
