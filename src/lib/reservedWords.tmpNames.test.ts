/**
 * #77 item 4: `reserveWord` refuses a `tmp-` name with `name-invalid` by `isTemporaryName`, never through the library's verdict.
 * urn-lib-js main already answers `reserved-word-slug` for `tmp-x` (0.1.0 accepts it), so after a pin bump `validateRootName('tmp-x')`
 * turns from `ok` to `reserved`. The verdict is stubbed both ways here, and the answer must not move.
 *
 * #92 item 2: a `tmp-` row made before #88 (the registry let `name-reserve` add one) must stay removable by `unreserveWord` when the
 * library reserves `tmp-` words, or it could never be removed. Any other library-reserved word still cannot be.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import type { OperatorError as OperatorErrorType } from './operatorError.js';

const verdict = vi.hoisted(() => ({ value: 'ok' as 'ok' | 'reserved' | 'invalid' }));
vi.mock('./validateRootName.js', async (original) => ({
  ...(await original<typeof import('./validateRootName.js')>()),
  validateRootName: () => verdict.value,
}));

// `src/test/resetBeforeFile.ts` imports `db.js`, which imports `reservedWords.js` for its seeds, before this file's `vi.mock` is
// registered: without a reset, `reservedWords.js` keeps the library's real verdict and every stub below is inert (#92 found that
// the #88 version of this file was). The reset makes the dynamic import below load it afresh through the mock.
vi.resetModules();
const { FIXED_RESERVED_WORDS, reserveWord, unreserveWord } = await import('./reservedWords.js');
// After the reset too: the freshly loaded code throws this class, not the one a static import above would have bound.
const { OperatorError } = await import('./operatorError.js');

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

describe('the stub reaches the code under test', () => {
  // The control: a plain word row is refused when the stubbed verdict says reserved and freed when it says ok. If the stub ever
  // stops reaching `reservedWords.js`, this fails instead of every case below passing for nothing.
  it.each([
    ['reserved', 'fixed-reserved-word'],
    ['ok', 'freed'],
  ] as const)('with the verdict %s a row for zzword is %s', async (value, expected) => {
    verdict.value = value;
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('zzword', 'reserved')`;
    const got = await testDb.$transaction((tx) => unreserveWord(tx, 'zzword')).then(() => 'freed', (e: unknown) => (e as OperatorErrorType).reason);
    expect(got).toBe(expected);
  });
});

describe.each(['ok', 'reserved'] as const)('with the library saying %s for every name', (value) => {
  it('a tmp- name is name-invalid, and no row is written', async () => {
    verdict.value = value;
    const before = await testDb.handle.count();
    const err = await testDb.$transaction((tx) => reserveWord(tx, 'tmp-x')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OperatorError);
    expect((err as OperatorErrorType).reason).toBe('name-invalid');
    expect(await testDb.handle.count()).toBe(before);
  });
});

describe.each(['ok', 'reserved'] as const)('unreserveWord with the library saying %s for every name', (value) => {
  it.each(['tmp-x', 'tmp-eu-abc123'])('removes an existing row for the temporary name %s', async (word) => {
    verdict.value = value;
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES (${word}, 'reserved')`;
    await testDb.$transaction((tx) => unreserveWord(tx, word));
    expect(await testDb.handle.count({ where: { name: word } })).toBe(0);
  });

  it('a temporary name with no row is not-a-reserved-word, not fixed-reserved-word', async () => {
    verdict.value = value;
    const err = await testDb.$transaction((tx) => unreserveWord(tx, 'tmp-x')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OperatorError);
    expect((err as OperatorErrorType).reason).toBe('not-a-reserved-word');
  });
});

describe('unreserveWord with the library reserving every name', () => {
  it('still refuses a word outside the temporary names, and keeps its row', async () => {
    verdict.value = 'reserved';
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('memory', 'reserved')`;
    const err = await testDb.$transaction((tx) => unreserveWord(tx, 'memory')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OperatorError);
    expect((err as OperatorErrorType).reason).toBe('fixed-reserved-word');
    expect(await testDb.handle.count({ where: { name: 'memory' } })).toBe(1);
  });
});

// #102: the spec fixes five words whatever the library says, so `unreserveWord` refuses them by its own list, not only through the
// library's verdict (urn-lib-js 0.1.0 reserves all five, so without this stub the `includes` check could be deleted unseen).
// The control above shows the stub is live: with the same `ok` verdict a plain word row is freed.
describe('unreserveWord with the library accepting every name', () => {
  it.each(FIXED_RESERVED_WORDS)('still refuses %s, a word the spec fixes, and keeps its row', async (word) => {
    verdict.value = 'ok';
    // `resetDb` seeds the five (and five more), so the row is there already; say so rather than assume it.
    expect(await testDb.handle.count({ where: { name: word } })).toBe(1);
    const err = await testDb.$transaction((tx) => unreserveWord(tx, word)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OperatorError);
    expect((err as OperatorErrorType).reason).toBe('fixed-reserved-word');
    expect(await testDb.handle.count({ where: { name: word } })).toBe(1);
  });
});
