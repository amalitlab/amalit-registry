/**
 * The feed (R8a, amalit-registry#13). Without `since`: only `last`. With it: the changes after `since`, in order, at most
 * {@link FEED_PAGE}, and the caller's `push_acked_seq` moves UP to `since` (never down, never above `last_seq`).
 *
 * `last` is read first, and only changes up to it are returned: a number is assigned under the feed row's lock and held to commit,
 * so every change up to `last_seq` is committed and visible. The feed has no timestamp and no server; every joined server gets the
 * same answer (U14).
 */
import type { Prisma } from '../generated/prisma/index.js';

export const FEED_PAGE = 1000;

export interface FeedChange { seq: number; id: string; change: 'suspended' | 'lifted' }

export async function changesSince(tx: Prisma.TransactionClient, input: { serverId: string; since?: number }): Promise<{ changes?: FeedChange[]; last: number }> {
  const [{ last_seq }] = await tx.$queryRaw<{ last_seq: bigint }[]>`SELECT last_seq FROM feed_state WHERE id = 1`;
  const last = Number(last_seq);
  if (input.since === undefined) return { last };
  const rows = await tx.$queryRaw<{ seq: bigint; identity_id: string; change: 'suspended' | 'lifted' }[]>`
    SELECT seq, identity_id, change::text AS change FROM identity_changes WHERE seq > ${input.since} AND seq <= ${last_seq} ORDER BY seq LIMIT ${FEED_PAGE}`;
  await tx.$executeRaw`UPDATE servers SET push_acked_seq = LEAST(GREATEST(push_acked_seq, ${input.since}), ${last_seq}) WHERE id = ${input.serverId}`;
  return { changes: rows.map((r) => ({ seq: Number(r.seq), id: r.identity_id, change: r.change })), last };
}
