import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepJob } from '../jobs/sweep.js';
import { resetDb, testDb } from '../test/db.js';
import { newClient } from '../test/serverFixtures.js';
import { RegistryError } from './errors.js';
import { SEED_RESERVED_WORDS } from './reservedWords.js';
import { reserveName } from './reserveName.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'none';
  } catch (err) {
    return err instanceof RegistryError ? err.code : 'other';
  }
};
const hash = (token: string): Buffer => createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
const expireNow = (name: string) =>
  testDb.$executeRaw`UPDATE handles SET reservation_expires_at = now() - interval '1 second' WHERE name = ${name}`;

describe('reserveName', () => {
  it('of 50 parallel reserves of one name, exactly one succeeds', async () => {
    const clients = Array.from({ length: 5 }, () => newClient());
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 50 }, (_, i) => reserveName(clients[i % 5]!, 'contested', 3600)),
      );
      const won = results.filter((r) => r.status === 'fulfilled');
      const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(49);
      expect(lost.every((r) => r.reason instanceof RegistryError && r.reason.code === 'NAME_TAKEN')).toBe(true);
      expect(await testDb.handle.count({ where: { name: 'contested' } })).toBe(1);
    } finally {
      await Promise.all(clients.map((c) => c.$disconnect()));
    }
  });

  it('a reservation left for 60 minutes frees the name, without the sweep', async () => {
    const first = await reserveName(testDb, 'juno', 3600);
    await expireNow('juno');
    const second = await reserveName(testDb, 'juno', 3600);
    expect(second.reservation).not.toBe(first.reservation);
    const row = await testDb.handle.findUniqueOrThrow({ where: { name: 'juno' } });
    expect(Buffer.from(row.reservationHash!)).toEqual(hash(second.reservation));
    expect(Buffer.from(row.reservationHash!)).not.toEqual(hash(first.reservation));
  });

  it('and with the sweep: the row is gone, then reserve succeeds', async () => {
    await reserveName(testDb, 'juno', 3600);
    await expireNow('juno');
    await sweepJob(testDb).run();
    expect(await testDb.handle.count({ where: { name: 'juno' } })).toBe(0);
    await expect(reserveName(testDb, 'juno', 3600)).resolves.toMatchObject({ reservation: expect.any(String) });
  });

  it('at 59 minutes it is still NAME_TAKEN', async () => {
    await reserveName(testDb, 'juno', 3600);
    await testDb.$executeRaw`UPDATE handles SET reservation_expires_at = now() + interval '1 minute' WHERE name = 'juno'`;
    expect(await codeOf(reserveName(testDb, 'juno', 3600))).toBe('NAME_TAKEN');
  });

  it('the window is the setting: a 120 second reservation expires 120 seconds ahead, by the database clock', async () => {
    const { expiresAt } = await reserveName(testDb, 'juno', 120);
    const [{ secs }] = await testDb.$queryRaw<{ secs: number }[]>`
      SELECT extract(epoch FROM (reservation_expires_at - now()))::float8 AS secs FROM handles WHERE name = 'juno'`;
    expect(secs).toBeGreaterThan(110);
    expect(secs).toBeLessThanOrEqual(120);
    expect(expiresAt).toBeInstanceOf(Date);
  });

  it('an expired pending row is taken over too, and its seal is cleared', async () => {
    await testDb.$executeRaw`
      INSERT INTO handles (name, state, reservation_hash, reservation_expires_at, confirm_seal)
      VALUES ('pend', 'pending', decode(repeat('ab', 32), 'hex'), now() - interval '1 second', decode(repeat('cd', 32), 'hex'))`;
    await expect(reserveName(testDb, 'pend', 3600)).resolves.toBeDefined();
    const row = await testDb.handle.findUniqueOrThrow({ where: { name: 'pend' } });
    expect(row.state).toBe('reserved');
    expect(row.confirmSeal).toBeNull();
  });

  it('a live pending row is NAME_TAKEN', async () => {
    await testDb.$executeRaw`
      INSERT INTO handles (name, state, reservation_hash, reservation_expires_at, confirm_seal)
      VALUES ('pend', 'pending', decode(repeat('ab', 32), 'hex'), now() + interval '10 minutes', decode(repeat('cd', 32), 'hex'))`;
    expect(await codeOf(reserveName(testDb, 'pend', 3600))).toBe('NAME_TAKEN');
  });

  it.each(['active', 'retired'] as const)('a name in state %s answers NAME_TAKEN, whatever its window', async (state) => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES (${`n-${state}`}, ${state}::handle_state)`;
    expect(await codeOf(reserveName(testDb, `n-${state}`, 3600))).toBe('NAME_TAKEN');
    await testDb.$executeRawUnsafe(
      `UPDATE handles SET reservation_hash = decode(repeat('ab', 32), 'hex'), reservation_expires_at = now() - interval '1 hour' WHERE name = 'n-${state}'`,
    );
    expect(await codeOf(reserveName(testDb, `n-${state}`, 3600))).toBe('NAME_TAKEN');
    expect((await testDb.handle.findUniqueOrThrow({ where: { name: `n-${state}` } })).state).toBe(state);
  });

  it.each(SEED_RESERVED_WORDS)('the seeded word %s answers NAME_TAKEN', async (word) => {
    expect(await codeOf(reserveName(testDb, word, 3600))).toBe('NAME_TAKEN');
  });

  it.each(['tmp-eu-abc123', 'tmp-x'])('the temporary name %s answers NAME_TAKEN and writes no row', async (name) => {
    expect(await codeOf(reserveName(testDb, name, 3600))).toBe('NAME_TAKEN');
    expect(await testDb.handle.count({ where: { name } })).toBe(0);
  });

  it.each([
    ['upper case', 'Juno'],
    ['65 characters', 'a'.repeat(65)],
    ['a leading dash', '-juno'],
    ['32 hex characters', 'abcdef0123456789abcdef0123456789'],
    ['a space', 'ju no'],
  ])('an invalid name (%s) answers NAME_INVALID and writes no row', async (_why, name) => {
    const before = await testDb.handle.count();
    expect(await codeOf(reserveName(testDb, name, 3600))).toBe('NAME_INVALID');
    expect(await testDb.handle.count()).toBe(before);
  });

  it('the token is 32 bytes and only its hash is stored', async () => {
    const { reservation } = await reserveName(testDb, 'juno', 3600);
    expect(reservation).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(reservation, 'base64url')).toHaveLength(32);
    const row = await testDb.handle.findUniqueOrThrow({ where: { name: 'juno' } });
    expect(Buffer.from(row.reservationHash!)).toEqual(hash(reservation));
    expect(row.state).toBe('reserved');
    const raw = await testDb.$queryRaw<{ row: string }[]>`SELECT h::text AS row FROM handles h WHERE name = 'juno'`;
    expect(raw[0]!.row).not.toContain(reservation);
    expect(raw[0]!.row).not.toContain(Buffer.from(reservation, 'base64url').toString('hex'));
  });

  it('two reservations of two names have two tokens', async () => {
    const [a, b] = await Promise.all([reserveName(testDb, 'one', 3600), reserveName(testDb, 'two', 3600)]);
    expect(a.reservation).not.toBe(b.reservation);
  });
});
