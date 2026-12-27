/**
 * A setup file of the registry's own run (`vitest.config.ts`): every test file starts from a freshly reset database (#75).
 *
 * The files share one database and run one after another, and fourteen of them leave rows behind, so a test that reads state it
 * did not write passed or failed by the order of the files (#64). Resetting BEFORE each file, not after, keeps a killed run's
 * leftovers from reaching the next run's first file.
 *
 * The address comes from `testDatabaseUrl()` and nowhere else: it never falls back to `DATABASE_URL` and refuses a database
 * whose name does not contain "test", so this cannot empty anything but the test database. `packages/registry-client` has its own
 * config without this file: it is published and must test without the registry's database.
 */
import { afterAll, beforeAll } from 'vitest';
import { PrismaClient } from '../generated/prisma/index.js';
import { resetDb } from './db.js';
import { testDatabaseUrl } from './testDatabaseUrl.js';

const db = new PrismaClient({ datasourceUrl: testDatabaseUrl() });

beforeAll(() => resetDb(db));
// Vitest runs "after" hooks in reverse order, so this runs after a file's own `testDb.$disconnect()`; a second disconnect is harmless.
afterAll(() => db.$disconnect());
