/**
 * The push (R8b, amalit-registry#14): tells every joined server about every suspension and lift, as it happens, in order, none
 * skipped. It runs on ONE host at a time: the host that holds the session advisory lock `push` (`holdLock`, B12). A host that does not
 * hold it tries again every `intervalMs`, so when the holder stops, another takes over.
 *
 * **Wake.** The holder wakes at each change (`refreshIdentityState` sends an empty `pg_notify('amalit_changes')` at commit, and the holder
 * `LISTEN`s on its lock connection) and every `intervalMs`. On a wake it starts a loop for every `joined` server with a `push_url` that
 * is behind `last_seq` and has none running.
 *
 * **One loop per server, its own pause.** A loop runs {@link deliverChanges} until `idle`; after a `failed` round (or the registry's own
 * failure, which is not a server's: nothing is marked) it waits `baseMs` (1 s), doubling after each further failure up to `capMs`
 * (5 min); a `sent` round resets the wait. It never gives up while the server is `joined` and never skips a change. A slow server
 * delays no other. At most `maxInFlight` rounds are in the air at once (Ruth's P5), so many hanging servers cannot use up the sockets.
 *
 * **The lock is watched (Ruth's P4).** The lock session is probed on every wake (at most once per interval); if it is lost, every loop
 * stops before its next post (`epoch`), and this host goes back to trying for the lock. A round already in the air may still finish and
 * move a server's position, which `GREATEST` makes safe. Two hosts pushing for a moment only repeats a change, which a server skips.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import type { ChangeTokens } from '../lib/changeTokens.js';
import { deliverChanges, type Round } from '../lib/deliverChanges.js';
import { reportError } from '../lib/errorReport.js';
import type { PushResult } from '../lib/postChanges.js';
import { holdLock, type HeldLock } from '../lib/withLock.js';

export const PUSH_LOCK = 'push';
export const PUSH_CHANNEL = 'amalit_changes';
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CAP_MS = 5 * 60 * 1000;

export interface PushDeps {
  db: PrismaClient;
  tokens: ChangeTokens;
  databaseUrl?: string;
  intervalMs: number;
  failFlagHours: number;
  maxInFlight: number;
  post: (url: string, tokens: string[]) => Promise<PushResult>;
  /** The pause after a failed round: `baseMs`, doubled up to `capMs`. Tests make them milliseconds. */
  backoff?: { baseMs: number; capMs: number };
}

export interface PushHandle {
  stop(): Promise<void>;
  /** True while this host holds the push lock. */
  holding(): boolean;
}

class Semaphore {
  private free: number;
  private readonly queue: (() => void)[] = [];
  constructor(size: number) { this.free = size; }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.free++;
    }
  }
}

/**
 * The push does not run in the restore state (R12a, amalit-registry#118, ruled with Victor's spec reading of `cor:urn:010:06`): it sends
 * to servers, so the registry would not be closed to them, and it would send to a server the restored database calls `joined` whose
 * revocation was lost. The sweep keeps running (it only deletes what has expired). Returns null in the restore state; a restart without
 * the setting starts it and every change is delivered from each server's position.
 */
export function startPushIfAllowed(config: { restoreState: boolean }, deps: PushDeps): PushHandle | null {
  return config.restoreState ? null : startPush(deps);
}

export function startPush(deps: PushDeps): PushHandle {
  const base = deps.backoff?.baseMs ?? BACKOFF_BASE_MS;
  const cap = deps.backoff?.capMs ?? BACKOFF_CAP_MS;
  const gate = new Semaphore(Math.max(1, deps.maxInFlight));
  const loops = new Map<string, Promise<void>>();
  const again = new Set<string>();
  const sleepers = new Set<() => void>();
  let lock: HeldLock | null = null;
  let epoch = 0;
  let stopped = false;
  let lastProbe = 0;
  let timer: NodeJS.Timeout | null = null;

  const alive = (mine: number): boolean => !stopped && lock !== null && epoch === mine;
  const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => {
    const done = (): void => { clearTimeout(t); sleepers.delete(done); resolve(); };
    const t = setTimeout(done, ms);
    sleepers.add(done);
  });
  const wakeSleepers = (): void => { for (const done of [...sleepers]) done(); };
  const lostLock = (held: HeldLock): void => {
    if (lock !== held) return;
    lock = null;
    epoch++;
    loops.clear();
    again.clear();
    wakeSleepers();
  };

  async function loop(id: string, mine: number): Promise<void> {
    let wait = base;
    while (alive(mine)) {
      let round: Round | 'error';
      try {
        round = await gate.run(() => (alive(mine) ? deliverChanges(deps, id) : Promise.resolve<Round>('idle')));
      } catch (err) {
        reportError(err); // the registry's own failure: nothing is marked against the server
        round = 'error';
      }
      if (round === 'sent') {
        wait = base;
        continue;
      }
      if (round === 'idle' || round === 'skipped') {
        if (again.delete(id)) continue; // a wake came while this loop was finishing
        return;
      }
      await sleep(wait);
      wait = Math.min(wait * 2, cap);
    }
  }

  async function wake(): Promise<void> {
    const held = lock;
    if (!held || stopped) return;
    if (Date.now() - lastProbe >= deps.intervalMs) {
      lastProbe = Date.now();
      if (!(await held.probe())) return lostLock(held);
    }
    const mine = epoch;
    const rows = await deps.db.$queryRaw<{ id: string }[]>`
      SELECT id FROM servers
      WHERE state = 'joined' AND push_url IS NOT NULL
        AND (push_acked_seq < (SELECT last_seq FROM feed_state WHERE id = 1)
          -- R14a: while a reissue runs, a server not yet told of the new key has one round to run (deliverChanges sends the no-op).
          OR (EXISTS (SELECT 1 FROM reissue_runs) AND NOT EXISTS (SELECT 1 FROM reissue_told t WHERE t.server_id = servers.id)))
      ORDER BY id`;
    if (!alive(mine)) return;
    for (const { id } of rows) {
      if (loops.has(id)) {
        again.add(id);
        continue;
      }
      const running = loop(id, mine).finally(() => { if (loops.get(id) === running) loops.delete(id); });
      loops.set(id, running);
    }
  }

  async function acquire(): Promise<void> {
    const held = await holdLock(PUSH_LOCK, { databaseUrl: deps.databaseUrl });
    if (!held.held) return;
    if (stopped) return void (await held.release());
    lock = held;
    epoch++;
    lastProbe = Date.now();
    held.onLost(() => lostLock(held));
    try {
      await held.listen(PUSH_CHANNEL, () => void wake().catch(reportError));
    } catch (err) {
      reportError(err); // the interval still wakes the loop
    }
    await wake();
  }

  async function tick(): Promise<void> {
    try {
      if (lock) await wake();
      else await acquire();
    } catch (err) {
      reportError(err);
    }
    if (!stopped) timer = setTimeout(() => void tick(), deps.intervalMs);
  }
  void tick();

  return {
    holding: () => lock !== null,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      epoch++;
      wakeSleepers();
      const held = lock;
      lock = null;
      await Promise.allSettled([...loops.values()]);
      loops.clear();
      if (held) await held.release();
    },
  };
}
