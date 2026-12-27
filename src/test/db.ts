/** Test helper: one Prisma client on the test database, and `resetDb()`. */
import { PrismaClient } from '../generated/prisma/index.js';
import { SEED_RESERVED_WORDS } from '../lib/reservedWords.js';

export const testDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

/**
 * Empties every table of the schema but Prisma's migration ledger, then restores what the migration seeds: the one
 * `feed_state` row and the reserved words.
 */
export async function resetDb(db: PrismaClient = testDb): Promise<void> {
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT quote_ident(tablename) AS name FROM pg_tables
    WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'`;
  if (rows.length === 0) return;
  await db.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => r.name).join(', ')} RESTART IDENTITY CASCADE`);
  await db.$executeRaw`INSERT INTO feed_state (id) VALUES (1)`;
  await db.handle.createMany({ data: SEED_RESERVED_WORDS.map((name) => ({ name, state: 'reserved' as const })) });
}
