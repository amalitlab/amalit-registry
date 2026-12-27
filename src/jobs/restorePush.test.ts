/**
 * R12a round 2 (amalit-registry#118, BLIND F2, ruled by Victor and Wolfgang): in the restore state the PUSH must not run (it sends to
 * servers, so the registry would not be closed to them), and the SWEEP keeps running (it only deletes what has expired).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testConfig } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { noContent, startFakePush, type FakePush } from '../test/pushServer.js';
import { ackedOf, addChanges, countingSigner, devPost, tokensWith } from '../test/pushFixtures.js';
import { seedServer } from '../test/serverFixtures.js';
import { executeAdmin } from '../admin/runAdmin.js';
import { nameRestore } from '../admin/restoreScripts.js';
import { holdRestoreState } from '../lib/restoreHost.js';
import { startPushIfAllowed, type PushHandle } from './push.js';
import { sweepJob } from './sweep.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());
const fakes: FakePush[] = [];
const handles: PushHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.stop()));
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) { if (Date.now() > end) throw new Error('condition not reached in time'); await settle(15); }
}

async function deps() {
  const counting = await countingSigner();
  return { db: testDb, tokens: await tokensWith(counting), databaseUrl: process.env.DATABASE_URL, intervalMs: 60, failFlagHours: 24, maxInFlight: 4, post: devPost(), backoff: { baseMs: 20, capMs: 40 } };
}

describe('the push in the restore state', () => {
  it('starts nothing: a joined server that is behind gets no post and its position does not move', async () => {
    const f = await startFakePush(noContent); fakes.push(f);
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(3);
    const handle = startPushIfAllowed(testConfig({ RESTORE_STATE: 'true' }), await deps());
    expect(handle).toBeNull();
    await settle(400);
    expect(f.calls).toHaveLength(0);
    expect(await ackedOf('a')).toBe(0);
  });

  it('after a restart without the setting, the same change is delivered', async () => {
    const f = await startFakePush(noContent); fakes.push(f);
    await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
    await addChanges(3);
    expect(startPushIfAllowed(testConfig({ RESTORE_STATE: 'true' }), await deps())).toBeNull();
    const handle = startPushIfAllowed(testConfig({}), await deps());
    expect(handle).not.toBeNull();
    handles.push(handle!);
    await until(async () => (await ackedOf('a')) === 3);
    expect(f.seqs()).toEqual([1, 2, 3]);
  });
});

describe('the sweep in the restore state', () => {
  it('keeps running: an expired reservation is cleared, and a name put back with name-restore stays active', async () => {
    const host = await holdRestoreState();
    try {
      await testDb.$executeRaw`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('lapsed', 'reserved', decode(repeat('ab', 32), 'hex'), now() - interval '1 minute')`;
      const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op', RESTORE_STATE: 'true' };
      expect((await executeAdmin(nameRestore, ['--name', 'alice'], env)).code).toBe(0);
      await sweepJob(testDb).run();
      expect(await testDb.handle.findUnique({ where: { name: 'lapsed' } })).toBeNull();
      expect(await testDb.handle.findUnique({ where: { name: 'alice' } })).toMatchObject({ state: 'active' });
    } finally {
      await host.release();
    }
  });
});
