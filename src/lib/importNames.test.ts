/** R11 (amalit-registry#19): `importNames` loads names as `retired` or `reserved`, before the first server joins. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepJob } from '../jobs/sweep.js';
import { resetDb, testDb } from '../test/db.js';
import { checkNames } from './checkNames.js';
import { importNames } from './importNames.js';
import { RegistryError } from './errors.js';
import { listReservedWords, unreserveWord, FIXED_RESERVED_WORDS } from './reservedWords.js';
import { reserveName } from './reserveName.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const load = (names: Iterable<string>, as: 'retired' | 'reserved' = 'retired', skipInvalid = false) =>
  testDb.$transaction((tx) => importNames(tx, { names, as, skipInvalid }), { timeout: 60_000 });
const generated = (n: number): string[] => Array.from({ length: n }, (_, i) => `import-test-${i + 1}`);
const state = async (name: string) => (await testDb.$queryRaw<{ s: string }[]>`SELECT state::text AS s FROM handles WHERE name = ${name}`)[0]?.s ?? null;
/** What the table holds, as one checksum of `name, state` ordered by name. */
const checksum = async () => (await testDb.$queryRaw<{ c: string }[]>`SELECT md5(coalesce(string_agg(name || ':' || state::text, ',' ORDER BY name COLLATE "C"), '')) AS c FROM handles`)[0]!.c;
const windowsSet = async () => Number((await testDb.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM handles WHERE reservation_hash IS NOT NULL OR reservation_expires_at IS NOT NULL OR confirm_seal IS NOT NULL`)[0]!.n);
const SEAL = `decode(repeat('ab', 32), 'hex')`;

describe('a file of names loads', () => {
  it('10,000 generated names load as retired, with the three window columns empty', async () => {
    const seeded = await testDb.handle.count();
    const out = await load(generated(10_000));
    expect(out).toMatchObject({ loaded: true, inserted: 10_000, takenOver: 0, present: 0, invalid: [], conflicts: [] });
    expect(await testDb.handle.count({ where: { state: 'retired' } })).toBe(10_000);
    expect(await testDb.handle.count()).toBe(seeded + 10_000);
    expect(await windowsSet()).toBe(0);
  });

  it('a second run of the same file changes nothing', async () => {
    const names = generated(10_000);
    await load(names);
    const before = await checksum();
    const out = await load(names);
    expect(out).toMatchObject({ loaded: true, inserted: 0, takenOver: 0, present: 10_000, invalid: [], conflicts: [] });
    expect(await checksum()).toBe(before);
  });

  it('trims each name, skips empty lines and # lines, and counts the lines it read', async () => {
    const out = await load(['  alpha-one  ', '', '# a comment', 'beta-two\r', '\t', 'gamma-three']);
    expect(out).toMatchObject({ inserted: 3, invalid: [], conflicts: [], lines: 6 });
    expect(await state('alpha-one')).toBe('retired');
    expect(await state('beta-two')).toBe('retired');
  });

  it('takes any iterable, not only an array', async () => {
    function* names() { yield 'from-gen-1'; yield 'from-gen-2'; }
    expect(await load(names())).toMatchObject({ inserted: 2 });
  });

  it('a name twice in one file is loaded once, and the second line counts as present', async () => {
    const out = await load(['twice-here', 'other-name', 'twice-here']);
    expect(out).toMatchObject({ inserted: 2, present: 1, invalid: [], conflicts: [] });
  });
});

describe('an imported name is taken like any retired name', () => {
  it('answers NAME_TAKEN on reserve and taken on check', async () => {
    await load(['gone-name']);
    await expect(testDb.$transaction((tx) => reserveName(tx, 'gone-name', 900))).rejects.toThrow(new RegistryError('NAME_TAKEN'));
    expect(await testDb.$transaction((tx) => checkNames(tx, ['gone-name']))).toEqual([{ name: 'gone-name', state: 'taken' }]);
  });
});

describe('--as reserved', () => {
  it('loads reserved words: listReservedWords shows them, and unreserveWord frees one', async () => {
    const out = await load(['word-one', 'word-two'], 'reserved');
    expect(out).toMatchObject({ inserted: 2, invalid: [], conflicts: [] });
    expect(await listReservedWords(testDb)).toEqual(expect.arrayContaining(['word-one', 'word-two']));
    await testDb.$transaction((tx) => unreserveWord(tx, 'word-one'));
    expect(await state('word-one')).toBeNull();
    expect(await state('word-two')).toBe('reserved');
    expect(await windowsSet()).toBe(0);
  });

  it('counts the words the URN library already reserves as invalid (fixed-reserved-word, as reserveWord does), by line', async () => {
    const out = await load(['fine-word', FIXED_RESERVED_WORDS[0]!, FIXED_RESERVED_WORDS[2]!, 'another-fine'], 'reserved', true);
    expect(out).toMatchObject({ loaded: true, inserted: 2, invalid: [2, 3] });
    expect(await state('fine-word')).toBe('reserved');
    expect(await state('another-fine')).toBe('reserved');
  });

  it('and without skipInvalid such a word stops the import and loads nothing', async () => {
    const before = await checksum();
    expect(await load(['fine-word', 'ama'], 'reserved')).toMatchObject({ loaded: false, invalid: [2] });
    expect(await checksum()).toBe(before);
  });

  it('with --as retired the same words are valid, and loaded (a retired row for a reserved word is harmless)', async () => {
    // resetDb seeds `ama` and `urn` as reserved words; take them out so the import has something to load.
    await testDb.$executeRaw`DELETE FROM handles WHERE name IN ('ama', 'urn')`;
    const out = await load(['ama', 'urn', 'plain-one']);
    expect(out).toMatchObject({ inserted: 3, invalid: [], conflicts: [] });
    expect(await state('ama')).toBe('retired');
  });

  it('a seeded reserved word under --as retired is a conflict, left as it is', async () => {
    expect(await load(['ama'])).toMatchObject({ inserted: 0, present: 0, conflicts: [1] });
    expect(await state('ama')).toBe('reserved');
  });

  it('a name that is already a reserved word is present, not a conflict', async () => {
    await load(['word-one'], 'reserved');
    expect(await load(['word-one'], 'reserved')).toMatchObject({ inserted: 0, present: 1, conflicts: [] });
  });

  it('an existing row in another state is a conflict, left as it is', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active'), ('is-retired', 'retired')`;
    const out = await load(['is-active', 'is-retired', 'fresh-word'], 'reserved');
    expect(out).toMatchObject({ inserted: 1, present: 0, conflicts: [1, 2] });
    expect(await state('is-active')).toBe('active');
    expect(await state('is-retired')).toBe('retired');
  });
});

describe('--as reserved over a reservation', () => {
  it('a live reservation is a conflict, not "already a word": it has a window, a word has none', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('being-held', 'reserved', ${SEAL}, now() + interval '1 hour')`);
    const out = await load(['being-held'], 'reserved');
    expect(out).toMatchObject({ inserted: 0, takenOver: 0, present: 0, conflicts: [1] });
    expect(await windowsSet()).toBe(1);
    expect(await listReservedWords(testDb)).not.toContain('being-held');
  });

  it('an expired reservation is taken over and becomes a word, with no window', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('was-held', 'reserved', ${SEAL}, now() - interval '1 hour')`);
    const out = await load(['was-held'], 'reserved');
    expect(out).toMatchObject({ inserted: 0, takenOver: 1, present: 0, conflicts: [] });
    expect(await listReservedWords(testDb)).toContain('was-held');
    expect(await windowsSet()).toBe(0);
  });
});

describe('--as retired over a name that is already in the table (the gate\'s condition 1)', () => {
  it('an expired reservation is taken over, as takeNameRow does, and ends retired with the window cleared', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('was-held', 'reserved', ${SEAL}, now() - interval '1 hour')`);
    const out = await load(['was-held']);
    expect(out).toMatchObject({ inserted: 0, takenOver: 1, present: 0, conflicts: [] });
    expect(await state('was-held')).toBe('retired');
    expect(await windowsSet()).toBe(0);
  });

  it('an expired pending reservation is taken over too, and its seal goes with it', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at, confirm_seal) VALUES ('was-pending', 'pending', ${SEAL}, now() - interval '1 hour', ${SEAL})`);
    const out = await load(['was-pending']);
    expect(out).toMatchObject({ takenOver: 1, conflicts: [] });
    expect(await state('was-pending')).toBe('retired');
    expect(await windowsSet()).toBe(0);
  });

  it('a live reservation is left alone and reported as a conflict, by line, not as present', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('being-held', 'reserved', ${SEAL}, now() + interval '1 hour')`);
    const out = await load(['new-name', 'being-held']);
    expect(out).toMatchObject({ inserted: 1, takenOver: 0, present: 0, conflicts: [2] });
    expect(await state('being-held')).toBe('reserved');
    expect(await windowsSet()).toBe(1);
  });

  it('an active name is left active and reported as a conflict, not as present', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active')`;
    const out = await load(['is-active']);
    expect(out).toMatchObject({ inserted: 0, present: 0, conflicts: [1] });
    expect(await state('is-active')).toBe('active');
  });

  it('a reserved word is left a reserved word and reported as a conflict', async () => {
    await load(['a-word'], 'reserved');
    const out = await load(['a-word']);
    expect(out).toMatchObject({ inserted: 0, present: 0, conflicts: [1] });
    expect(await state('a-word')).toBe('reserved');
    expect(await listReservedWords(testDb)).toContain('a-word');
  });

  it('a name that is already retired is present', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('gone-already', 'retired')`;
    expect(await load(['gone-already'])).toMatchObject({ inserted: 0, present: 1, conflicts: [] });
  });

  it('a conflicting name twice in one file is reported at both lines', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active')`;
    expect(await load(['is-active', 'x-other-1', 'is-active'])).toMatchObject({ inserted: 1, conflicts: [1, 3] });
  });
});

describe('line numbers hold across batches of 1,000', () => {
  it('a conflict and an invalid line past the first batch are reported at their line in the file', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active-late', 'active')`;
    const names = generated(2_600);
    names[1_499] = 'is-active-late'; // line 1,500: second batch
    names[2_499] = 'Not Valid'; // line 2,500: third batch
    const out = await load(names, 'retired', true);
    expect(out).toMatchObject({ loaded: true, inserted: 2_598, present: 0, invalid: [2_500], conflicts: [1_500], lines: 2_600 });
  });

  it('a taken-over name past the first batch is counted once', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('was-held-late', 'reserved', ${SEAL}, now() - interval '1 hour')`);
    const names = generated(2_100);
    names[2_050] = 'was-held-late';
    expect(await load(names)).toMatchObject({ inserted: 2_099, takenOver: 1, conflicts: [] });
  });
});

describe('an invalid line', () => {
  it('stops the import and loads nothing; the result names the line', async () => {
    const before = await checksum();
    const out = await load(['good-one', 'good-two', 'Bad Name', 'good-three']);
    expect(out).toMatchObject({ loaded: false, inserted: 0, present: 0, invalid: [3] });
    expect(await checksum()).toBe(before);
  });

  it('with skipInvalid the other lines load', async () => {
    const out = await load(['good-one', 'good-two', 'Bad Name', 'good-three'], 'retired', true);
    expect(out).toMatchObject({ loaded: true, inserted: 3, invalid: [3] });
    expect(await state('good-three')).toBe('retired');
  });

  it('upper case, a tmp- name and an id-shaped name are invalid, and nothing is lower-cased for the operator', async () => {
    const out = await load(['Upper', 'tmp-abc', '0123456789abcdef0123456789abcdef', 'fine-name'], 'retired', true);
    expect(out).toMatchObject({ inserted: 1, invalid: [1, 2, 3] });
    expect(await state('upper')).toBeNull();
    expect(await state('tmp-abc')).toBeNull();
  });

  it('line numbers count the blank and the comment lines too', async () => {
    const out = await load(['', '# note', 'ok-one', '', 'BAD'], 'retired', true);
    expect(out).toMatchObject({ inserted: 1, invalid: [5], lines: 5 });
  });
});

describe('what an import never does', () => {
  it('the sweep leaves imported rows alone', async () => {
    await load(['kept-retired']);
    await load(['kept-word'], 'reserved');
    const before = await checksum();
    await sweepJob(testDb).run();
    expect(await checksum()).toBe(before);
    expect(await state('kept-retired')).toBe('retired');
    expect(await state('kept-word')).toBe('reserved');
  });

  it('writes no row of identities, and no operator event (the script writes that)', async () => {
    await load(generated(50));
    expect(await testDb.identity.count()).toBe(0);
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('an import that throws leaves the table as it was (one transaction)', async () => {
    const before = await checksum();
    await expect(
      testDb.$transaction(async (tx) => {
        await importNames(tx, { names: generated(2_500), as: 'retired' });
        throw new Error('stop');
      }, { timeout: 60_000 }),
    ).rejects.toThrow('stop');
    expect(await checksum()).toBe(before);
  });
});
