import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { runJob, type Job } from './runner.js';
import { sweepJob } from './sweep.js';
import { SEED_RESERVED_WORDS } from '../lib/reservedWords.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const SEAL = "decode(repeat('cd', 32), 'hex')";
const HASH = "decode(repeat('ab', 32), 'hex')";
const row = (name: string) => testDb.handle.findUnique({ where: { name } });
const window = (when: 'past' | 'future') => (when === 'past' ? "now() - interval '1 second'" : "now() + interval '30 minutes'");
async function seed(name: string, state: 'reserved' | 'pending' | 'active' | 'retired', when: 'past' | 'future', seal = false) {
  await testDb.$executeRawUnsafe(
    `INSERT INTO handles (name, state, reservation_hash, reservation_expires_at, confirm_seal)
     VALUES ('${name}', '${state}', ${HASH}, ${window(when)}, ${seal ? SEAL : 'NULL'})`,
  );
}

describe('the sweep, for the handles', () => {
  it('leaves the reserved words alone', async () => {
    await sweepJob(testDb).run();
    expect((await testDb.handle.findMany({ where: { reservationHash: null } })).map((h) => h.name).sort()).toEqual([...SEED_RESERVED_WORDS].sort());
  });

  it('deletes expired reserved and pending rows and keeps live ones', async () => {
    await seed('old-reserved', 'reserved', 'past');
    await seed('old-pending', 'pending', 'past', true);
    await seed('new-reserved', 'reserved', 'future');
    await seed('new-pending', 'pending', 'future', true);
    await sweepJob(testDb).run();
    expect(await row('old-reserved')).toBeNull();
    expect(await row('old-pending')).toBeNull();
    expect(await row('new-reserved')).not.toBeNull();
    expect(await row('new-pending')).not.toBeNull();
  });

  it('clears the window columns of an active row after its window, so the row is name and state only', async () => {
    await seed('done', 'active', 'past', true);
    await sweepJob(testDb).run();
    expect(await row('done')).toEqual({ name: 'done', state: 'active', reservationHash: null, reservationExpiresAt: null, confirmSeal: null });
  });

  it('clears the window columns of a retired row after its window (a rename right after a commit)', async () => {
    await seed('moved', 'retired', 'past', true);
    await sweepJob(testDb).run();
    expect(await row('moved')).toEqual({ name: 'moved', state: 'retired', reservationHash: null, reservationExpiresAt: null, confirmSeal: null });
  });

  it('keeps the window columns of an active or retired row while its window is open', async () => {
    await seed('fresh-active', 'active', 'future', true);
    await seed('fresh-retired', 'retired', 'future', true);
    await sweepJob(testDb).run();
    for (const name of ['fresh-active', 'fresh-retired']) {
      const r = (await row(name))!;
      expect(r.reservationHash).not.toBeNull();
      expect(r.reservationExpiresAt).not.toBeNull();
      expect(r.confirmSeal).not.toBeNull();
    }
  });

  it('never deletes an active or a retired row, whatever its window', async () => {
    await seed('a', 'active', 'past');
    await seed('r', 'retired', 'past');
    await sweepJob(testDb).run();
    expect((await row('a'))?.state).toBe('active');
    expect((await row('r'))?.state).toBe('retired');
  });

  it('is idempotent: a second run changes nothing', async () => {
    await seed('done', 'active', 'past', true);
    await seed('old', 'reserved', 'past');
    await sweepJob(testDb).run();
    const first = await testDb.handle.findMany({ orderBy: { name: 'asc' } });
    await sweepJob(testDb).run();
    expect(await testDb.handle.findMany({ orderBy: { name: 'asc' } })).toEqual(first);
  });

  it('started on two hosts at once it runs on one', async () => {
    const job = sweepJob(testDb);
    expect(job.lock).toBe(true);
    let runs = 0;
    let open!: () => void;
    const both = new Promise<void>((r) => (open = r));
    const slow: Job = {
      ...job,
      run: async () => {
        runs += 1;
        await both;
        await job.run();
      },
    };
    const a = runJob(slow);
    const b = runJob(slow);
    const end = Date.now() + 5000;
    while (runs < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
    expect(await Promise.race([a, b])).toBe(false);
    open();
    expect((await Promise.all([a, b])).filter(Boolean)).toHaveLength(1);
    expect(runs).toBe(1);
  });
});
