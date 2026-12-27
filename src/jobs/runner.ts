/**
 * The job runner (amalit-registry#7): each job runs every `everyMs`, the next run timed from the end of the last, so a
 * job never overlaps itself on one host. A job with `lock` runs under the database advisory lock of its name
 * ({@link withLock}), so it runs on one host at a time. A run that fails is reported ({@link reportError}) and the
 * loop goes on.
 *
 * The first run of each job comes {@link FIRST_RUN_MS} after the start (or after `everyMs`, if that is sooner), not a
 * whole `everyMs` later: nothing keeps the schedule across restarts, so a host redeployed more often than a daily
 * job's period would otherwise never run it (PR #55, BLIND P2).
 *
 * Jobs do not start when `NODE_ENV` is `test`: tests call a job's `run()`, or {@link runJob}.
 */
import { reportError } from '../lib/errorReport.js';
import { withLock } from '../lib/withLock.js';

export interface Job {
  name: string;
  everyMs: number;
  lock: boolean;
  run(): Promise<void>;
}

/** One run of `job`, under its lock if it has one; a failure is reported, never thrown. True when it ran. */
export async function runJob(job: Job, opts: { databaseUrl?: string } = {}): Promise<boolean> {
  try {
    if (!job.lock) {
      await job.run();
      return true;
    }
    return (await withLock(job.name, () => job.run(), opts)).ran;
  } catch (err) {
    reportError(err);
    return false;
  }
}

/** How soon after the start each job first runs. */
export const FIRST_RUN_MS = 30_000;

export function startJobs(
  jobs: Job[],
  opts: { nodeEnv?: string; databaseUrl?: string; firstRunMs?: number } = { nodeEnv: process.env.NODE_ENV },
): { stop(): Promise<void> } {
  if (opts.nodeEnv === 'test') return { stop: async () => undefined };
  let stopped = false;
  const timers = new Set<NodeJS.Timeout>();
  const running = new Set<Promise<unknown>>();
  const schedule = (job: Job, delayMs = job.everyMs) => {
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      const run = runJob(job, opts).finally(() => {
        running.delete(run);
        schedule(job);
      });
      running.add(run);
    }, delayMs);
    timers.add(timer);
  };
  for (const job of jobs) schedule(job, Math.min(job.everyMs, opts.firstRunMs ?? FIRST_RUN_MS));
  return {
    async stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.all(running);
    },
  };
}
