/**
 * The probe of `startsClean.test.ts` (#75): it does something only when that test runs it as a child (`STARTS_CLEAN_CHILD`), and
 * is skipped in an ordinary run. It writes nothing; it only says what the database looks like at the start of its file.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { testDb } from './db.js';

afterAll(() => testDb.$disconnect());

describe.skipIf(!process.env.STARTS_CLEAN_CHILD)('the probe: a file as it starts', () => {
  it('finds request_ids empty and the migration\'s feed_state row there, the state resetDb() leaves', async () => {
    expect(await testDb.requestId.count()).toBe(0);
    expect(await testDb.feedState.count()).toBe(1);
  });
});
