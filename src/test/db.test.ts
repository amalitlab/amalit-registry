import { afterAll, describe, expect, it } from 'vitest';
import { resetDb, testDb } from './db.js';

afterAll(() => testDb.$disconnect());

describe('resetDb', () => {
  it('empties request_ids, the table the migration made', async () => {
    await testDb.requestId.create({ data: { jti: 'j1', expiresAt: new Date('2030-01-01T00:00:00Z') } });
    expect(await testDb.requestId.count()).toBe(1);
    await resetDb();
    expect(await testDb.requestId.count()).toBe(0);
  });
});
