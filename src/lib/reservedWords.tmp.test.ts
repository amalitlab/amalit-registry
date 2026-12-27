/**
 * #77 item 4: `reserveWord` refuses a `tmp-` name with `name-invalid` by `isTemporaryName`, never through the library's verdict.
 * urn-lib-js main already answers `reserved-word-slug` for `tmp-x` (0.1.0 accepts it), so after a pin bump `validateRootName('tmp-x')`
 * turns from `ok` to `reserved`. The verdict is stubbed both ways here, and the answer must not move.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { OperatorError } from './operatorError.js';

const verdict = vi.hoisted(() => ({ value: 'ok' as 'ok' | 'reserved' | 'invalid' }));
vi.mock('./validateRootName.js', async (original) => ({
  ...(await original<typeof import('./validateRootName.js')>()),
  validateRootName: () => verdict.value,
}));

const { reserveWord } = await import('./reservedWords.js');

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

describe.each(['ok', 'reserved'] as const)('with the library saying %s for every name', (value) => {
  it('a tmp- name is name-invalid, and no row is written', async () => {
    verdict.value = value;
    const before = await testDb.handle.count();
    const err = await testDb.$transaction((tx) => reserveWord(tx, 'tmp-x')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OperatorError);
    expect((err as OperatorError).reason).toBe('name-invalid');
    expect(await testDb.handle.count()).toBe(before);
  });
});
