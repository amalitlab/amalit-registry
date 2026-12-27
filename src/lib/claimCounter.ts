/**
 * The daily claim counter (plan A10, D-2026-12-25-009 as amended, U13). A claim (R5b) calls {@link ClaimCounter.add},
 * which only counts in memory: no claim's transaction touches `server_counters`. Once a minute each host
 * {@link ClaimCounter.flush}es: in one transaction of its own it adds what it counted to the day's row of each server
 * (`class = 'claim'`, `day` = the database's UTC date) and reads back the day's totals of every server. A total is the
 * stored total as last read plus what this host counted since, so the limit holds across hosts after their flushes.
 *
 * Nothing stored pairs a server with the moment of a claim: a row covers a whole day.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';

export class ClaimCounter {
  /** Claims counted on this host and not yet flushed, by server. */
  private pending = new Map<string, number>();
  /** The day's totals as the last flush read them, by server. */
  private stored = new Map<string, number>();
  /** The flush running now, if any: flushes run one after another. */
  private running: Promise<void> = Promise.resolve();

  /** Slots held by reserves that have not finished, by server: they count toward the limit at once, and are given back if the reserve is refused. */
  private held = new Map<string, number>();

  add(serverId: string): void {
    this.pending.set(serverId, (this.pending.get(serverId) ?? 0) + 1);
  }

  /**
   * Takes a slot of the day's limit BEFORE the reserve's awaits (R5b): the check and the hold run in one step, so a burst of reserves cannot all
   * pass the check and overshoot the limit. `count()` turns the hold into a claim; `release()` gives it back (the reserve was refused: a name
   * taken, a word reserved, a database error). Each is called once.
   *
   * A held slot counts toward the limit while its reserve is in flight, so a burst of reserves that will be refused (names taken) can briefly
   * make a legitimate reserve answer `CLAIM_LIMIT_REACHED`: the order is the limit first, then the name, and the hold is given back the moment the
   * refusal is known.
   */
  hold(serverId: string): { count(): void; release(): void } {
    this.held.set(serverId, (this.held.get(serverId) ?? 0) + 1);
    const drop = () => {
      const left = (this.held.get(serverId) ?? 0) - 1;
      if (left > 0) this.held.set(serverId, left);
      else this.held.delete(serverId);
    };
    let done = false;
    return {
      count: () => {
        if (done) return;
        done = true;
        this.add(serverId); // counted before the hold goes, so the total never dips
        drop();
      },
      release: () => {
        if (done) return;
        done = true;
        drop();
      },
    };
  }

  total(serverId: string): number {
    return (this.stored.get(serverId) ?? 0) + (this.pending.get(serverId) ?? 0) + (this.held.get(serverId) ?? 0);
  }

  flush(db: PrismaClient): Promise<void> {
    const run = this.running.then(() => this.flushOnce(db));
    this.running = run.catch(() => undefined);
    return run;
  }

  private async flushOnce(db: PrismaClient): Promise<void> {
    const sent = new Map(this.pending);
    const ids = [...sent.keys()];
    const counts = ids.map((id) => sent.get(id)!);
    const totals = await db.$transaction(async (tx) => {
      if (ids.length > 0) {
        await tx.$executeRaw`
          INSERT INTO server_counters (server_id, class, day, count)
          SELECT id, 'claim', (now() AT TIME ZONE 'UTC')::date, n
          FROM unnest(${ids}::text[], ${counts}::bigint[]) AS t(id, n)
          ON CONFLICT (server_id, class, day) DO UPDATE SET count = server_counters.count + EXCLUDED.count`;
      }
      return tx.$queryRaw<{ server_id: string; count: bigint }[]>`
        SELECT server_id, count FROM server_counters
        WHERE class = 'claim' AND day = (now() AT TIME ZONE 'UTC')::date`;
    });
    // Only after the commit: what was sent leaves the pending counts, and what was added meanwhile stays (condition 5).
    for (const [id, n] of sent) {
      const left = (this.pending.get(id) ?? 0) - n;
      if (left > 0) this.pending.set(id, left);
      else this.pending.delete(id);
    }
    this.stored = new Map(totals.map((row) => [row.server_id, Number(row.count)]));
  }
}

/** Throws `CLAIM_LIMIT_REACHED` (429, `Retry-After: 3600`) once the server's day total has reached its limit. */
export function assertClaimAllowed(counter: ClaimCounter, server: { serverId: string; claimLimitPerDay: number }): void {
  if (counter.total(server.serverId) >= server.claimLimitPerDay) throw new RegistryError('CLAIM_LIMIT_REACHED');
}
