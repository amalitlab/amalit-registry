/**
 * The database's clock (B12: windows go by the database's clock, never the host's), read with `SELECT now()` and
 * kept for at most one second, so a busy host does not ask for it on every request. A value may therefore be up to a
 * second behind; whoever reads it allows for that.
 */
import type { PrismaClient } from '../generated/prisma/index.js';

/** Seconds since the epoch, with milliseconds. */
export type Clock = () => Promise<number>;

const MAX_AGE_MS = 1000;

/** A clock on `db`: one `SELECT now()` a second at most. */
export function dbClock(db: PrismaClient): Clock {
  let cached: { at: number; seconds: number } | null = null;
  let pending: Promise<number> | null = null;
  return async () => {
    if (cached && performance.now() - cached.at < MAX_AGE_MS) return cached.seconds;
    // One read at a time: the requests that arrive while it runs share it.
    pending ??= db
      .$queryRaw<{ s: number }[]>`SELECT extract(epoch FROM now())::float8 AS s`
      .then(([row]) => {
        cached = { at: performance.now(), seconds: Number(row!.s) };
        return cached.seconds;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}
