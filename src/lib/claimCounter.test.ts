import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../generated/prisma/index.js';
import { testApp } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { codeOf, seedSigningServer, sendSigned, tokenFor } from '../test/signed.js';
import { assertClaimAllowed, ClaimCounter } from './claimCounter.js';
import { RegistryError } from './errors.js';
import { setServer } from './setServer.js';
import { executeAdmin } from '../admin/runAdmin.js';
import { serverSet } from '../admin/serverScripts.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const server = (claimLimitPerDay = 10) => ({ serverId: 'eu', claimLimitPerDay });
const addN = (counter: ClaimCounter, n: number, id = 'eu') => {
  for (let i = 0; i < n; i++) counter.add(id);
};
const rows = () => testDb.$queryRaw<{ server_id: string; class: string; count: bigint }[]>`SELECT server_id, class, count FROM server_counters ORDER BY server_id`;

describe('the claim counter', () => {
  it('the daily claim limit holds across two hosts on one database, after the flush', async () => {
    await seedSigningServer('eu');
    const a = new ClaimCounter();
    const b = new ClaimCounter();
    addN(a, 6);
    addN(b, 6);
    expect(() => assertClaimAllowed(a, server())).not.toThrow();
    expect(() => assertClaimAllowed(b, server())).not.toThrow();
    await a.flush(testDb);
    await b.flush(testDb);
    await a.flush(testDb);
    expect(a.total('eu')).toBe(12);
    expect(b.total('eu')).toBe(12);
    expect(() => assertClaimAllowed(a, server())).toThrow(new RegistryError('CLAIM_LIMIT_REACHED'));
    expect(() => assertClaimAllowed(b, server())).toThrow(new RegistryError('CLAIM_LIMIT_REACHED'));
  });

  it('no server_counters row covers less than a day', async () => {
    const columns = await testDb.$queryRaw<{ column_name: string; data_type: string }[]>`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'server_counters'
        AND (data_type LIKE 'time%' OR data_type = 'date' OR data_type LIKE 'interval%')`;
    expect(columns).toEqual([{ column_name: 'day', data_type: 'date' }]);
    await seedSigningServer('eu');
    await seedSigningServer('us');
    const counter = new ClaimCounter();
    addN(counter, 2);
    addN(counter, 1, 'us');
    await counter.flush(testDb);
    addN(counter, 3);
    await counter.flush(testDb);
    expect(await rows()).toEqual([
      { server_id: 'eu', class: 'claim', count: 5n },
      { server_id: 'us', class: 'claim', count: 1n },
    ]);
  });

  it("no claim's transaction writes that table: add and total run no statement", async () => {
    await seedSigningServer('eu');
    const watched = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
    let statements = 0;
    watched.$on('query', () => {
      statements += 1;
    });
    try {
      await watched.$connect();
      const counter = new ClaimCounter();
      statements = 0;
      addN(counter, 3);
      counter.total('eu');
      assertClaimAllowed(counter, server());
      expect(statements).toBe(0);
      // The listener does see the flush's statements.
      await counter.flush(watched);
      expect(statements).toBeGreaterThan(0);
    } finally {
      await watched.$disconnect();
    }
  });

  it('a raised limit takes effect', async () => {
    await seedSigningServer('eu');
    const counter = new ClaimCounter();
    addN(counter, 12);
    await counter.flush(testDb);
    // The limit as `authenticateServer` reads it for each request: from the server's row.
    const caller = async () => ({ serverId: 'eu', claimLimitPerDay: (await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).claimLimitPerDay });
    await testDb.$transaction((t) => setServer(t, 'eu', { claimLimitPerDay: 10 }));
    const before = await caller();
    expect(() => assertClaimAllowed(counter, before)).toThrow(new RegistryError('CLAIM_LIMIT_REACHED'));
    await testDb.$transaction((t) => setServer(t, 'eu', { claimLimitPerDay: 20 }));
    const after = await caller();
    expect(() => assertClaimAllowed(counter, after)).not.toThrow();
  });

  // R11 (amalit-registry#19): the migration procedure raises one server's limit with `server-set`, runs, and sets it back. No new code:
  // the limit is read from the server's row at each request, so the next `names/reserve` sees it. Through the real route, and through the script.
  it('a raised claim limit takes effect on the next reserve request, and holds again when it is set back', async () => {
    const eu = await seedSigningServer('eu');
    const counter = new ClaimCounter();
    addN(counter, 3);
    const app = testApp({ claimCounter: counter });
    const reserve = async (name: string) => {
      const body = JSON.stringify({ name });
      return sendSigned(app, '/v1/names/reserve', body, await tokenFor(eu, '/v1/names/reserve', body));
    };
    const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
    const setLimit = (n: number) => executeAdmin(serverSet, ['--id', 'eu', '--claim-limit-per-day', String(n)], env);

    expect((await setLimit(3)).line).toBe('ok');
    const refused = await reserve('migrating-one');
    expect(refused.status).toBe(429);
    expect(codeOf(refused)).toBe('CLAIM_LIMIT_REACHED');

    expect((await setLimit(10)).line).toBe('ok');
    const passed = await reserve('migrating-one');
    expect(passed.status).toBe(200);
    expect(await testDb.handle.count({ where: { name: 'migrating-one' } })).toBe(1);

    expect((await setLimit(3)).line).toBe('ok');
    const again = await reserve('migrating-two');
    expect(again.status).toBe(429);
    expect(codeOf(again)).toBe('CLAIM_LIMIT_REACHED');
    expect(await testDb.handle.count({ where: { name: 'migrating-two' } })).toBe(0);
  });

  it('a flush that fails keeps every pending count (condition 5)', async () => {
    await seedSigningServer('eu');
    const counter = new ClaimCounter();
    addN(counter, 4);
    const failing = { $transaction: () => Promise.reject(new Error('database unavailable')) } as unknown as PrismaClient;
    await expect(counter.flush(failing)).rejects.toThrow();
    expect(counter.total('eu')).toBe(4);
    await counter.flush(testDb);
    expect(await rows()).toEqual([{ server_id: 'eu', class: 'claim', count: 4n }]);
  });

  it('what is added while a flush runs is kept for the next one, and counted once (condition 5)', async () => {
    await seedSigningServer('eu');
    const counter = new ClaimCounter();
    addN(counter, 3);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const inFlush = new Promise<void>((r) => {
      entered = r;
    });
    // The flush's transaction waits for the gate before it runs, once the flush has taken what it sends.
    const slow = new Proxy(testDb, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
        return async (fn: unknown) => {
          entered();
          await gate;
          return target.$transaction(fn as never);
        };
      },
    }) as PrismaClient;
    const flushing = counter.flush(slow);
    await inFlush;
    addN(counter, 2);
    release();
    await flushing;
    expect(await rows()).toEqual([{ server_id: 'eu', class: 'claim', count: 3n }]);
    expect(counter.total('eu')).toBe(5);
    await counter.flush(testDb);
    expect(await rows()).toEqual([{ server_id: 'eu', class: 'claim', count: 5n }]);
    expect(counter.total('eu')).toBe(5);
  });

  it('CLAIM_LIMIT_REACHED answers 429 with Retry-After: 3600', async () => {
    const eu = await seedSigningServer('eu');
    await testDb.$transaction((t) => setServer(t, 'eu', { claimLimitPerDay: 10 }));
    const counter = new ClaimCounter();
    addN(counter, 10);
    const app = testApp({
      routes: (router, signed) =>
        router.post('/v1/test/claim', signed.requireServer(), (_req, res) => {
          assertClaimAllowed(counter, res.locals.server);
          res.status(204).end();
        }),
    });
    const body = '{}';
    const answer = await sendSigned(app, '/v1/test/claim', body, await tokenFor(eu, '/v1/test/claim', body));
    expect(answer.status).toBe(429);
    expect(codeOf(answer)).toBe('CLAIM_LIMIT_REACHED');
    expect(answer.headers.get('retry-after')).toBe('3600');
  });

  describe('a hold handle is spent once (#95)', () => {
    it('a second count() adds no second claim', () => {
      const counter = new ClaimCounter();
      const h = counter.hold('eu');
      h.count();
      h.count();
      expect(counter.total('eu')).toBe(1);
    });

    it('a second release() gives back no second slot: another hold stays counted', () => {
      const counter = new ClaimCounter();
      const a = counter.hold('eu');
      counter.hold('eu'); // a second reserve in flight
      expect(counter.total('eu')).toBe(2);
      a.release();
      a.release();
      expect(counter.total('eu')).toBe(1);
    });

    it('release() after count() does not take the claim back, and count() after release() adds none', () => {
      const counter = new ClaimCounter();
      const counted = counter.hold('eu');
      const other = counter.hold('eu');
      counted.count();
      counted.release(); // spent already: must not drop `other`'s slot
      expect(counter.total('eu')).toBe(2);
      other.release();
      other.count(); // spent already: must not add a claim
      expect(counter.total('eu')).toBe(1);
    });
  });
});
