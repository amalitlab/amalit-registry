/**
 * U1, read from the catalogs: nothing in the schema joins a handle to an identity. Returns one line per violation, so an
 * empty list means the rule holds.
 *
 *  1. any foreign key from or to `handles`;
 *  2. any foreign key path between `handles` and `identities`, direct or through one other table;
 *  3. any table with both a name column and an identity column, matched by pattern (src/lib/handleIdentityKeys.ts: normal form,
 *     `name`/`handle`/`label` and `identity`/`digest`/`subject`/`userid`/`id`; `servers.display_name` and `servers.handle_prefix`
 *     are not name columns).
 *
 * ALLOWED_NAME_AND_IDENTITY_TABLES is EMPTY in R1. Only R14a and R15 may add a table to it, each with a comment that cites
 * docs/PROMISE.md.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { isIdentityKey, isNameColumn } from '../lib/handleIdentityKeys.js';

export const ALLOWED_NAME_AND_IDENTITY_TABLES: readonly string[] = [];

interface Fk {
  from: string;
  to: string;
}

export async function findHandleIdentityLinks(db: PrismaClient): Promise<string[]> {
  const lines: string[] = [];

  const fks = await db.$queryRaw<Fk[]>`
    SELECT c.conrelid::regclass::text AS "from", c.confrelid::regclass::text AS "to"
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND (c.connamespace = current_schema()::regnamespace
        OR c.confrelid IN (to_regclass('handles'), to_regclass('identities')))`;
  const bare = (t: string): string => t.replace(/^"|"$/g, '').replace(/^[^.]*\./, '');
  const edges = fks.map((f) => ({ from: bare(f.from), to: bare(f.to) }));

  for (const e of edges) {
    if (e.from === 'handles' || e.to === 'handles') lines.push(`foreign key ${e.from} -> ${e.to} touches handles`);
  }

  // Undirected: a path of one or two foreign keys between handles and identities.
  const neighbours = (t: string): string[] =>
    edges.flatMap((e) => (e.from === t ? [e.to] : e.to === t ? [e.from] : []));
  for (const mid of neighbours('handles')) {
    if (mid === 'identities') lines.push('handles and identities are joined by a foreign key');
    else if (neighbours(mid).includes('identities')) lines.push(`handles and identities are joined through ${mid}`);
  }

  const cols = await db.$queryRaw<{ table: string; column: string }[]>`
    SELECT table_name AS "table", column_name AS "column"
    FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name <> '_prisma_migrations'`;
  const tables = new Set(cols.map((c) => c.table));
  for (const table of tables) {
    if (ALLOWED_NAME_AND_IDENTITY_TABLES.includes(table)) continue;
    const mine = cols.filter((c) => c.table === table).map((c) => c.column);
    const name = mine.find(isNameColumn);
    const identity = mine.find(isIdentityKey);
    if (name && identity) lines.push(`table ${table} has a name column (${name}) and an identity column (${identity})`);
  }
  return lines;
}
