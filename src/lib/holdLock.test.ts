/** R8b (amalit-registry#14): `holdLock`, a session advisory lock that is kept for as long as the holder lives (B12, Ruth's P4). */
import { afterEach, describe, expect, it } from 'vitest';
import { testDb } from '../test/db.js';
import { holdLock, lockKey, type HeldLock } from './withLock.js';

const open: HeldLock[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((l) => l.release())); });
const hold = async (name = 'push-test') => { const l = await holdLock(name); open.push(l); return l; };
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
async function terminateLockSession(name: string): Promise<void> {
  const key = BigInt(lockKey(name));
  const classid = Number(key >> 32n) >>> 0;
  const objid = Number(key & 0xffffffffn) >>> 0;
  await testDb.$executeRaw`
    SELECT pg_terminate_backend(pid) FROM pg_locks
    WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND classid = ${classid}::oid AND objid = ${objid}::oid AND pid <> pg_backend_pid()`;
}

describe('holdLock', () => {
  it('the first caller holds it; a second does not, and may try again', async () => {
    const a = await hold();
    const b = await hold();
    expect([a.held, b.held]).toEqual([true, false]);
  });

  it('when the holder releases, another takes over', async () => {
    const a = await hold();
    await a.release();
    const b = await hold();
    expect(b.held).toBe(true);
  });

  it('a lock that was not got has nothing to release and nothing to lose', async () => {
    await hold();
    const b = await hold();
    let lost = 0;
    b.onLost(() => lost++);
    await b.release();
    expect(lost).toBe(0);
    expect(await b.probe()).toBe(false);
  });

  it('probe says the lock session is alive; after the session is killed it says it is not, and onLost runs once', async () => {
    const a = await hold('push-test-kill');
    let lost = 0;
    a.onLost(() => lost++);
    expect(await a.probe()).toBe(true);
    await terminateLockSession('push-test-kill');
    await settle(300);
    expect(await a.probe()).toBe(false);
    expect(await a.probe()).toBe(false);
    expect(lost).toBe(1);
    const b = await hold('push-test-kill');
    expect(b.held).toBe(true);
  });

  it('LISTEN runs on the lock session: a notification reaches the holder, with its payload empty', async () => {
    const a = await hold();
    const got: string[] = [];
    await a.listen('amalit_changes_test', (payload) => got.push(payload));
    await testDb.$executeRaw`SELECT pg_notify('amalit_changes_test', '')`;
    await settle();
    expect(got).toEqual(['']);
  });

  it('release is idempotent and frees the lock', async () => {
    const a = await hold();
    await a.release();
    await a.release();
    expect((await hold()).held).toBe(true);
  });
});
