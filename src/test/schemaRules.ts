/**
 * U1, read from the catalogs: nothing in the schema joins a handle to an identity. Returns one line per violation, so an
 * empty list means the rule holds.
 *
 *  1. any foreign key from or to `handles`;
 *  2. any foreign key path between `handles` and `identities`, direct or through one other table;
 *  3. any table with both a name column and an identity column, matched by pattern (src/lib/handleIdentityKeys.ts: normal form,
 *     `name`/`handle`/`label` and `identity`/`digest`/`subject`/`userid`/`id`; only `servers.display_name` and
 *     `servers.handle_prefix`, in the current schema, are not name columns), read in every schema but the system ones.
 *
 * Each rule is its own function, so a test can pin one rule without the others firing beside it (#30 items 5, 6, 10).
 *
 * ALLOWED_NAME_AND_IDENTITY_TABLES holds `reissue_notes` (R14a); it was empty in R1. Only R14a and R15 may add a table to it, each with a comment that cites
 * docs/PROMISE.md.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { isIdentityKey, isNameColumn } from '../lib/handleIdentityKeys.js';

export const ALLOWED_NAME_AND_IDENTITY_TABLES: readonly string[] = [
  // Planned exception to U1 during a reissue only; named in docs/PROMISE.md, 'Two rare emergency procedures'. Emptied by reissue-close.
  'reissue_notes',
];

interface Fk {
  from: string;
  to: string;
}

const bare = (t: string): string => t.replace(/^"|"$/g, '').replace(/^[^.]*\./, '');

async function foreignKeys(db: PrismaClient): Promise<Array<{ from: string; to: string }>> {
  const fks = await db.$queryRaw<Fk[]>`
    SELECT c.conrelid::regclass::text AS "from", c.confrelid::regclass::text AS "to"
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND (c.connamespace = current_schema()::regnamespace
        OR c.confrelid IN (to_regclass('handles'), to_regclass('identities')))`;
  return fks.map((f) => ({ from: bare(f.from), to: bare(f.to) }));
}

/** Rule 1: any foreign key from or to `handles`. */
export async function findHandleForeignKeys(db: PrismaClient): Promise<string[]> {
  return (await foreignKeys(db)).filter((e) => e.from === 'handles' || e.to === 'handles').map((e) => `foreign key ${e.from} -> ${e.to} touches handles`);
}

/** Rule 2: a foreign key path between `handles` and `identities`, direct or through one other table. Undirected. */
export async function findHandleIdentityPaths(db: PrismaClient): Promise<string[]> {
  const edges = await foreignKeys(db);
  const neighbours = (t: string): string[] => edges.flatMap((e) => (e.from === t ? [e.to] : e.to === t ? [e.from] : []));
  const lines: string[] = [];
  for (const mid of neighbours('handles')) {
    if (mid === 'identities') lines.push('handles and identities are joined by a foreign key');
    else if (neighbours(mid).includes('identities')) lines.push(`handles and identities are joined through ${mid}`);
  }
  return lines;
}

/**
 * Rule 3: a table with both a name column and an identity column. Every schema but the system ones is read (a table in another
 * schema is found, named `schema.table`); a table of the current schema is named bare, and only there is `servers` the servers table.
 */
export async function findNameAndIdentityTables(db: PrismaClient): Promise<string[]> {
  const cols = await db.$queryRaw<{ schema: string; table: string; column: string; current: boolean }[]>`
    SELECT table_schema AS "schema", table_name AS "table", column_name AS "column", (table_schema = current_schema()) AS "current"
    FROM information_schema.columns
    WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_schema NOT LIKE 'pg\_%'
      AND table_name <> '_prisma_migrations'`;
  const label = (c: { schema: string; table: string; current: boolean }): string => (c.current ? c.table : `${c.schema}.${c.table}`);
  const lines: string[] = [];
  for (const table of new Set(cols.map(label))) {
    if (ALLOWED_NAME_AND_IDENTITY_TABLES.includes(table)) continue;
    const mine = cols.filter((c) => label(c) === table).map((c) => c.column);
    const name = mine.find((c) => isNameColumn(table, c));
    const identity = mine.find(isIdentityKey);
    if (name && identity) {
      lines.push(
        `table ${table} has a name column (${name}) and an identity column (${identity}). A bare "id" counts as an identity column, ` +
          'and this rule is wide on purpose (a match by pattern, so a spelling cannot slip past it): rename the column, do not widen the exemption.',
      );
    }
  }
  return lines;
}

export async function findHandleIdentityLinks(db: PrismaClient): Promise<string[]> {
  return [...(await findHandleForeignKeys(db)), ...(await findHandleIdentityPaths(db)), ...(await findNameAndIdentityTables(db))];
}
