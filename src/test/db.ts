/** Test helper: one Prisma client on the test database, and `resetDb()`. */
import { PrismaClient } from '../generated/prisma/index.js';

export const testDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

/** Empties every table of the schema but Prisma's migration ledger. Later slices extend it to restore seeded rows. */
export async function resetDb(db: PrismaClient = testDb): Promise<void> {
  const rows = await db.$queryRaw<{ name: string }[]>`
    SELECT quote_ident(tablename) AS name FROM pg_tables
    WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'`;
  if (rows.length === 0) return;
  await db.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => r.name).join(', ')} RESTART IDENTITY CASCADE`);
}
