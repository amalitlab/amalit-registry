import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { newClient } from '../test/serverFixtures.js';
import { IdentityPool, seedIdentities, startIdentities } from './identityPool.js';
import { mintIdentityBatch } from './mintIdentityBatch.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const count = () => testDb.identity.count();
const HEX32 = /^[0-9a-f]{32}$/;

describe('seedIdentities (U3, D-2026-12-25-010): the padding ids', () => {
  it('first boot: an empty table gets 1,024 ids, once, also with two hosts', async () => {
    const a = newClient();
    const b = newClient();
    try {
      await Promise.all([seedIdentities(a), seedIdentities(b)]);
      expect(await count()).toBe(1024);
      await seedIdentities(a);
      expect(await count()).toBe(1024);
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
  });

  it('the 1,024 are 32 lower-case hex characters, active, and distinct', async () => {
    await seedIdentities(testDb);
    const rows = await testDb.identity.findMany();
    expect(rows).toHaveLength(1024);
    expect(rows.every((r) => HEX32.test(r.id) && r.state === 'active')).toBe(true);
    expect(new Set(rows.map((r) => r.id)).size).toBe(1024);
  });

  it('a table that already holds ids is not seeded', async () => {
    await testDb.identity.create({ data: { id: 'a'.repeat(32) } });
    await seedIdentities(testDb);
    expect(await count()).toBe(1);
  });

  // The gate's first condition: a host that mints before the other has seeded would make the table non-empty, and the registry would
  // keep a few hundred ids instead of the 1,024 the promise counts on. Whole boots, not only two seeds.
  it('two whole boots at once, seed and first batch: 1,024 padding ids and one batch of 256 per host (20 rounds)', async () => {
    for (let i = 0; i < 20; i++) {
      await resetDb();
      const a = newClient();
      const b = newClient();
      try {
        const [poolA, poolB] = await Promise.all([startIdentities(a), startIdentities(b)]);
        expect(await count(), `round ${i}`).toBe(1024 + 256 * 2);
        expect(poolA.size() + poolB.size()).toBe(512);
      } finally {
        await a.$disconnect();
        await b.$disconnect();
      }
    }
  });

  it('no host mints before the seed has returned: the pool of a boot is made after the table holds its 1,024', async () => {
    const seen: number[] = [];
    const a = newClient();
    try {
      const pool = new IdentityPool(a, { mint: async (db, size) => { seen.push(await db.identity.count()); return mintIdentityBatch(db, size); } });
      await seedIdentities(a);
      await pool.init();
      expect(seen).toEqual([1024]);
    } finally {
      await a.$disconnect();
    }
  });
});

describe('mintIdentityBatch (U3)', () => {
  it('a batch is 256 ids of 32 lower-case hex characters, distinct, inserted active', async () => {
    const ids = await mintIdentityBatch(testDb);
    expect(ids).toHaveLength(256);
    expect(ids.every((id) => HEX32.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(256);
    const rows = await testDb.identity.findMany();
    expect(rows.map((r) => r.id).sort()).toEqual([...ids].sort());
    expect(rows.every((r) => r.state === 'active')).toBe(true);
  });

  it('takes a size', async () => {
    expect(await mintIdentityBatch(testDb, 7)).toHaveLength(7);
    expect(await count()).toBe(7);
  });

  it('is inserted in a transaction of its own', async () => {
    const spy = vi.spyOn(testDb, '$transaction');
    try {
      await mintIdentityBatch(testDb, 3);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('a failed insert hands out nothing and leaves nothing: all or none', async () => {
    const failing = new Proxy(testDb, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
        return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
          target.$transaction(async (tx) => {
            await fn(tx); // the insert runs ...
            throw new Error('the commit did not happen'); // ... and the transaction does not commit
          }, opts as never);
      },
    });
    await expect(mintIdentityBatch(failing as typeof testDb, 10)).rejects.toThrow();
    expect(await count()).toBe(0);
  });
});

describe('IdentityPool (U3)', () => {
  const ascending = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(32, '0'));

  it('hands the ids out in another order than they were inserted', async () => {
    const pool = new IdentityPool(testDb, { mint: async (_db, n) => ascending(n), batchSize: 200 });
    await pool.init();
    const taken: string[] = [];
    for (let i = 0; i < 100; i++) taken.push(await pool.take());
    expect(taken).not.toEqual(ascending(200).slice(0, 100));
    expect(taken).not.toEqual(ascending(200).slice(100).reverse().slice(0, 100));
    expect(new Set(taken).size).toBe(100);
    expect(taken.every((id) => ascending(200).includes(id))).toBe(true);
  });

  it('keeps no insertion order: 100 shuffles of 50 ids are not all the same permutation', async () => {
    const firsts = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const pool = new IdentityPool(testDb, { mint: async (_db, n) => ascending(n), batchSize: 50 });
      await pool.init();
      firsts.add(await pool.take());
    }
    expect(firsts.size).toBeGreaterThan(5);
  });

  it('mints a new batch when fewer than 64 are left, and not before', async () => {
    const mint = vi.fn(async (_db: unknown, n: number) => {
      const call = mint.mock.calls.length; // 1 for the first batch, 2 for the next: the ids of two batches differ
      return ascending(n).map((id) => call.toString(16) + id.slice(1));
    });
    const pool = new IdentityPool(testDb, { mint, batchSize: 100 });
    await pool.init();
    expect(mint).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 36; i++) await pool.take(); // 64 left: not yet fewer than 64
    expect(mint).toHaveBeenCalledTimes(1);
    await pool.take(); // 63 left
    await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(pool.size()).toBe(63 + 100));
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('an empty pool: take waits for a mint, and the id comes only after the whole new batch is committed and shuffled', async () => {
    const pool = new IdentityPool(testDb, { batchSize: 256 });
    expect(pool.size()).toBe(0);
    const id = await pool.take();
    expect(HEX32.test(id)).toBe(true);
    expect(await count()).toBe(256); // the whole batch is in the table when the first id is out
    expect(pool.size()).toBe(255);
    expect(await testDb.identity.findUnique({ where: { id } })).not.toBeNull();
  });

  it('ten takes on an empty pool at once make one batch and hand out ten distinct ids', async () => {
    const mint = vi.fn(mintIdentityBatch);
    const pool = new IdentityPool(testDb, { mint });
    const ids = await Promise.all(Array.from({ length: 10 }, () => pool.take()));
    expect(new Set(ids).size).toBe(10);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('a failed insert hands out nothing: take rejects, and works again once the mint does', async () => {
    let fail = true;
    const pool = new IdentityPool(testDb, { mint: async (db, n) => { if (fail) throw new Error('insert failed'); return mintIdentityBatch(db, n); } });
    await expect(pool.take()).rejects.toThrow();
    expect(pool.size()).toBe(0);
    expect(await count()).toBe(0);
    fail = false;
    expect(HEX32.test(await pool.take())).toBe(true);
  });

  it('a failed background mint does not end the process: the pool goes on with what it has and mints again at the next take', async () => {
    let calls = 0;
    const pool = new IdentityPool(testDb, {
      batchSize: 70,
      mint: async (db, n) => {
        calls++;
        if (calls === 2) throw new Error('background insert failed');
        return mintIdentityBatch(db, n);
      },
    });
    await pool.init();
    for (let i = 0; i < 7; i++) await pool.take(); // 63 left: a background mint starts and fails
    await vi.waitFor(() => expect(calls).toBe(2));
    await pool.take(); // still served from memory
    await vi.waitFor(() => expect(calls).toBe(3));
    await vi.waitFor(() => expect(pool.size()).toBeGreaterThan(70));
  });
});
