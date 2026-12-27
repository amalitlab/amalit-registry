/**
 * `admin:stats` (R8b, amalit-registry#14), as a module so a test can import it. Read-only: it writes no event and changes no row.
 * Tab-separated lines: handles by state, the identity rows, servers by state, open suspensions; per joined server how far behind its
 * push is, since when its pushes fail (`UNREACHABLE>24h` past a day), and its claims by day for the last 14 days.
 *
 * It prints counts, server ids and days only: no name, no identity id, no push URL, no key (U1, U2, U4, U10). Server ids are the
 * operator's own labels, as in `admin:events`.
 */
import type { AdminContext } from './runAdmin.js';
import { printable } from './eventsScript.js';

export async function stats({ db }: AdminContext): Promise<void> {
  const out = (...cells: (string | number | bigint)[]): void => console.log(cells.map((c) => printable(String(c))).join('\t'));

  for (const r of await db.$queryRaw<{ state: string; n: bigint }[]>`SELECT state::text AS state, count(*) AS n FROM handles GROUP BY state ORDER BY state`) out('handles', r.state, r.n);
  const [{ n: identities }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM identities`;
  out('identities', identities!);
  for (const r of await db.$queryRaw<{ state: string; n: bigint }[]>`SELECT state::text AS state, count(*) AS n FROM servers GROUP BY state ORDER BY state`) out('servers', r.state, r.n);
  const [{ n: open }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM identity_suspensions`;
  out('suspensions', 'open', open!);

  const pushes = await db.$queryRaw<{ id: string; behind: bigint; since: Date | null; stale: boolean | null }[]>`
    SELECT s.id, GREATEST(f.last_seq - s.push_acked_seq, 0) AS behind, s.push_failing_since AS since,
           s.push_failing_since < now() - interval '24 hours' AS stale
    FROM servers s, feed_state f WHERE s.state = 'joined' ORDER BY s.id`;
  for (const p of pushes) {
    out('push', p.id, 'behind', p.behind);
    if (p.since !== null) out('push', p.id, 'failing', p.since.toISOString(), ...(p.stale ? ['UNREACHABLE>24h'] : []));
  }

  const claims = await db.$queryRaw<{ server_id: string; day: Date; count: bigint }[]>`
    SELECT server_id, day, count FROM server_counters
    WHERE class = 'claim' AND day > (now() AT TIME ZONE 'UTC')::date - 14 ORDER BY server_id, day`;
  for (const c of claims) out('claims', c.server_id, c.day.toISOString().slice(0, 10), c.count);
}
