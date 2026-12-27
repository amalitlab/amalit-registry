import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { executeAdmin } from '../admin/runAdmin.js';
import { nameReserve, nameUnreserve, namesReserved } from '../admin/nameScripts.js';
import { resetDb, testDb } from '../test/db.js';
import { RegistryError } from './errors.js';
import { OperatorError } from './operatorError.js';
import { FIXED_RESERVED_WORDS, listReservedWords, reserveWord, SEED_RESERVED_WORDS, unreserveWord } from './reservedWords.js';
import { reserveName } from './reserveName.js';
import { validateRootName } from './validateRootName.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });
const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'none';
  } catch (err) {
    return err instanceof OperatorError ? err.reason : err instanceof RegistryError ? err.code : 'other';
  }
};
const inTx = <T>(fn: (tx: Parameters<Parameters<typeof testDb.$transaction>[0]>[0]) => Promise<T>) => testDb.$transaction(fn);

describe('the words', () => {
  it('the five fixed words are the first five of the seed', () => {
    expect([...FIXED_RESERVED_WORDS]).toEqual(['ama', 'hrn', 'urn', 'platform', 'server']);
    expect(SEED_RESERVED_WORDS.slice(0, 5)).toEqual([...FIXED_RESERVED_WORDS]);
  });
});

describe('a word added by name-reserve answers NAME_TAKEN until name-unreserve frees it', () => {
  it('through the operations', async () => {
    await inTx((tx) => reserveWord(tx, 'admin'));
    await expect(reserveName(testDb, 'admin', 3600)).rejects.toMatchObject({ code: 'NAME_TAKEN' });
    expect(await listReservedWords(testDb)).toContain('admin');
    await inTx((tx) => unreserveWord(tx, 'admin'));
    await expect(reserveName(testDb, 'admin', 3600)).resolves.toBeDefined();
  });

  it('through the scripts, which print ok', async () => {
    expect(await executeAdmin(nameReserve, ['--word', 'admin'], env)).toEqual({ code: 0, line: 'ok' });
    await expect(reserveName(testDb, 'admin', 3600)).rejects.toMatchObject({ code: 'NAME_TAKEN' });
    expect(await executeAdmin(nameUnreserve, ['--word', 'admin'], env)).toEqual({ code: 0, line: 'ok' });
    await expect(reserveName(testDb, 'admin', 3600)).resolves.toBeDefined();
  });

  it('the added word is a reserved row with the other three columns empty', async () => {
    await inTx((tx) => reserveWord(tx, 'admin'));
    expect(await testDb.handle.findUniqueOrThrow({ where: { name: 'admin' } })).toEqual({
      name: 'admin', state: 'reserved', reservationHash: null, reservationExpiresAt: null, confirmSeal: null,
    });
  });
});

describe('name-reserve', () => {
  it('refuses a name outside the root rule, with name-invalid', async () => {
    for (const bad of ['Admin', '-x', 'a b', 'a'.repeat(65), 'abcdef0123456789abcdef0123456789', 'cjld2cjxh0000qzrmn831i7rn']) {
      expect(await reasonOf(inTx((tx) => reserveWord(tx, bad))), bad).toBe('name-invalid');
    }
    expect(await executeAdmin(nameReserve, ['--word', 'Admin'], env)).toEqual({ code: 1, line: 'failed: name-invalid' });
  });

  it.each(['active', 'retired'] as const)('refuses a claimed name (%s), with name-claimed', async (state) => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('taken', ${state}::handle_state)`;
    expect(await reasonOf(inTx((tx) => reserveWord(tx, 'taken')))).toBe('name-claimed');
  });

  it('refuses a live reservation, with name-claimed', async () => {
    await reserveName(testDb, 'held', 3600);
    expect(await reasonOf(inTx((tx) => reserveWord(tx, 'held')))).toBe('name-claimed');
  });

  it('refuses an existing word, with name-claimed', async () => {
    expect(await reasonOf(inTx((tx) => reserveWord(tx, 'host')))).toBe('name-claimed');
  });

  // #77 item 2: no row may exist that name-unreserve cannot remove, so a word the URN library already refuses is refused here too.
  it.each(['memory', 'node', 'user', 'ama', 'server'])('refuses %s, a word the URN library reserves, with fixed-reserved-word, and writes no row and no event', async (word) => {
    const before = await testDb.handle.count();
    expect(await reasonOf(inTx((tx) => reserveWord(tx, word)))).toBe('fixed-reserved-word');
    expect(await executeAdmin(nameReserve, ['--word', word], env)).toEqual({ code: 1, line: 'failed: fixed-reserved-word' });
    expect(await testDb.handle.count()).toBe(before);
    expect(await events()).toEqual([]);
  });

  // #77 item 4: judged by isTemporaryName, so a library that one day reserves tmp- words changes nothing here.
  it.each(['tmp-x', 'tmp-eu-abc123'])('refuses the temporary name %s, with name-invalid, and writes no row and no event', async (word) => {
    const before = await testDb.handle.count();
    expect(await reasonOf(inTx((tx) => reserveWord(tx, word)))).toBe('name-invalid');
    expect(await executeAdmin(nameReserve, ['--word', word], env)).toEqual({ code: 1, line: 'failed: name-invalid' });
    expect(await testDb.handle.count()).toBe(before);
    expect(await events()).toEqual([]);
  });

  it('takes over an expired reservation by the statement reserveName uses, and writes it as a word', async () => {
    await reserveName(testDb, 'lapsed', 3600);
    await testDb.$executeRaw`UPDATE handles SET reservation_expires_at = now() - interval '1 second' WHERE name = 'lapsed'`;
    await inTx((tx) => reserveWord(tx, 'lapsed'));
    expect(await testDb.handle.findUniqueOrThrow({ where: { name: 'lapsed' } })).toEqual({
      name: 'lapsed', state: 'reserved', reservationHash: null, reservationExpiresAt: null, confirmSeal: null,
    });
  });

  it('takes over an expired pending row, and clears its seal', async () => {
    await testDb.$executeRaw`
      INSERT INTO handles (name, state, reservation_hash, reservation_expires_at, confirm_seal)
      VALUES ('lapsed-pending', 'pending', decode(repeat('ab', 32), 'hex'), now() - interval '1 second', decode(repeat('cd', 32), 'hex'))`;
    await inTx((tx) => reserveWord(tx, 'lapsed-pending'));
    expect((await testDb.handle.findUniqueOrThrow({ where: { name: 'lapsed-pending' } })).confirmSeal).toBeNull();
  });

  it('does not take over an expired ACTIVE row', async () => {
    await testDb.$executeRaw`
      INSERT INTO handles (name, state, reservation_hash, reservation_expires_at)
      VALUES ('done', 'active', decode(repeat('ab', 32), 'hex'), now() - interval '1 hour')`;
    expect(await reasonOf(inTx((tx) => reserveWord(tx, 'done')))).toBe('name-claimed');
  });

  it('a refused word leaves no row and no event', async () => {
    await executeAdmin(nameReserve, ['--word', 'host'], env);
    await executeAdmin(nameReserve, ['--word', 'Bad'], env);
    expect(await events()).toEqual([]);
  });

  it('needs --word', async () => {
    expect(await executeAdmin(nameReserve, [], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
  });
});

describe('name-unreserve', () => {
  it('deletes a word added by the operator, and a seeded one that is not fixed', async () => {
    await inTx((tx) => reserveWord(tx, 'admin'));
    await inTx((tx) => unreserveWord(tx, 'admin'));
    await inTx((tx) => unreserveWord(tx, 'hadron'));
    expect(await testDb.handle.count({ where: { name: { in: ['admin', 'hadron'] } } })).toBe(0);
  });

  it.each(['ama', 'hrn', 'urn', 'platform', 'server'])('refuses the fixed word %s with its own reason, and keeps the row', async (word) => {
    expect(await reasonOf(inTx((tx) => unreserveWord(tx, word)))).toBe('fixed-reserved-word');
    expect(await executeAdmin(nameUnreserve, ['--word', word], env)).toEqual({ code: 1, line: 'failed: fixed-reserved-word' });
    expect(await testDb.handle.count({ where: { name: word } })).toBe(1);
    expect(await listReservedWords(testDb)).toContain(word);
    expect(await events()).toEqual([]);
  });

  // #77 item 1: a word the library refuses cannot be freed, so name-unreserve says so instead of printing ok and hiding the row.
  // The seeds past the five are `ok` in urn-lib-js 0.1.0, so they can be freed. The test follows the library's verdict so that a
  // pin bump that reserves one turns the case into the refusal it should be (#92 item 3), not into a red test about nothing.
  it.each(SEED_RESERVED_WORDS.filter((w) => !FIXED_RESERVED_WORDS.includes(w)))('the seed word %s is freed when the library accepts it, and refused when it reserves it', async (word) => {
    if (validateRootName(word) === 'ok') {
      expect(await executeAdmin(nameUnreserve, ['--word', word], env)).toEqual({ code: 0, line: 'ok' });
      expect(await testDb.handle.count({ where: { name: word } })).toBe(0);
      await expect(reserveName(testDb, word, 3600)).resolves.toBeDefined();
    } else {
      expect(await executeAdmin(nameUnreserve, ['--word', word], env)).toEqual({ code: 1, line: 'failed: fixed-reserved-word' });
      expect(await testDb.handle.count({ where: { name: word } })).toBe(1);
    }
  });

  // #92 item 1: the library check runs before the DELETE, so a library-reserved word with no row is refused for what it is.
  it.each(['memory', 'node'])('%s, a word the library reserves, with no row answers fixed-reserved-word and writes no event', async (word) => {
    expect(await testDb.handle.count({ where: { name: word } })).toBe(0);
    expect(await reasonOf(inTx((tx) => unreserveWord(tx, word)))).toBe('fixed-reserved-word');
    expect(await executeAdmin(nameUnreserve, ['--word', word], env)).toEqual({ code: 1, line: 'failed: fixed-reserved-word' });
    expect(await events()).toEqual([]);
  });

  it.each(['memory', 'node', 'user', 'agent'])('refuses a row for %s, a word the URN library reserves outside the five, with fixed-reserved-word: the row stays and no event is written', async (word) => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES (${word}, 'reserved')`;
    expect(await reasonOf(inTx((tx) => unreserveWord(tx, word)))).toBe('fixed-reserved-word');
    expect(await executeAdmin(nameUnreserve, ['--word', word], env)).toEqual({ code: 1, line: 'failed: fixed-reserved-word' });
    expect(await testDb.handle.count({ where: { name: word } })).toBe(1);
    expect(await listReservedWords(testDb)).toContain(word);
    expect(await events()).toEqual([]);
  });

  it('the fixed list stays at the five the spec fixes: the library\'s other words are refused for another reason', () => {
    expect([...FIXED_RESERVED_WORDS]).toEqual(['ama', 'hrn', 'urn', 'platform', 'server']);
  });

  it.each(['active', 'retired'] as const)('refuses a row in state %s, with not-a-reserved-word', async (state) => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('taken', ${state}::handle_state)`;
    expect(await reasonOf(inTx((tx) => unreserveWord(tx, 'taken')))).toBe('not-a-reserved-word');
    expect(await testDb.handle.count({ where: { name: 'taken' } })).toBe(1);
  });

  it('refuses a reserved row with a window (a reservation is not a word)', async () => {
    await reserveName(testDb, 'held', 3600);
    expect(await reasonOf(inTx((tx) => unreserveWord(tx, 'held')))).toBe('not-a-reserved-word');
    expect(await testDb.handle.count({ where: { name: 'held' } })).toBe(1);
  });

  it('refuses a name with no row, with not-a-reserved-word', async () => {
    expect(await reasonOf(inTx((tx) => unreserveWord(tx, 'nothing')))).toBe('not-a-reserved-word');
  });

  it('a name outside the root rule is not-a-reserved-word, never a deletion', async () => {
    expect(await reasonOf(inTx((tx) => unreserveWord(tx, 'Host')))).toBe('not-a-reserved-word');
    expect(await testDb.handle.count({ where: { name: 'host' } })).toBe(1);
  });
});

describe('each script writes exactly one event row, and names-reserved writes none', () => {
  it('name-reserve and name-unreserve write one `name` event each, with the word as target and no detail', async () => {
    await executeAdmin(nameReserve, ['--word', 'admin'], env);
    await executeAdmin(nameUnreserve, ['--word', 'admin'], env);
    const rows = await events();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.action, r.targetKind, r.target, r.actor])).toEqual([
      ['name-reserve', 'name', 'admin', 'op'],
      ['name-unreserve', 'name', 'admin', 'op'],
    ]);
    expect(rows.every((r) => r.detail === null || JSON.stringify(r.detail) === '{}')).toBe(true);
  });

  it('names-reserved lists the words, sorted, and writes no event', async () => {
    await executeAdmin(nameReserve, ['--word', 'admin'], env);
    const before = (await events()).length;
    const out = await executeAdmin(namesReserved, [], env);
    expect(out.code).toBe(0);
    expect(out.line).toBe('ok');
    expect(out.more).toEqual([...SEED_RESERVED_WORDS, 'admin'].sort());
    expect((await events()).length).toBe(before);
  });

  it('names-reserved lists no reservation and no claimed name', async () => {
    await reserveName(testDb, 'held', 3600);
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('taken', 'active')`;
    const out = await executeAdmin(namesReserved, [], env);
    expect(out.more).not.toContain('held');
    expect(out.more).not.toContain('taken');
  });
});

