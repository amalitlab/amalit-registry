/**
 * `withLock` (B12: scheduled jobs run under a database advisory lock), after amalit-server's `sweepLock.ts`.
 *
 * One DEDICATED PostgreSQL session holds a session advisory lock for the whole run: Prisma's pooled connections cannot
 * hold one (the unlock might run on another connection), and an interactive transaction would pin a pool connection
 * and meet its timeout. It takes no pool connection, so `fn` keeps using the app's client.
 *
 * It is not exactly-once: losing the session (a database restart, the network) drops the lock while `fn` runs, so
 * every job must stay correct if two runs overlap. Taking the lock does not wait (`pg_try_advisory_lock`) and is
 * bounded in time: a connect or a lock statement that takes longer than `acquireTimeoutMs` skips the run, which is
 * reported; the next run tries again. The bound covers the lock session only, never `fn`.
 */
import { createHash } from 'node:crypto';
import pg from 'pg';
import { reportError } from './errorReport.js';

/** The lock's key: the first 8 bytes of SHA-256 of `amalit-registry:<name>`. `name` is a constant of the code. */
export function lockKey(name: string): string {
  return createHash('sha256').update(`amalit-registry:${name}`).digest().readBigInt64BE().toString();
}

export type LockResult<T> = { ran: true; value: T } | { ran: false };

export const LOCK_ACQUIRE_TIMEOUT_MS = 5000;

export async function withLock<T>(
  name: string,
  fn: () => Promise<T>,
  opts: { databaseUrl?: string; acquireTimeoutMs?: number } = {},
): Promise<LockResult<T>> {
  const acquireTimeoutMs = opts.acquireTimeoutMs ?? LOCK_ACQUIRE_TIMEOUT_MS;
  const client = new pg.Client({
    connectionString: opts.databaseUrl ?? process.env.DATABASE_URL,
    connectionTimeoutMillis: acquireTimeoutMs,
    query_timeout: acquireTimeoutMs,
  });
  // A connection lost while `fn` runs must not end the process as an unhandled 'error' event; the lock goes with it.
  client.on('error', (err) => reportError(err));
  const key = lockKey(name);
  let locked = false;
  try {
    try {
      await client.connect();
      const res = await client.query<{ got: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS got', [key]);
      locked = res.rows[0]?.got === true;
    } catch (err) {
      // No lock, so no run: reported, and the next run tries again.
      reportError(err);
      return { ran: false };
    }
    if (!locked) return { ran: false };
    return { ran: true, value: await fn() };
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
    } catch {
      // The session is gone already, and the lock with it.
    } finally {
      // `end()` waits on the socket: a dead one must not hold the run open.
      await Promise.race([client.end().catch(() => undefined), new Promise<void>((done) => setTimeout(done, acquireTimeoutMs).unref())]);
    }
  }
}
