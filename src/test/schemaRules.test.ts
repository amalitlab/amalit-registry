import { afterAll, describe, expect, it } from 'vitest';
import { testDb } from './db.js';
import { ALLOWED_NAME_AND_IDENTITY_TABLES, findHandleForeignKeys, findHandleIdentityLinks, findHandleIdentityPaths, findNameAndIdentityTables } from './schemaRules.js';

afterAll(() => testDb.$disconnect());

/** Runs `change` in a transaction, reads the finding inside it, and rolls everything back. */
async function findAfter(change: string[], rule: (db: typeof testDb) => Promise<string[]> = findHandleIdentityLinks): Promise<string[]> {
  const ROLLBACK = new Error('rollback');
  let found: string[] = [];
  try {
    await testDb.$transaction(async (tx) => {
      for (const sql of change) await tx.$executeRawUnsafe(sql);
      found = await rule(tx as unknown as typeof testDb);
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

  // #30 item 11: the exemption is keyed on the table AND the column. By column name alone, a new table with `(handle_prefix,
  // identity_id)` or `(display_name, identity_id)` returned no line, which is what U1 forbids.
  it('does not count servers.display_name or servers.handle_prefix as name columns: the servers table passes', async () => {
    expect(await findNameAndIdentityTables(testDb)).toEqual([]);
    const found = await findAfter(['ALTER TABLE servers ADD COLUMN identity_id text'], findNameAndIdentityTables);
    expect(found.some((l) => l.includes('table servers has a name column')), 'servers.display_name beside a new identity column').toBe(false);
  });

  it('a NEW table with display_name or handle_prefix beside an identity column is found', async () => {
    for (const col of ['display_name', 'handle_prefix']) {
      const found = await findAfter([`CREATE TABLE z_${col} (${col} text, identity_id text)`]);
      expect(found.some((l) => l.includes(`table z_${col} has a name column (${col})`)), col).toBe(true);
    }
  });

  it('the exemption does not follow a `servers` table in another schema', async () => {
    const found = await findAfter(['CREATE SCHEMA other_u1', 'CREATE TABLE other_u1.servers (display_name text, identity_id text)']);
    expect(found.some((l) => l.includes('table other_u1.servers has a name column (display_name)'))).toBe(true);
  });
});

// #30 item 5: the rules are separate functions, so "through one other table" is tested on its own, and still holds if rule 1 is ever relaxed.
const BRIDGE = [
  'CREATE TABLE bridge (a text, b text)',
  'ALTER TABLE bridge ADD CONSTRAINT bridge_a FOREIGN KEY (a) REFERENCES identities(id)',
  'ALTER TABLE bridge ADD CONSTRAINT bridge_b FOREIGN KEY (b) REFERENCES handles(name)',
];

describe('U1 rule 2 on its own: a foreign key path between handles and identities', () => {
  it('finds a path through one other table, with rule 1 not consulted', async () => {
    const found = await findAfter(BRIDGE, findHandleIdentityPaths);
    expect(found).toEqual(['handles and identities are joined through bridge']);
  });

  it('finds a direct foreign key between the two tables', async () => {
    const found = await findAfter(['ALTER TABLE handles ADD COLUMN identity_id text REFERENCES identities(id)'], findHandleIdentityPaths);
    expect(found).toEqual(['handles and identities are joined by a foreign key']);
  });

  it('finds nothing in the schema as it is, and nothing for a table that touches only one of the two', async () => {
    expect(await findHandleIdentityPaths(testDb)).toEqual([]);
    const only = await findAfter(['CREATE TABLE half (a text REFERENCES identities(id))'], findHandleIdentityPaths);
    expect(only).toEqual([]);
  });

  it('is not the same finding as rule 1: the bridge trips both, each says its own thing', async () => {
    const rule1 = await findAfter(BRIDGE, findHandleForeignKeys);
    expect(rule1).toEqual(['foreign key bridge -> handles touches handles']);
    expect(rule1.some((l) => l.includes('joined'))).toBe(false);
  });
});

// #30 item 6: rule 1 (any foreign key from or to handles) was pinned by no test of its own.
describe('U1 rule 1 on its own: any foreign key from or to handles', () => {
  it('finds a foreign key from handles to another table', async () => {
    const found = await findAfter(['ALTER TABLE handles ADD COLUMN server_id text REFERENCES servers(id)'], findHandleForeignKeys);
    expect(found).toEqual(['foreign key handles -> servers touches handles']);
  });

  it('finds a foreign key to handles from another table', async () => {
    const found = await findAfter(['ALTER TABLE servers ADD COLUMN h text REFERENCES handles(name)'], findHandleForeignKeys);
    expect(found).toEqual(['foreign key servers -> handles touches handles']);
  });

  it('finds nothing in the schema as it is', async () => {
    expect(await findHandleForeignKeys(testDb)).toEqual([]);
  });
});

// #30 item 10: the columns are read across schemas, as the foreign keys are.
describe('U1 rule 3 across schemas', () => {
  it('finds a table with a name and an identity column in another schema, named with its schema', async () => {
    const found = await findAfter(['CREATE SCHEMA other_u1', 'CREATE TABLE other_u1.t (name text, identity_id text)'], findNameAndIdentityTables);
    expect(found.some((l) => l.startsWith('table other_u1.t has a name column (name) and an identity column (identity_id)'))).toBe(true);
  });

  it('names a table of the current schema bare, and does not read the system schemas', async () => {
    const found = await findAfter(['CREATE TABLE y_bare (name text, identity_id text)'], findNameAndIdentityTables);
    expect(found.filter((l) => l.startsWith('table y_bare '))).toHaveLength(1);
    expect(found.some((l) => /^table (pg_catalog|information_schema|pg_toast)/.test(l))).toBe(false);
    expect(await findNameAndIdentityTables(testDb)).toEqual([]);
  });
});

// #30 item 14: the failure line says why the rule is wide, so the next author renames the column instead of arguing with the match.
describe('U1 rule 3 failure line', () => {
  it('says a bare id counts as an identity column and that the rule is wide on purpose', async () => {
    const found = await findAfter(['CREATE TABLE y_id (name text, id text)'], findNameAndIdentityTables);
    const line = found.find((l) => l.includes('table y_id'))!;
    expect(line).toContain('an identity column (id)');
    expect(line).toMatch(/wide on purpose/);
    expect(line).toMatch(/bare "id"/);
    expect(line).toMatch(/rename the column/);
  });
});

// R14a (amalit-registry#21): the one planned exception to U1, named in docs/PROMISE.md ("Two rare emergency procedures").
describe('U1 and the reissue notes', () => {
  it('reissue_notes is the only allowed table with a name and an identity column', async () => {
    expect(ALLOWED_NAME_AND_IDENTITY_TABLES).toEqual(['reissue_notes']);
    // The table really has both, so the allow-list is what lets it pass, and nothing else in the schema needs it.
    const cols = (await testDb.$queryRaw<{ column_name: string }[]>`SELECT column_name FROM information_schema.columns WHERE table_name = 'reissue_notes'`).map((c) => c.column_name);
    expect(cols).toEqual(expect.arrayContaining(['name', 'id_digest']));
    expect(await findNameAndIdentityTables(testDb)).toEqual([]);
    expect(await findHandleIdentityLinks(testDb)).toEqual([]);
  });

  it('a second table with a name beside an identity column is still found, and reissue_notes has no foreign key to handles or identities', async () => {
    const found = await findAfter(['CREATE TABLE reissue_notes_copy (name text, id_digest bytea)']);
    expect(found.some((l) => l.includes('table reissue_notes_copy'))).toBe(true);
    const fks = await testDb.$queryRaw<{ to: string }[]>`
      SELECT c.confrelid::regclass::text AS "to" FROM pg_constraint c WHERE c.conrelid = 'reissue_notes'::regclass AND c.contype = 'f'`;
    expect(fks.map((f) => f.to)).toEqual(['servers']);
  });
});

// R15 (amalit-registry#23): the rehome notes hold a name and a server and nothing that is an identity, so they need no allow-list entry.
describe('U1 and the rehome notes', () => {
  it('rehome_notes holds no identity column, and is not on the allow-list', async () => {
    const cols = (await testDb.$queryRaw<{ column_name: string }[]>`SELECT column_name FROM information_schema.columns WHERE table_name = 'rehome_notes' ORDER BY column_name`).map((c) => c.column_name);
    expect(cols).toEqual(['name', 'server_id', 'verdict']);
    expect(ALLOWED_NAME_AND_IDENTITY_TABLES).not.toContain('rehome_notes');
    expect(await findNameAndIdentityTables(testDb)).toEqual([]);
    const fks = await testDb.$queryRaw<{ to: string }[]>`SELECT c.confrelid::regclass::text AS "to" FROM pg_constraint c WHERE c.conrelid = 'rehome_notes'::regclass AND c.contype = 'f'`;
    expect(fks.map((f) => f.to)).toEqual(['servers']);
  });
});
