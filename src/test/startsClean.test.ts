/**
 * #75: every test file starts from a freshly reset database (`resetBeforeFile.ts`, a setup file of `vitest.config.ts`).
 *
 * The files share one database and fourteen of them leave rows behind, so without the reset a file sees whatever ran before it.
 * This leaves a row behind, runs another file as a child with the same config (`startsClean.probe.test.ts`, which does nothing
 * outside this run), and requires that file to find the table empty. Without the setup file the child finds the row and fails.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from './db.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const vitestBin = fileURLToPath(new URL('../../node_modules/vitest/vitest.mjs', import.meta.url));

afterAll(() => testDb.$disconnect());
afterEach(() => resetDb());

/** An environment the child can run in: this run's, less what makes Vitest think it is the child of a worker. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, STARTS_CLEAN_CHILD: '1' };
  for (const key of Object.keys(env)) if (key.startsWith('VITEST')) delete env[key];
  return env;
}

describe.skipIf(!!process.env.STARTS_CLEAN_CHILD)('#75 a file starts from a reset database', () => {
  it('a row another file left in request_ids is gone when the next file starts', async () => {
    // Left behind here, committed before the child starts; the child below must not see it.
    await testDb.requestId.create({ data: { jti: 'left-behind', expiresAt: new Date('2030-01-01T00:00:00Z') } });
    expect(await testDb.requestId.count()).toBe(1);
    const r = spawnSync(process.execPath, [vitestBin, 'run', 'src/test/startsClean.probe.test.ts'], {
      cwd: root, env: childEnv(), encoding: 'utf8', timeout: 120_000,
    });
    const out = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
    expect(r.status, out.slice(-1500)).toBe(0);
    expect(out, 'the probe ran, it was not skipped').toMatch(/1 passed/);
  }, 150_000);
});
