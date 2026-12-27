import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { releaseReservation } from './releaseReservation.js';
import { reserveName } from './reserveName.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

describe('releaseReservation', () => {
  it('frees a reserved name at once', async () => {
    const { reservation } = await reserveName(testDb, 'juno', 3600);
    await releaseReservation(testDb, reservation);
    expect(await testDb.handle.count({ where: { name: 'juno' } })).toBe(0);
    await expect(reserveName(testDb, 'juno', 3600)).resolves.toBeDefined();
  });

  it('frees a pending name', async () => {
    const { reservation } = await reserveName(testDb, 'juno', 3600);
    await testDb.$executeRaw`UPDATE handles SET state = 'pending', confirm_seal = decode(repeat('cd', 32), 'hex') WHERE name = 'juno'`;
    await releaseReservation(testDb, reservation);
    expect(await testDb.handle.count({ where: { name: 'juno' } })).toBe(0);
  });

  it('an expired reservation the sweep has not yet deleted is released by its own token', async () => {
    const { reservation } = await reserveName(testDb, 'juno', 3600);
    await testDb.$executeRaw`UPDATE handles SET reservation_expires_at = now() - interval '1 minute' WHERE name = 'juno'`;
    expect(await testDb.handle.count({ where: { name: 'juno' } })).toBe(1);
    await releaseReservation(testDb, reservation);
    expect(await testDb.handle.count({ where: { name: 'juno' } })).toBe(0);
  });

  it('an unknown token changes nothing and says nothing', async () => {
    await reserveName(testDb, 'juno', 3600);
    const before = await testDb.handle.findMany({ orderBy: { name: 'asc' } });
    await expect(releaseReservation(testDb, 'A'.repeat(43))).resolves.toBeUndefined();
    expect(await testDb.handle.findMany({ orderBy: { name: 'asc' } })).toEqual(before);
  });

  it('an active row is not deleted by its own token', async () => {
    const { reservation } = await reserveName(testDb, 'juno', 3600);
    await testDb.$executeRaw`UPDATE handles SET state = 'active' WHERE name = 'juno'`;
    await releaseReservation(testDb, reservation);
    expect((await testDb.handle.findUniqueOrThrow({ where: { name: 'juno' } })).state).toBe('active');
  });

  it('a retired row is not deleted by its own token', async () => {
    const { reservation } = await reserveName(testDb, 'juno', 3600);
    await testDb.$executeRaw`UPDATE handles SET state = 'retired' WHERE name = 'juno'`;
    await releaseReservation(testDb, reservation);
    expect((await testDb.handle.findUniqueOrThrow({ where: { name: 'juno' } })).state).toBe('retired');
  });

  it('releases only the row the token names', async () => {
    const one = await reserveName(testDb, 'one', 3600);
    await reserveName(testDb, 'two', 3600);
    await releaseReservation(testDb, one.reservation);
    expect(await testDb.handle.count({ where: { name: { in: ['one', 'two'] } } })).toBe(1);
  });

  it('a released token cannot be released twice, and says nothing the second time', async () => {
    const { reservation } = await reserveName(testDb, 'juno', 3600);
    await releaseReservation(testDb, reservation);
    await expect(releaseReservation(testDb, reservation)).resolves.toBeUndefined();
  });
});
