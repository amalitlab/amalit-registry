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

  // #29 SECURITY F2: columns are matched by pattern, and constraints are read across schemas.
  it('fails for a name and an identity column spelled off the list', async () => {
    for (const [n, i] of [['label', 'digest'], ['handle_text', 'identity_hash'], ['name_hash', 'subject'], ['name', 'user_id'], ['name', 'id']]) {
      const found = await findAfter([`CREATE TABLE y (${n} text, ${i} text)`]);
      expect(found.some((l) => l.includes('table y')), `${n} + ${i}`).toBe(true);
    }
  });

  it('fails for a synonym pair: nick + principal, name + account_id, alias + uuid', async () => {
    for (const [n, i] of [['nick', 'principal'], ['name', 'account_id'], ['alias', 'uuid']]) {
      const found = await findAfter([`CREATE TABLE y2 (${n} text, ${i} text)`]);
      expect(found.some((l) => l.includes('table y2')), `${n} + ${i}`).toBe(true);
    }
  });

  it('fails for a name column on identities (identities.id is an identity column)', async () => {
    const found = await findAfter(['ALTER TABLE identities ADD COLUMN name text']);
    expect(found.some((l) => l.includes('table identities')), 'name on identities').toBe(true);
    const found2 = await findAfter(['ALTER TABLE handles ADD COLUMN id text']);
    expect(found2.some((l) => l.includes('table handles')), 'id on handles').toBe(true);
  });

  it('fails for a foreign key from a table in another schema to handles', async () => {
    const found = await findAfter(['CREATE SCHEMA other_u1', 'CREATE TABLE other_u1.t (a text REFERENCES public.handles(name))']);
    expect(found.some((l) => l.includes('touches handles')), 'cross-schema fk').toBe(true);
  });

  it('does not count servers.display_name as a name column', async () => {
    const found = await findAfter(['CREATE TABLE z (display_name text, identity_id text)']);
    expect(found).toEqual([]);
  });

  it('does not count servers.handle_prefix as a name column', async () => {
    const found = await findAfter(['CREATE TABLE z2 (handle_prefix text, identity_id text)']);
    expect(found).toEqual([]);
  });
});
