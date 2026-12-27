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

export interface HeldLock {
  /** True when this call got the lock. When false, nothing else here does anything: try again later. */
  held: boolean;
  /** Runs `callback` once if the lock session is lost (not when `release` ends it). Call it at once on a lock that was already lost. */
  onLost(callback: () => void): void;
  /** `SELECT 1` on the lock session, bounded in time. False when the lock was not got, is lost, or the session does not answer (and then it is lost). */
  probe(): Promise<boolean>;
  /** `LISTEN <channel>` on the lock session; `callback` gets each notification's payload. The channel is a constant of the code. */
  listen(channel: string, callback: (payload: string) => void): Promise<void>;
  release(): Promise<void>;
}

export const LOCK_PROBE_TIMEOUT_MS = 5000;

/**
 * `holdLock` (R8b, amalit-registry#14, B12): a session advisory lock kept on a dedicated `pg` connection for as long as the holder
 * wants it, for a job that runs on one host at a time and runs for ever (the push), where `withLock` runs a function once.
 * Taking it does not wait. A host that did not get it (`held: false`) tries again later, so when the holder stops, another takes over.
 *
 * The lock lives on one connection: when that connection drops, the lock is gone and another host may start. This host learns it
 * from the connection's `error` or `end` event, or from {@link HeldLock.probe} (Ruth's P4: a dead TCP connection raises no event until
 * it is used, so the holder probes it on every wake and has TCP keepalive on). `onLost` then stops the holder's work before its next
 * post. An in-flight post that finishes after the loss may still move a server's position; `GREATEST` keeps that safe, and two hosts
 * pushing for a moment only means a change arrives twice, which a server skips.
 */
export async function holdLock(name: string, opts: { databaseUrl?: string; acquireTimeoutMs?: number; probeTimeoutMs?: number } = {}): Promise<HeldLock> {
  const acquireTimeoutMs = opts.acquireTimeoutMs ?? LOCK_ACQUIRE_TIMEOUT_MS;
  const probeTimeoutMs = opts.probeTimeoutMs ?? LOCK_PROBE_TIMEOUT_MS;
  const client = new pg.Client({
    connectionString: opts.databaseUrl ?? process.env.DATABASE_URL,
    connectionTimeoutMillis: acquireTimeoutMs,
    query_timeout: acquireTimeoutMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  const key = lockKey(name);
  const callbacks: (() => void)[] = [];
  const listeners = new Map<string, (payload: string) => void>();
  let held = false;
  let lost = false;
  let released = false;

  const hangUp = (): Promise<void> => Promise.race([client.end().catch(() => undefined), new Promise<void>((done) => setTimeout(done, acquireTimeoutMs).unref())]);
  const markLost = (): void => {
    if (lost || released) return;
    lost = true;
    for (const callback of callbacks.splice(0)) {
      try {
        callback();
      } catch (err) {
        reportError(err);
      }
    }
    void hangUp();
  };
  client.on('error', () => markLost());
  client.on('end', () => markLost());
  client.on('notification', (n) => listeners.get(n.channel)?.(n.payload ?? ''));

  try {
    await client.connect();
    const res = await client.query<{ got: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS got', [key]);
    held = res.rows[0]?.got === true;
  } catch (err) {
    reportError(err);
  }
  if (!held) {
    released = true; // nothing to lose
    await hangUp();
  }

  return {
    held,
    onLost(callback) {
      if (lost) callback();
      else if (held && !released) callbacks.push(callback);
    },
    async probe() {
      if (!held || lost || released) return false;
      try {
        await Promise.race([
          client.query('SELECT 1'),
          new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('probe timeout')), probeTimeoutMs).unref()),
        ]);
        return true;
      } catch {
        markLost();
        return false;
      }
    },
    async listen(channel, callback) {
      if (!/^[a-z_]{1,63}$/.test(channel)) throw new Error('channel');
      listeners.set(channel, callback);
      await client.query(`LISTEN ${channel}`);
    },
    async release() {
      if (released) return;
      released = true;
      try {
        if (held && !lost) await client.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
      } catch {
        // The session is gone already, and the lock with it.
      }
      await hangUp();
    },
  };
}
