import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from './db.js';

afterAll(() => testDb.$disconnect());

// A failed case must not leave its rows for the next one: before this, a failure left `j1` behind, and the next run
// stopped on a duplicate key instead of showing the real failure (#64).
afterEach(() => resetDb());

describe('resetDb', () => {
  // The test files share one database and several leave rows in `request_ids` behind them (#64), so this case counts only the row
  // it wrote before the reset: a count of the whole table there depends on which file ran before. After the reset it counts the
  // whole table, which is what `resetDb()` is for. The second case writes rows of its own first, standing in for what another
  // file left, and shows the reset empties those too.
  it.each([
    ['no row from another file', []],
    ['rows another file left behind', ['foreign-a', 'foreign-b']],
  ])('empties request_ids, the table the migration made, with %s', async (_, foreign) => {
    const expiresAt = new Date('2030-01-01T00:00:00Z');
    await testDb.requestId.createMany({ data: foreign.map((jti) => ({ jti, expiresAt })), skipDuplicates: true });
    await testDb.requestId.create({ data: { jti: 'j1', expiresAt } });
    expect(await testDb.requestId.count({ where: { jti: 'j1' } })).toBe(1);
    await resetDb();
    expect(await testDb.requestId.count()).toBe(0);
  });
});
