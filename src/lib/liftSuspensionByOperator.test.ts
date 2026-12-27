/** R3b (amalit-registry#6): the operator lifts one server's suspension of one identity. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { feed, newClient, seedBlock, seedIdentity, seedServer, seedSuspension, stateOf } from '../test/serverFixtures.js';
import { OperatorError } from './operatorError.js';
import { liftSuspensionByOperator } from './liftSuspensionByOperator.js';
import { refreshIdentityState } from './refreshIdentityState.js';
import { revokeServer } from './revokeServer.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const lift = (serverId: string, identityId: string) => testDb.$transaction((t) => liftSuspensionByOperator(t, { serverId, identityId }));
const suspendedBy = async (serverId: string, identityId: string) => {
  await seedSuspension(testDb, identityId, serverId);
  await testDb.$transaction((t) => refreshIdentityState(t, identityId));
};
const reasonOf = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(OperatorError);
  return (err as OperatorError).reason;
};

describe('liftSuspensionByOperator', () => {
  it('lifting the only suspension makes the id active and writes one lifted change', async () => {
    await seedServer(testDb, 'eu');
    const id = await seedIdentity(testDb);
    await suspendedBy('eu', id);
    expect(await stateOf(id)).toBe('suspended');
    expect(await lift('eu', id)).toBe('active');
    expect(await stateOf(id)).toBe('active');
    expect((await feed()).changes.map((c) => c.change)).toEqual(['suspended', 'lifted']);
    expect(await testDb.identitySuspension.count()).toBe(0); // the lift deleted the row (#111)
  });

  it('lifting one of two leaves the id suspended and writes no change', async () => {
    await seedServer(testDb, 'eu');
    await seedServer(testDb, 'us');
    const id = await seedIdentity(testDb);
    await suspendedBy('eu', id);
    await suspendedBy('us', id);
    const before = await feed();
    expect(await lift('eu', id)).toBe('suspended');
    expect(await stateOf(id)).toBe('suspended');
    expect(await feed()).toEqual(before);
    expect(await testDb.identitySuspension.findMany({ select: { serverId: true } })).toEqual([{ serverId: 'us' }]);
  });

  it('an operator block stays: suspended stays suspended, deleted stays deleted, operator_blocks unchanged, no change written', async () => {
    for (const kind of ['suspended', 'deleted'] as const) {
      await resetDb();
      await seedServer(testDb, 'eu');
      const id = await seedIdentity(testDb);
      await seedBlock(testDb, id, kind);
      await suspendedBy('eu', id);
      const before = await feed();
      const blocks = await testDb.operatorBlock.findMany();
      expect(await lift('eu', id)).toBe(kind);
      expect(await stateOf(id)).toBe(kind);
      expect(await testDb.operatorBlock.findMany()).toEqual(blocks);
      expect(await feed()).toEqual(before);
    }
  });

  it('a lift deletes only that id\'s row of that server: the same server\'s suspension of another id stays', async () => {
    await seedServer(testDb, 'eu');
    const one = await seedIdentity(testDb);
    const two = await seedIdentity(testDb);
    await suspendedBy('eu', one);
    await suspendedBy('eu', two);
    expect(await lift('eu', one)).toBe('active');
    expect(await stateOf(two)).toBe('suspended');
    expect((await testDb.identitySuspension.findMany()).map((r) => [r.identityId, r.serverId])).toEqual([[two, 'eu']]);
  });

  it('a lift deletes the row, and the feed keeps the order: suspended, lifted, then suspended again by a new suspension', async () => {
    await seedServer(testDb, 'eu');
    const id = await seedIdentity(testDb);
    await suspendedBy('eu', id);
    await lift('eu', id);
    expect(await testDb.identitySuspension.count({ where: { identityId: id } })).toBe(0);
    await suspendedBy('eu', id); // the same server may suspend the same id again: no row is left to collide with
    expect(await testDb.identitySuspension.count({ where: { identityId: id, serverId: 'eu' } })).toBe(1);
    expect((await feed()).changes).toEqual([{ seq: 1, change: 'suspended' }, { seq: 2, change: 'lifted' }, { seq: 3, change: 'suspended' }]);
  });

  it('no open suspension is refused with suspension-not-open (also for an unknown id, another server, an already lifted one)', async () => {
    await seedServer(testDb, 'eu');
    await seedServer(testDb, 'us');
    const id = await seedIdentity(testDb);
    expect(await reasonOf(lift('eu', id))).toBe('suspension-not-open');
    expect(await reasonOf(lift('eu', 'f'.repeat(32)))).toBe('suspension-not-open');
    await suspendedBy('us', id);
    expect(await reasonOf(lift('eu', id))).toBe('suspension-not-open');
    await lift('us', id);
    expect(await reasonOf(lift('us', id))).toBe('suspension-not-open');
  });

  it('a lift and revokeServer of the same server in parallel do not deadlock and end with every id active (20 rounds)', async () => {
    const a = newClient();
    const b = newClient();
    try {
      for (let round = 0; round < 20; round++) {
        await resetDb();
        await seedServer(testDb, 'eu');
        const ids: string[] = [];
        for (let i = 0; i < 12; i++) {
          const id = await seedIdentity(testDb);
          ids.push(id);
          await suspendedBy('eu', id);
        }
        const lifts = ids.map((id) => a.$transaction((t) => liftSuspensionByOperator(t, { serverId: 'eu', identityId: id }), { timeout: 30_000 }).catch((e: unknown) => (e instanceof OperatorError ? e.reason : Promise.reject(e))));
        const rev = b.$transaction((t) => revokeServer(t, 'eu'), { timeout: 30_000 });
        await Promise.all([...(round % 2 ? lifts : []), rev, ...(round % 2 ? [] : lifts)]); // a deadlock rejects with 40P01
        for (const id of ids) expect(await stateOf(id), `round ${round}`).toBe('active');
      }
    } finally {
      await a.$disconnect();
      await b.$disconnect();
    }
    // 20 rounds of reset, seed and two parallel transactions: about 1 s alone, over the 5 s default on a loaded CI runner
    // (it timed out there on amalit-registry#59, a PR that does not touch it). A deadlock is not slow: it rejects with 40P01.
  }, 60_000);
});
