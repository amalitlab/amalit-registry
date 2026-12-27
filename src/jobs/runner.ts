/**
 * The job runner (amalit-registry#7): each job runs every `everyMs`, the next run timed from the end of the last, so a
 * job never overlaps itself on one host. A job with `lock` runs under the database advisory lock of its name
 * ({@link withLock}), so it runs on one host at a time. A run that fails is reported ({@link reportError}) and the
 * loop goes on.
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

export function startJobs(
  jobs: Job[],
  opts: { nodeEnv?: string; databaseUrl?: string } = { nodeEnv: process.env.NODE_ENV },
): { stop(): Promise<void> } {
  if (opts.nodeEnv === 'test') return { stop: async () => undefined };
  let stopped = false;
  const timers = new Set<NodeJS.Timeout>();
  const running = new Set<Promise<unknown>>();
  const schedule = (job: Job) => {
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      const run = runJob(job, opts).finally(() => {
        running.delete(run);
        schedule(job);
      });
      running.add(run);
    }, job.everyMs);
    timers.add(timer);
  };
  for (const job of jobs) schedule(job);
  return {
    async stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.all(running);
    },
  };
}
