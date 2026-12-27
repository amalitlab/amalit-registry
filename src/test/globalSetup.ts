/**
 * Applies prisma/migrations to the test database once per run, with `prisma migrate deploy` (never `db push`, which
 * would skip the checks later slices write in migration SQL).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testDatabaseUrl } from './testDatabaseUrl.js';

export default function setup(): void {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const prisma = fileURLToPath(new URL('../../node_modules/.bin/prisma', import.meta.url));
  const r = spawnSync(prisma, ['migrate', 'deploy'], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    // The test database only: its output may be shown.
    throw new Error(`prisma migrate deploy failed (exit ${r.status}) on the test database\n${r.stdout}\n${r.stderr}`);
  }
}
