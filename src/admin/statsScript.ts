/**
 * `admin:stats` (R8b, amalit-registry#14), as a module so a test can import it. Read-only: it writes no event and changes no row. The
 * rule is `readStats` (src/lib/readStats.ts); this only prints it as tab-separated lines: handles by state, the identity rows, servers
 * by state, open suspensions; per joined server how far behind its push is, since when its pushes fail (`UNREACHABLE>24h` past
 * `PUSH_FAIL_FLAG_HOURS`), and its claims by day for the last 14 days. Counts, server ids and days only (see readStats).
 */
import { printable } from './eventsScript.js';
import { readStats } from '../lib/readStats.js';
import type { AdminContext } from './runAdmin.js';

/** `PUSH_FAIL_FLAG_HOURS` as the registry reads it (digits, 1 and up), 24 when unset or wrong: this script has no other setting to load. */
export function failFlagHours(raw: string | undefined): number {
  const v = (raw ?? '').trim();
  return /^[0-9]{1,7}$/.test(v) && Number(v) >= 1 ? Number(v) : 24;
}

export async function stats({ db }: AdminContext): Promise<void> {
  const hours = failFlagHours(process.env.PUSH_FAIL_FLAG_HOURS);
  const out = (...cells: (string | number | bigint)[]): void => console.log(cells.map((c) => printable(String(c))).join('\t'));
  const s = await readStats(db, hours);
  for (const r of s.handles) out('handles', r.state, r.n);
  out('identities', s.identities);
  for (const r of s.servers) out('servers', r.state, r.n);
  out('suspensions', 'open', s.openSuspensions);
  for (const p of s.pushes) {
    out('push', p.id, 'behind', p.behind);
    if (p.failingSince !== null) out('push', p.id, 'failing', p.failingSince.toISOString(), ...(p.unreachable ? [`UNREACHABLE>${hours}h`] : []));
  }
  for (const c of s.claims) out('claims', c.serverId, c.day, c.count);
}
