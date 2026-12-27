/**
 * The numbers `admin:stats` prints (R8b, amalit-registry#14): the rule lives here and the script only formats it. Read-only. Counts,
 * server ids and days only: no name, no identity id, no push URL, no key (U1, U2, U4, U10).
 *
 * A server's pushes are `unreachable` when `push_failing_since` is more than `failFlagHours` old, the same setting that decides when
 * the `push-failing` event is written, so the mark and the event agree.
 */
import type { PrismaClient } from '../generated/prisma/index.js';

export interface RegistryStats {
  handles: { state: string; n: bigint }[];
  identities: bigint;
  servers: { state: string; n: bigint }[];
  openSuspensions: bigint;
  pushes: { id: string; behind: bigint; failingSince: Date | null; unreachable: boolean }[];
  claims: { serverId: string; day: string; count: bigint }[];
}

export async function readStats(db: PrismaClient, failFlagHours: number): Promise<RegistryStats> {
  const handles = await db.$queryRaw<{ state: string; n: bigint }[]>`SELECT state::text AS state, count(*) AS n FROM handles GROUP BY state ORDER BY state`;
  const [{ n: identities }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM identities`;
  const servers = await db.$queryRaw<{ state: string; n: bigint }[]>`SELECT state::text AS state, count(*) AS n FROM servers GROUP BY state ORDER BY state`;
  const [{ n: openSuspensions }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM identity_suspensions`;
  const pushRows = await db.$queryRaw<{ id: string; behind: bigint; since: Date | null; stale: boolean | null }[]>`
    SELECT s.id, GREATEST(f.last_seq - s.push_acked_seq, 0) AS behind, s.push_failing_since AS since,
           s.push_failing_since < now() - make_interval(hours => ${failFlagHours}::int) AS stale
    FROM servers s, feed_state f WHERE s.state = 'joined' ORDER BY s.id`;
  const claimRows = await db.$queryRaw<{ server_id: string; day: Date; count: bigint }[]>`
    SELECT server_id, day, count FROM server_counters
    WHERE class = 'claim' AND day > (now() AT TIME ZONE 'UTC')::date - 14 ORDER BY server_id, day`;
  return {
    handles,
    identities: identities!,
    servers,
    openSuspensions: openSuspensions!,
    pushes: pushRows.map((p) => ({ id: p.id, behind: p.behind, failingSince: p.since, unreachable: p.stale === true })),
    claims: claimRows.map((c) => ({ serverId: c.server_id, day: c.day.toISOString().slice(0, 10), count: c.count })),
  };
}
