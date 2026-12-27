/**
 * The line `jwks.json` writes for a row it cannot read (U4, U5): no kid, no key, no count. A public route can be asked
 * as often as anyone likes, so the line is bounded: at most once a day per kid, which keeps a `verify_only` key that has
 * dropped out visible after the 14 days a log is kept; and at most `cap` kids are remembered. The kids and their times
 * live in memory only; the caller passes the time, so a test (or the route's injected clock) decides it. When a new kid
 * meets the cap, one last line says the cap is reached (no count, no kid) and nothing more is written for new kids; a
 * kid already held is still written again after its day.
 *
 * Nothing is evicted: a repaired row keeps its place until a restart, and once the cap is reached a newly damaged row is
 * not logged. The registry holds a handful of keys, so the cap is far away; eviction would put more code on a public
 * route and would have to reset the "cap reached" line (decided at the gate of #58).
 */
export interface DamagedRowLogOptions {
  /** The most kids remembered. */
  cap: number;
  /** The least time between two lines for one kid. */
  intervalMs: number;
  emit: (line: string) => void;
  /** The line for a row that cannot be read (default `jwks.row_unreadable`). */
  unreadableLine?: string;
  /** The last line when the cap is reached (default `jwks.row_unreadable.cap_reached`). */
  capLine?: string;
}

export const ROW_UNREADABLE = 'jwks.row_unreadable';
export const ROW_UNREADABLE_CAP = 'jwks.row_unreadable.cap_reached';

export function createDamagedRowLog(options: DamagedRowLogOptions): (kid: string, now: number) => void {
  const lastLogged = new Map<string, number>();
  let capReported = false;
  return (kid, now) => {
    const last = lastLogged.get(kid);
    if (last === undefined && lastLogged.size >= options.cap) {
      if (!capReported) {
        capReported = true;
        options.emit(options.capLine ?? ROW_UNREADABLE_CAP);
      }
      return;
    }
    if (last !== undefined && now - last < options.intervalMs) return;
    lastLogged.set(kid, now);
    options.emit(options.unreadableLine ?? ROW_UNREADABLE);
  };
}
