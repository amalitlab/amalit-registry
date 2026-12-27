import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resetDb, testDb } from '../test/db.js';
import { feed, feedLockIsFree, holdIdentityRow, newClient, seedBlock, seedIdentity, seedServer, seedSuspension, stateOf, waitForLockWait } from '../test/serverFixtures.js';
import { lockIdentities, refreshIdentityState } from './refreshIdentityState.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const refresh = (id: string) => testDb.$transaction((tx) => refreshIdentityState(tx, id));

describe('refreshIdentityState', () => {
  it('an id with nothing open is active and writes no change', async () => {
    const id = await seedIdentity(testDb);
    expect(await refresh(id)).toBe('active');
    expect(await feed()).toEqual({ lastSeq: 0, changes: [] });
  });

  it('an open suspension makes it suspended (one change, seq 1); a second suspension changes nothing more', async () => {
    const id = await seedIdentity(testDb);
    await seedServer(testDb, 'a');
    await seedServer(testDb, 'b');
    await seedSuspension(testDb, id, 'a');
    expect(await refresh(id)).toBe('suspended');
    await seedSuspension(testDb, id, 'b');
    expect(await refresh(id)).toBe('suspended');
    expect(await stateOf(id)).toBe('suspended');
    expect(await feed()).toEqual({ lastSeq: 1, changes: [{ seq: 1, change: 'suspended' }] });
  });

  it('it stays suspended while any suspension is open, and is lifted (one change) when the last one closes', async () => {
    const id = await seedIdentity(testDb);
    await seedServer(testDb, 'a');
    await seedServer(testDb, 'b');
    await seedSuspension(testDb, id, 'a');
    await seedSuspension(testDb, id, 'b');
    await refresh(id);
    await testDb.identitySuspension.updateMany({ where: { serverId: 'a' }, data: { liftedAt: new Date() } });
    expect(await refresh(id)).toBe('suspended');
    await testDb.identitySuspension.updateMany({ where: { serverId: 'b' }, data: { liftedAt: new Date() } });
    expect(await refresh(id)).toBe('active');
    expect(await feed()).toEqual({ lastSeq: 2, changes: [{ seq: 1, change: 'suspended' }, { seq: 2, change: 'lifted' }] });
  });

  it('an operator block suspends; a lifted suspension does not lift it', async () => {
    const id = await seedIdentity(testDb);
    await seedServer(testDb, 'a');
    await seedSuspension(testDb, id, 'a');
    await seedBlock(testDb, id, 'suspended');
    await refresh(id);
    await testDb.identitySuspension.updateMany({ where: { serverId: 'a' }, data: { liftedAt: new Date() } });
    expect(await refresh(id)).toBe('suspended');
    await testDb.operatorBlock.delete({ where: { identityId: id } });
    expect(await refresh(id)).toBe('active');
  });

  it('a block of kind deleted gives deleted, and nothing but removing the block changes it', async () => {
    const id = await seedIdentity(testDb);
    await seedServer(testDb, 'a');
    await seedBlock(testDb, id, 'deleted');
    await seedSuspension(testDb, id, 'a');
    expect(await refresh(id)).toBe('deleted');
    await testDb.identitySuspension.updateMany({ where: { serverId: 'a' }, data: { liftedAt: new Date() } });
    expect(await refresh(id)).toBe('deleted');
    expect((await feed()).changes).toEqual([{ seq: 1, change: 'suspended' }]);
  });

  it('suspended to deleted and back writes no change row; blocked to active writes lifted', async () => {
    const id = await seedIdentity(testDb);
    await seedBlock(testDb, id, 'suspended');
    await refresh(id);
    await testDb.operatorBlock.update({ where: { identityId: id }, data: { kind: 'deleted' } });
    expect(await refresh(id)).toBe('deleted');
    await testDb.operatorBlock.update({ where: { identityId: id }, data: { kind: 'suspended' } });
    expect(await refresh(id)).toBe('suspended');
    expect((await feed()).changes).toEqual([{ seq: 1, change: 'suspended' }]);
    await testDb.operatorBlock.delete({ where: { identityId: id } });
    expect(await refresh(id)).toBe('active');
    expect((await feed()).changes.at(-1)).toEqual({ seq: 2, change: 'lifted' });
  });

  it('an unknown id throws IDENTITY_UNKNOWN', async () => {
    await expect(refresh('f'.repeat(32))).rejects.toMatchObject({ code: 'IDENTITY_UNKNOWN' });
  });

  it('a rolled-back change leaves no gap: the next change takes the same number', async () => {
    const a = await seedIdentity(testDb);
    const b = await seedIdentity(testDb);
    await seedServer(testDb, 's');
    await seedSuspension(testDb, a, 's');
    await seedSuspension(testDb, b, 's');
    const stop = new Error('stop');
    await expect(
      testDb.$transaction(async (tx) => {
        expect(await refreshIdentityState(tx, a)).toBe('suspended');
        throw stop;
      }),
    ).rejects.toBe(stop);
    expect(await feed()).toEqual({ lastSeq: 0, changes: [] });
    expect(await stateOf(a)).toBe('active');
    await refresh(b);
    expect(await feed()).toEqual({ lastSeq: 1, changes: [{ seq: 1, change: 'suspended' }] });
  });

  it('50 parallel refreshes of 50 different ids take 50 consecutive numbers, none twice, none missing', async () => {
    await seedServer(testDb, 's');
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = await seedIdentity(testDb);
      await seedSuspension(testDb, id, 's');
      ids.push(id);
    }
    const clients = Array.from({ length: 10 }, () => newClient());
    try {
      await Promise.all(ids.map((id, i) => clients[i % 10]!.$transaction((tx) => refreshIdentityState(tx, id))));
    } finally {
      await Promise.all(clients.map((c) => c.$disconnect()));
    }
    const { lastSeq, changes } = await feed();
    expect(lastSeq).toBe(50);
    expect(changes.map((c) => c.seq)).toEqual(Array.from({ length: 50 }, (_v, i) => i + 1));
    expect(new Set((await testDb.identityChange.findMany()).map((c) => c.identityId)).size).toBe(50);
  });

  it('lock order: while it waits for the identity row it does not hold the feed lock (identity row first, then feed)', async () => {
    const id = await seedIdentity(testDb);
    await seedServer(testDb, 's');
    await seedSuspension(testDb, id, 's');
    const held = await holdIdentityRow(id);
    const c = newClient();
    try {
      const pending = c.$transaction((t) => refreshIdentityState(t, id), { timeout: 30_000 });
      await waitForLockWait(testDb);
      const free = await feedLockIsFree();
      held.release();
      await held.done;
      expect(await pending).toBe('suspended');
      expect(free).toBe(true);
    } finally {
      held.release();
      await c.$disconnect();
    }
  });

  it('is the only writer of identities.state and identity_changes in src (outside tests)', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { if (name !== 'generated') walk(p); } else if (p.endsWith('.ts') && !/\.test\.ts$|serverFixtures|\/test\//.test(p)) files.push(p);
      }
    };
    walk('src');
    const writers = files.filter((f) => /UPDATE\s+identities|identity\.(update|updateMany|upsert)|identityChange\.(create|createMany|update|upsert)|INSERT\s+INTO\s+identity_changes/i.test(readFileSync(f, 'utf8')));
    expect(writers).toEqual(['src/lib/refreshIdentityState.ts']);
  });
});

const LOW = 'a'.repeat(32);
const HIGH = 'b'.repeat(32);

describe('lock order (amalit-registry#37)', () => {
  it('lockIdentities takes the rows in id order, whatever order they are stored or asked for in (ORDER BY id)', async () => {
    // Stored HIGH first, and asked for HIGH first, with index scans off so the rows come in storage order: only the ORDER BY puts LOW first.
    await testDb.identity.create({ data: { id: HIGH } });
    await testDb.identity.create({ data: { id: LOW } });
    const held = await holdIdentityRow(HIGH);
    const c = newClient();
    try {
      const locking = c.$transaction(
        async (t) => {
          await t.$executeRaw`SET LOCAL enable_indexscan = off`;
          await t.$executeRaw`SET LOCAL enable_bitmapscan = off`;
          await lockIdentities(t, [HIGH, LOW]);
        },
        { timeout: 30_000 },
      );
      await waitForLockWait(testDb); // it waits for HIGH: if it is in id order it already holds LOW
      const probe = newClient();
      let lowIsHeld = false;
      try {
        lowIsHeld = await probe.$transaction((t) => t.$queryRaw`SELECT id FROM identities WHERE id = ${LOW} FOR UPDATE NOWAIT`).then(() => false, () => true);
      } finally {
        await probe.$disconnect();
      }
      held.release();
      await held.done;
      await locking;
      expect(lowIsHeld).toBe(true);
    } finally {
      held.release();
      await c.$disconnect();
    }
  });

  // The contract of every writer of a suspension or block row (R8a, R3b): lock the identity BEFORE inserting the row.
  const suspendAsServer = async (server: string, lockFirst: boolean, barrier: () => Promise<void>, c: ReturnType<typeof newClient>) =>
    c.$transaction(
      async (t) => {
        if (lockFirst) await lockIdentities(t, [LOW]);
        await t.identitySuspension.create({ data: { identityId: LOW, serverId: server } });
        await barrier();
        await refreshIdentityState(t, LOW);
      },
      { timeout: 30_000 },
    );

  async function twoWriters(lockFirst: boolean): Promise<PromiseSettledResult<unknown>[]> {
    await seedServer(testDb, 'a', 'joined');
    await seedServer(testDb, 'b', 'joined');
    await testDb.identity.create({ data: { id: LOW } });
    const c1 = newClient();
    const c2 = newClient();
    try {
      // Without the lock both insert (each holds a key-share lock on the identity) before either refreshes.
      let arrived = 0;
      let open!: () => void;
      const both = new Promise<void>((r) => { open = r; });
      const barrier = lockFirst ? async () => {} : async () => { if (++arrived === 2) open(); await Promise.race([both, new Promise((r) => setTimeout(r, 3_000))]); };
      return await Promise.allSettled([suspendAsServer('a', lockFirst, barrier, c1), suspendAsServer('b', lockFirst, barrier, c2)]);
    } finally {
      await Promise.all([c1.$disconnect(), c2.$disconnect()]);
    }
  }

  it('a writer that does not lock the identity first deadlocks against another one (why the contract exists)', async () => {
    const results = await twoWriters(false);
    const failed = results.filter((r) => r.status === 'rejected');
    expect(failed).toHaveLength(1);
    expect(String((failed[0] as PromiseRejectedResult).reason)).toMatch(/deadlock/i);
  });

  it('two writers that lock the identity first both succeed, and the identity is suspended once', async () => {
    const results = await twoWriters(true);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await stateOf(LOW)).toBe('suspended');
    expect((await feed()).changes).toEqual([{ seq: 1, change: 'suspended' }]);
  });
});
