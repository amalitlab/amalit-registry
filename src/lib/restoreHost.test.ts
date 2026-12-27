/** R12a round 2 (amalit-registry#118, BLIND P2): the put-back scripts check the HOST's restore state, not only their own environment. */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testConfig } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { holdRestoreState, restoreHostHolds, startRestoreHold } from './restoreHost.js';
import type { HeldLock } from './withLock.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());
const open: { release(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((l) => l.release())); });

describe('restoreHostHolds', () => {
  it('is false while no host is in the restore state', async () => {
    expect(await restoreHostHolds(testDb)).toBe(false);
  });

  it('is true while a host holds the restore-state lock, and false again when it stops', async () => {
    const held: HeldLock = await holdRestoreState();
    open.push(held);
    expect(held.held).toBe(true);
    expect(await restoreHostHolds(testDb)).toBe(true);
    await held.release();
    expect(await restoreHostHolds(testDb)).toBe(false);
  });

  it('is false when the lock session is killed (the host is gone)', async () => {
    const held = await holdRestoreState();
    open.push(held);
    await testDb.$executeRaw`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()`;
    await new Promise((r) => setTimeout(r, 300));
    expect(await restoreHostHolds(testDb)).toBe(false);
  });

  it('a second host in the restore state does not break the first: one holds, and the check is true', async () => {
    const a = await holdRestoreState();
    const b = await holdRestoreState();
    open.push(a, b);
    expect([a.held, b.held]).toEqual([true, false]);
    expect(await restoreHostHolds(testDb)).toBe(true);
  });

  it('another advisory lock is not the restore state', async () => {
    const { holdLock } = await import('./withLock.js');
    const other = await holdLock('push-not-restore');
    open.push(other);
    expect(await restoreHostHolds(testDb)).toBe(false);
  });
});

describe('startRestoreHold (what the entry point calls at boot)', () => {
  it('holds the lock only when the config is in the restore state', async () => {
    expect(await startRestoreHold(testConfig({}))).toBeNull();
    expect(await restoreHostHolds(testDb)).toBe(false);
    const hold = await startRestoreHold(testConfig({ RESTORE_STATE: 'true' }));
    expect(hold).not.toBeNull();
    open.push(hold!);
    expect(await restoreHostHolds(testDb)).toBe(true);
  });
});
