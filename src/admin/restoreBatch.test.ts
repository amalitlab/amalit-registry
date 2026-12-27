/**
 * R12a round 2 (amalit-registry#118, PRIVACY P2-1): `name-restore --batch` puts back a whole pass of names in ONE transaction, from
 * stdin, sorted, with ONE event that counts them, so no restored name is tied to its own time or to the id restored next to it
 * (the database links rows by `xmin` and `created_at`). Also the script checks the host's restore state (BLIND P2).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { holdRestoreState } from '../lib/restoreHost.js';
import { executeAdmin } from './runAdmin.js';
import { identityRestore, nameRestore } from './restoreScripts.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());
const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op', RESTORE_STATE: 'true' };
let host: Awaited<ReturnType<typeof holdRestoreState>> | null = null;
afterEach(async () => { await host?.release(); host = null; });
const inRestoreState = async () => { host = await holdRestoreState(); };
const stdin = (text: string) => async () => text;
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });
// The seeded reserved words stay in `handles`; only what a test puts back is looked at.
const states = async () => Object.fromEntries((await testDb.handle.findMany({ where: { state: { not: 'reserved' } } })).map((h) => [h.name, h.state]));

describe('name-restore --batch', () => {
  beforeEach(inRestoreState);

  it('puts back every name of the pass, a line being a name or a name and the old name it replaced', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('old-one', 'active')`;
    const out = await executeAdmin(nameRestore, ['--batch'], env, stdin('zed\nalice\nnew-one old-one\n'));
    expect(out).toEqual({ code: 0, line: 'ok' });
    expect(await states()).toEqual({ alice: 'active', zed: 'active', 'new-one': 'active', 'old-one': 'retired' });
  });

  it('writes ONE event with counts and no name: restored 3, retired 1', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('old-one', 'active')`;
    await executeAdmin(nameRestore, ['--batch'], env, stdin('zed\nalice\nnew-one old-one\n'));
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'name-restore', targetKind: 'names', target: 'active', detail: { restored: 3, retired: 1 } });
    expect(JSON.stringify({ ...e, id: undefined })).not.toMatch(/alice|zed|new-one|old-one/);
  });

  it('every name and the event of a pass share ONE transaction id and ONE time (nothing ties a name to its own moment)', async () => {
    await executeAdmin(nameRestore, ['--batch'], env, stdin('alice\nbob\ncarol\ndave\n'));
    const rows = await testDb.$queryRaw<{ xmin: string; n: bigint }[]>`SELECT h.xmin::text AS xmin, count(*) AS n FROM handles h WHERE h.state <> 'reserved' GROUP BY h.xmin`;
    expect(rows).toHaveLength(1);
    const joined = await testDb.$queryRaw<{ name: string }[]>`SELECT h.name FROM handles h JOIN operator_events e ON e.xmin = h.xmin WHERE e.action = 'name-restore' AND h.state <> 'reserved'`;
    expect(joined).toHaveLength(4); // the whole pass: the join says nothing per name
  });

  it('writes the names sorted, whatever the order of the input (the order of a server report is not kept)', async () => {
    await executeAdmin(nameRestore, ['--batch'], env, stdin('zed\nmike\nalice\nbob\n'));
    const physical = await testDb.$queryRaw<{ name: string }[]>`SELECT name FROM handles WHERE state <> 'reserved' ORDER BY ctid`;
    expect(physical.map((r) => r.name)).toEqual(['alice', 'bob', 'mike', 'zed']);
  });

  it('one bad line rolls the whole pass back: no name, no event', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('taken', 'active')`;
    for (const text of ['alice\ntaken\n', 'alice\nBad Name\n', 'alice\nalice\n', 'alice a b\n']) {
      expect((await executeAdmin(nameRestore, ['--batch'], env, stdin(text))).code, JSON.stringify(text)).toBe(1);
    }
    expect(await states()).toEqual({ taken: 'active' });
    expect(await events()).toEqual([]);
  });

  it('refuses an empty pass, and --batch beside --name or --retire; blank lines and a trailing newline are fine', async () => {
    for (const argv of [['--batch', '--name', 'a'], ['--batch', '--retire', 'a']]) {
      expect((await executeAdmin(nameRestore, argv, env, stdin('alice\n'))).code, argv.join(' ')).toBe(1);
    }
    expect((await executeAdmin(nameRestore, ['--batch'], env, stdin(''))).code).toBe(1);
    expect((await executeAdmin(nameRestore, ['--batch'], env, stdin('\n\n  \n'))).code).toBe(1);
    expect((await executeAdmin(nameRestore, ['--batch'], env, stdin('\nalice\n\nbob\n'))).code).toBe(0);
    expect(await states()).toEqual({ alice: 'active', bob: 'active' });
  });

  it('prints nothing of what it read: only ok or the refusal word', async () => {
    const bad = await executeAdmin(nameRestore, ['--batch'], env, stdin('alice\nBad Name\n'));
    expect(JSON.stringify(bad)).not.toMatch(/alice|Bad/);
  });

  it('the single form (--name, --retire) is still a batch of one, with the same counts', async () => {
    await executeAdmin(nameRestore, ['--name', 'alice'], env);
    expect((await events())[0]).toMatchObject({ detail: { restored: 1, retired: 0 } });
  });
});

describe('the scripts check the HOST, not only their own environment', () => {
  it('RESTORE_STATE=true in the shell is not enough: with no host in the restore state both scripts refuse and write nothing', async () => {
    expect(await executeAdmin(nameRestore, ['--name', 'alice'], env)).toEqual({ code: 1, line: 'failed: not-in-restore-state' });
    expect(await executeAdmin(nameRestore, ['--batch'], env, stdin('alice\n'))).toEqual({ code: 1, line: 'failed: not-in-restore-state' });
    expect(await executeAdmin(identityRestore, ['--id', '0123456789abcdef0123456789abcdef'], env)).toEqual({ code: 1, line: 'failed: not-in-restore-state' });
    expect(await states()).toEqual({});
    expect(await testDb.identity.count()).toBe(0);
    expect(await events()).toEqual([]);
  });

  it('a host in the restore state is not enough without the setting in the shell', async () => {
    await inRestoreState();
    const { RESTORE_STATE: _unused, ...shell } = env;
    expect(await executeAdmin(nameRestore, ['--name', 'alice'], shell)).toEqual({ code: 1, line: 'failed: not-in-restore-state' });
  });

  it('with both, the scripts run', async () => {
    await inRestoreState();
    expect((await executeAdmin(nameRestore, ['--name', 'alice'], env)).code).toBe(0);
    expect((await executeAdmin(identityRestore, ['--id', '0123456789abcdef0123456789abcdef'], env)).code).toBe(0);
  });
});
