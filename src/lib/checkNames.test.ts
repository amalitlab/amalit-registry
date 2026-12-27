import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { checkNames } from './checkNames.js';
import { reserveName } from './reserveName.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

describe('checkNames', () => {
  it('answers free, active and taken, in the order asked', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active')`;
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-retired', 'retired')`;
    await reserveName(testDb, 'live-reservation', 3600);
    await reserveName(testDb, 'old-reservation', 3600);
    await testDb.$executeRaw`UPDATE handles SET reservation_expires_at = now() - interval '1 second' WHERE name = 'old-reservation'`;
    await testDb.$executeRaw`
      INSERT INTO handles (name, state, reservation_hash, reservation_expires_at, confirm_seal)
      VALUES ('is-pending', 'pending', decode(repeat('ab', 32), 'hex'), now() + interval '5 minutes', decode(repeat('cd', 32), 'hex'))`;
    const asked = [
      'unknown',
      'is-active',
      'live-reservation',
      'old-reservation',
      'is-pending',
      'is-retired',
      'host',
      'ama',
      'tmp-eu-abc123',
      'Upper',
    ];
    expect(await checkNames(testDb, asked)).toEqual([
      { name: 'unknown', state: 'free' },
      { name: 'is-active', state: 'active' },
      { name: 'live-reservation', state: 'taken' },
      { name: 'old-reservation', state: 'free' },
      { name: 'is-pending', state: 'taken' },
      { name: 'is-retired', state: 'taken' },
      { name: 'host', state: 'taken' },
      { name: 'ama', state: 'taken' },
      { name: 'tmp-eu-abc123', state: 'taken' },
      { name: 'Upper', error: { code: 'NAME_INVALID' } },
    ]);
  });

  it('an expired pending row is free again', async () => {
    await testDb.$executeRaw`
      INSERT INTO handles (name, state, reservation_hash, reservation_expires_at, confirm_seal)
      VALUES ('old-pending', 'pending', decode(repeat('ab', 32), 'hex'), now() - interval '1 second', decode(repeat('cd', 32), 'hex'))`;
    expect(await checkNames(testDb, ['old-pending'])).toEqual([{ name: 'old-pending', state: 'free' }]);
  });

  it('an active row stays active after its window has passed', async () => {
    await testDb.$executeRaw`
      INSERT INTO handles (name, state, reservation_hash, reservation_expires_at)
      VALUES ('done', 'active', decode(repeat('ab', 32), 'hex'), now() - interval '1 hour')`;
    expect(await checkNames(testDb, ['done'])).toEqual([{ name: 'done', state: 'active' }]);
  });

  it('writes nothing', async () => {
    const before = await testDb.handle.count();
    await checkNames(testDb, ['one', 'two', 'host']);
    expect(await testDb.handle.count()).toBe(before);
  });

  it('answers a repeated name once per time asked', async () => {
    expect(await checkNames(testDb, ['dup', 'dup'])).toEqual([
      { name: 'dup', state: 'free' },
      { name: 'dup', state: 'free' },
    ]);
  });

  it('answers none for none', async () => {
    expect(await checkNames(testDb, [])).toEqual([]);
  });
});
