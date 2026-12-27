import { afterAll, describe, expect, it } from 'vitest';
import { testDb } from './db.js';
import { findHandleIdentityLinks } from './schemaRules.js';

afterAll(() => testDb.$disconnect());

/** Runs `change` in a transaction, reads the finding inside it, and rolls everything back. */
async function findAfter(change: string[]): Promise<string[]> {
  const ROLLBACK = new Error('rollback');
  let found: string[] = [];
  try {
    await testDb.$transaction(async (tx) => {
      for (const sql of change) await tx.$executeRawUnsafe(sql);
      found = await findHandleIdentityLinks(tx as unknown as typeof testDb);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
  return found;
}

describe('U1', () => {
  it('holds: no relation between handles and identities', async () => {
    expect(await findHandleIdentityLinks(testDb)).toEqual([]);
  });

  it('fails when a column with a foreign key is added to handles', async () => {
    const found = await findAfter(['ALTER TABLE handles ADD COLUMN identity_id text REFERENCES identities(id)']);
    expect(found.length).toBeGreaterThanOrEqual(1);
  });

  it('fails when a table has a name column and an identity column', async () => {
    const found = await findAfter(['CREATE TABLE x (name text, identity_id text)']);
    expect(found.some((l) => l.includes('table x'))).toBe(true);
  });

  it('fails when handles and identities are joined through one other table', async () => {
    const found = await findAfter([
      'CREATE TABLE bridge (a text, b text)',
      'ALTER TABLE bridge ADD CONSTRAINT bridge_a FOREIGN KEY (a) REFERENCES identities(id)',
      'ALTER TABLE bridge ADD CONSTRAINT bridge_b FOREIGN KEY (b) REFERENCES handles(name)',
    ]);
    expect(found.some((l) => l.includes('joined through bridge'))).toBe(true);
  });

  it('names a name column of the list: handle, handle_name, old_name, new_name; and an identity column: identity, id_digest, sub', async () => {
    for (const [n, i] of [['handle', 'identity'], ['handle_name', 'id_digest'], ['old_name', 'sub'], ['new_name', 'identity_id']]) {
      const found = await findAfter([`CREATE TABLE y (${n} text, ${i} text)`]);
      expect(found.some((l) => l.includes('table y')), `${n} + ${i}`).toBe(true);
    }
  });

  it('does not count servers.display_name as a name column', async () => {
    const found = await findAfter(['CREATE TABLE z (display_name text, identity_id text)']);
    expect(found).toEqual([]);
  });
});
