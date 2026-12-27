import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { watchReports } from '../lib/errorReport.js';
import { lockKey, withLock } from '../lib/withLock.js';
import { resetDb, testDb } from '../test/db.js';
import { seedServer } from '../test/serverFixtures.js';
import { counterCleanupJob } from './counterCleanup.js';
import { runJob, startJobs, type Job } from './runner.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

function gate(): { open: () => void; opened: Promise<void> } {
  let open!: () => void;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { open, opened };
}

async function until(test: () => boolean, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('the jobs', () => {
  it('a locked job started on two hosts at once runs on one', async () => {
    const held = gate();
    const release = gate();
    const first = withLock('sweep', async () => {
      held.open();
      await release.opened;
      return 'first';
    });
    await held.opened;
    const second = await withLock('sweep', async () => 'second');
    expect(second).toEqual({ ran: false });
    release.open();
    expect(await first).toEqual({ ran: true, value: 'first' });
    // Released: the next run takes it.
    expect(await withLock('sweep', async () => 'again')).toEqual({ ran: true, value: 'again' });
  });

  it("the lock's key is the first 8 bytes of SHA-256 of amalit-registry:<name>", () => {
    // Computed apart from the code: struct.unpack('>q', sha256(b'amalit-registry:sweep').digest()[:8]).
    expect(lockKey('sweep')).toBe('6189706436762705377');
    expect(lockKey('sweep')).not.toBe(lockKey('counter-cleanup'));
  });

  it('counter cleanup deletes rows older than 90 days and keeps newer ones, and runs on one of two hosts', async () => {
    await seedServer(testDb, 'eu');
    for (const ago of [91, 120, 90, 1, 0]) {
      await testDb.$executeRaw`
        INSERT INTO server_counters (server_id, class, day, count)
        VALUES ('eu', 'claim', (now() AT TIME ZONE 'UTC')::date - ${ago}::int, 1)`;
    }
    const job = counterCleanupJob(testDb);
    let runs = 0;
    const both = gate();
    // Each host's run waits until the other host has tried too, so the two overlap.
    const slow: Job = {
      ...job,
      run: async () => {
        runs += 1;
        await both.opened;
        await job.run();
      },
    };
    const hostA = runJob(slow);
    const hostB = runJob(slow);
    await until(() => runs === 1);
    // The host without the lock is done while the other still runs.
    expect(await Promise.race([hostA, hostB])).toBe(false);
    both.open();
    expect((await Promise.all([hostA, hostB])).filter(Boolean)).toHaveLength(1);
    expect(runs).toBe(1);
    const left = await testDb.$queryRaw<{ ago: number }[]>`
      SELECT ((now() AT TIME ZONE 'UTC')::date - day)::int AS ago FROM server_counters ORDER BY day`;
    expect(left.map((r) => r.ago)).toEqual([90, 1, 0]);
  });

  it('a failing job is reported and runs again next time', async () => {
    const reports: string[] = [];
    const undo = watchReports((r) => reports.push(r));
    let runs = 0;
    const job: Job = {
      name: 'flaky',
      everyMs: 5,
      lock: false,
      run: async () => {
        runs += 1;
        if (runs === 1) throw new Error('first run fails');
      },
    };
    const jobs = startJobs([job], { nodeEnv: 'development' });
    try {
      await until(() => runs >= 3);
    } finally {
      await jobs.stop();
      undo();
    }
    expect(reports).toHaveLength(1);
    expect(reports[0]).not.toContain('first run fails');
    const stoppedAt = runs;
    await new Promise((r) => setTimeout(r, 30));
    expect(runs).toBe(stoppedAt);
  });

  it('jobs do not start when NODE_ENV is test', async () => {
    let runs = 0;
    const jobs = startJobs([{ name: 'never', everyMs: 1, lock: false, run: async () => void (runs += 1) }], { nodeEnv: 'test' });
    await new Promise((r) => setTimeout(r, 20));
    await jobs.stop();
    expect(runs).toBe(0);
  });

  it('a lock it cannot take skips the run and reports it', async () => {
    const reports: string[] = [];
    const undo = watchReports((r) => reports.push(r));
    let ran = false;
    try {
      const result = await withLock('sweep', async () => void (ran = true), { databaseUrl: 'postgresql://nobody@127.0.0.1:1/none', acquireTimeoutMs: 500 });
      expect(result).toEqual({ ran: false });
    } finally {
      undo();
    }
    expect(ran).toBe(false);
    expect(reports).toHaveLength(1);
  });

  it('each job first runs soon after the start, not a whole period later (PR #55 BLIND P2)', async () => {
    let runs = 0;
    const jobs = startJobs([{ name: 'daily', everyMs: 86_400_000, lock: false, run: async () => void (runs += 1) }], { nodeEnv: 'development', firstRunMs: 5 });
    try {
      await until(() => runs === 1);
      // The next run is a whole period after the first, not another first-run delay.
      await new Promise((r) => setTimeout(r, 60));
      expect(runs).toBe(1);
    } finally {
      await jobs.stop();
    }
  });
});
