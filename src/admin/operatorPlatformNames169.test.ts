/**
 * amalit-registry#169 (Xan's ruling): the operator scripts judge the platform-name rule (`lib/platformNames.ts`) where they write `handles`.
 *  (a) `names-import --as retired` of a covered name is allowed (it only adds a refusal);
 *  (b) `names-import --as reserved` of a covered name is allowed and LISTED by line number in the output (a word row no confirm can reach);
 *  (c) `name-restore` of a covered name as `active` is refused (`platform-name-reserved`, nothing written, no event), unless the name is one the
 *      platform's own organization may claim (`hadronmemory.com`, `amalit.ai`) and the operator has named a joined server for it
 *      (`can_claim_platform_roots`, #152). Its old name, `--retire`, may be a covered name: that only adds a refusal.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { holdRestoreState } from '../lib/restoreHost.js';
import { resetDb, testDb } from '../test/db.js';
import { seedServer } from '../test/serverFixtures.js';
import { namesImport } from './namesImportScript.js';
import { executeAdmin } from './runAdmin.js';
import { nameRestore } from './restoreScripts.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());
let host: Awaited<ReturnType<typeof holdRestoreState>> | null = null;
afterEach(async () => { await host?.release(); host = null; });

const open = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
const restoring = { ...open, RESTORE_STATE: 'true' };
const dir = mkdtempSync(join(tmpdir(), 'reg-169-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const fileOf = (text: string): string => {
  const p = join(dir, `n-${Math.random().toString(16).slice(2)}.txt`);
  writeFileSync(p, text);
  return p;
};
const importAs = (text: string, as: 'retired' | 'reserved') => executeAdmin(namesImport, ['--file', fileOf(text), '--as', as], open);
const stdin = (text: string) => async () => text;
const state = async (name: string) => (await testDb.$queryRaw<{ s: string }[]>`SELECT state::text AS s FROM handles WHERE name = ${name}`)[0]?.s ?? null;
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });
const platformServer = async (serverState: 'joined' | 'suspended' = 'joined') => {
  await seedServer(testDb, 'hq', serverState);
  await testDb.server.update({ where: { id: 'hq' }, data: { canClaimPlatformRoots: true } });
};
const COVERED = ['amalit.com', 'eu.amalit.ai', 'us.amalit.ai', 'foo.amalit.com'];

describe('names-import (#169 a, b)', () => {
  it('(a) loads a covered name as retired, and says nothing of it: a retired row only adds a refusal', async () => {
    const out = await importAs(`${COVERED.join('\n')}\nordinary-name\n`, 'retired');
    expect(out).toMatchObject({ code: 0, line: 'ok' });
    for (const name of [...COVERED, 'ordinary-name']) expect(await state(name), name).toBe('retired');
    expect(out.more).toBeDefined();
    expect(out.more!.join('\n')).not.toMatch(/platform/);
  });

  it('(b) loads a covered name as reserved, and LISTS its line number (lines, never the name)', async () => {
    const out = await importAs('ordinary-word\namalit.com\n# a comment\neu.amalit.ai\nhadronmemory.com\n', 'reserved');
    expect(out).toMatchObject({ code: 0, line: 'ok' });
    for (const name of ['amalit.com', 'eu.amalit.ai', 'hadronmemory.com', 'ordinary-word']) expect(await state(name), name).toBe('reserved');
    expect(out.more).toEqual(expect.arrayContaining(['platform-covered: 3', 'platform-covered lines: 2 4 5']));
    expect(JSON.stringify(out)).not.toMatch(/amalit|hadronmemory/);
  });

  it('(b) no covered name, no platform line in the output', async () => {
    const out = await importAs('ordinary-word\nsecond-word\n', 'reserved');
    expect(out.more).toBeDefined();
    expect(out.more!.join('\n')).not.toMatch(/platform/);
  });

  it('(b) --dry-run lists the covered lines too and writes nothing', async () => {
    const out = await executeAdmin(namesImport, ['--file', fileOf('amalit.com\nordinary-word\n'), '--as', 'reserved', '--dry-run'], open);
    expect(out.more).toEqual(expect.arrayContaining(['platform-covered: 1', 'platform-covered lines: 1', 'dry-run: nothing was written']));
    expect(await state('amalit.com')).toBeNull();
  });

  it('(b) a covered line that is not loaded (an invalid one) is not listed', async () => {
    const out = await executeAdmin(namesImport, ['--file', fileOf('Amalit.com\namalit.com\n'), '--as', 'reserved', '--skip-invalid'], open);
    expect(out.more).toEqual(expect.arrayContaining(['invalid lines: 1', 'platform-covered: 1', 'platform-covered lines: 2']));
  });
});

describe('names-import: the covered lines (#179)', () => {
  it('a covered name twice in a reserved file is listed once, by its first line; the second line is still present', async () => {
    const out = await importAs('amalit.com\nordinary-word\namalit.com\neu.amalit.ai\n', 'reserved');
    expect(out).toMatchObject({ code: 0, line: 'ok' });
    expect(out.more).toEqual(expect.arrayContaining(['present: 1', 'platform-covered: 2', 'platform-covered lines: 1 4']));
    expect(await state('amalit.com')).toBe('reserved');
  });

  it('an import an invalid line stopped loads nothing and lists no covered line, and no covered count', async () => {
    const out = await importAs('amalit.com\nAmalit.com\neu.amalit.ai\n', 'reserved');
    expect(out.code).not.toBe(0);
    expect(out.line).toBe('failed: names-invalid');
    expect(out.more).toEqual(expect.arrayContaining(['invalid lines: 2']));
    expect(out.more!.join('\n')).not.toMatch(/platform/);
    expect(await state('amalit.com')).toBeNull();
  });

  it('with --skip-invalid the load ran, so the covered lines are listed', async () => {
    const out = await executeAdmin(namesImport, ['--file', fileOf('amalit.com\nAmalit.com\neu.amalit.ai\n'), '--as', 'reserved', '--skip-invalid'], open);
    expect(out.more).toEqual(expect.arrayContaining(['invalid lines: 2', 'platform-covered: 2', 'platform-covered lines: 1 3']));
  });
});

describe('name-restore (#169 c)', () => {
  beforeEach(async () => { host = await holdRestoreState(); });

  it.each(COVERED)('(c) refuses %s as active: platform-name-reserved, no row, no event', async (name) => {
    const out = await executeAdmin(nameRestore, ['--name', name], restoring);
    expect(out).toEqual({ code: 1, line: 'failed: platform-name-reserved' });
    expect(await state(name)).toBeNull();
    expect(await events()).toEqual([]);
  });

  it('(c) refuses the covered names the platform organization may claim too, while no server is named for it', async () => {
    for (const name of ['hadronmemory.com', 'amalit.ai']) {
      expect(await executeAdmin(nameRestore, ['--name', name], restoring), name).toEqual({ code: 1, line: 'failed: platform-name-reserved' });
      expect(await state(name), name).toBeNull();
    }
  });

  it('(c) with a joined server named for the platform roots, hadronmemory.com and amalit.ai are put back; every other covered name is still refused', async () => {
    await platformServer();
    expect(await executeAdmin(nameRestore, ['--name', 'hadronmemory.com'], restoring)).toEqual({ code: 0, line: 'ok' });
    expect(await executeAdmin(nameRestore, ['--name', 'amalit.ai'], restoring)).toEqual({ code: 0, line: 'ok' });
    expect(await state('hadronmemory.com')).toBe('active');
    expect(await state('amalit.ai')).toBe('active');
    for (const name of COVERED) {
      expect(await executeAdmin(nameRestore, ['--name', name], restoring), name).toEqual({ code: 1, line: 'failed: platform-name-reserved' });
      expect(await state(name), name).toBeNull();
    }
  });

  it('(c) a joined server that is NOT flagged does not count as the named one: both claimable names are still refused', async () => {
    await seedServer(testDb, 'plain', 'joined');
    for (const name of ['hadronmemory.com', 'amalit.ai']) {
      expect(await executeAdmin(nameRestore, ['--name', name], restoring), name).toEqual({ code: 1, line: 'failed: platform-name-reserved' });
      expect(await state(name), name).toBeNull();
    }
  });

  it('(c) a server that is not joined does not count as the named one', async () => {
    await platformServer('suspended');
    expect(await executeAdmin(nameRestore, ['--name', 'hadronmemory.com'], restoring)).toEqual({ code: 1, line: 'failed: platform-name-reserved' });
    expect(await state('hadronmemory.com')).toBeNull();
  });

  it('(c) one covered line in a batch refuses the whole pass: nothing is written, no event', async () => {
    const out = await executeAdmin(nameRestore, ['--batch'], restoring, stdin('alice\nzed\namalit.com\n'));
    expect(out).toEqual({ code: 1, line: 'failed: platform-name-reserved' });
    expect(await state('alice')).toBeNull();
    expect(await state('zed')).toBeNull();
    expect(await events()).toEqual([]);
  });

  it('(c) the old name, --retire, may be a covered name: it is stored as retired', async () => {
    const out = await executeAdmin(nameRestore, ['--name', 'new-name', '--retire', 'eu.amalit.ai'], restoring);
    expect(out).toEqual({ code: 0, line: 'ok' });
    expect(await state('new-name')).toBe('active');
    expect(await state('eu.amalit.ai')).toBe('retired');
  });

  it('(c) a covered name with a covered old name is refused for the new name, and nothing is written', async () => {
    const out = await executeAdmin(nameRestore, ['--name', 'eu.amalit.ai', '--retire', 'foo.amalit.com'], restoring);
    expect(out).toEqual({ code: 1, line: 'failed: platform-name-reserved' });
    expect(await state('eu.amalit.ai')).toBeNull();
    expect(await state('foo.amalit.com')).toBeNull();
  });

  it('an ordinary name is put back as before', async () => {
    expect(await executeAdmin(nameRestore, ['--name', 'alice'], restoring)).toEqual({ code: 0, line: 'ok' });
    expect(await state('alice')).toBe('active');
  });
});
