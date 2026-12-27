/**
 * The Prisma client, made once per process from the configured URL. It passes no `log` option: Prisma must not log
 * queries (U4: no database statement in a log).
 */
import { PrismaClient } from '../generated/prisma/index.js';

let client: PrismaClient | null = null;

export function getDb(databaseUrl: string): PrismaClient {
  return (client ??= new PrismaClient({ datasourceUrl: databaseUrl }));
}
