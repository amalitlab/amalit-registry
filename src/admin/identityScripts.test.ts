/** R8a (amalit-registry#13): `identity-block` and `identity-unblock`. One operation and one event, in one transaction; no name. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resetDb, testDb } from '../test/db.js';
import { feed, seedIdentity, seedServer, stateOf } from '../test/serverFixtures.js';
import { executeAdmin } from './runAdmin.js';
import { identityBlock, identityUnblock } from './identityScripts.js';
import { suspendIdentity } from '../lib/suspendIdentity.js';
import { eventShapeError } from '../lib/operatorEventVocabulary.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });

describe('identity-block', () => {
  it('blocks the id as suspended and writes exactly one event row, with no name', async () => {
    const id = await seedIdentity(testDb);
    const out = await executeAdmin(identityBlock, ['--id', id, '--as', 'suspended'], env);
    expect(out).toEqual({ code: 0, line: 'ok' });
    expect(await stateOf(id)).toBe('suspended');
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'identity-block', targetKind: 'identity', target: id, detail: { kind: 'suspended' } });
    expect(Object.keys(e!.detail as object)).toEqual(['kind']);
  });

  it('--as deleted blocks it as deleted', async () => {
    const id = await seedIdentity(testDb);
    expect((await executeAdmin(identityBlock, ['--id', id, '--as', 'deleted'], env)).code).toBe(0);
    expect(await stateOf(id)).toBe('deleted');
    expect((await events())[0]!.detail).toEqual({ kind: 'deleted' });
  });

  it('an existing deleted block set again with --as suspended becomes suspended (the runbook says so)', async () => {
    const id = await seedIdentity(testDb);
    await executeAdmin(identityBlock, ['--id', id, '--as', 'deleted'], env);
    await executeAdmin(identityBlock, ['--id', id, '--as', 'suspended'], env);
    expect(await stateOf(id)).toBe('suspended');
    expect(await events()).toHaveLength(2);
  });

  it('refuses a bad id, a missing or unknown --as, and an unknown id, and writes no event', async () => {
    const id = await seedIdentity(testDb);
    for (const argv of [['--id', 'nope', '--as', 'suspended'], ['--id', id], ['--id', id, '--as', 'gone'], ['--as', 'suspended'], ['--id', id, '--as', 'suspended', '--name', 'x']]) {
      expect((await executeAdmin(identityBlock, argv, env)).code, argv.join(' ')).toBe(1);
    }
    const unknown = await executeAdmin(identityBlock, ['--id', '0123456789abcdef0123456789abcdef', '--as', 'suspended'], env);
    expect(unknown).toEqual({ code: 1, line: 'failed: IDENTITY_UNKNOWN' });
    expect(await events()).toEqual([]);
    expect(await stateOf(id)).toBe('active');
  });

  it('prints neither the id nor anything but ok', async () => {
    const id = await seedIdentity(testDb);
    const out = await executeAdmin(identityBlock, ['--id', id, '--as', 'suspended'], env);
    expect(JSON.stringify(out)).not.toContain(id);
  });
});

describe('identity-unblock', () => {
  it('clears the block and writes lifted and one event', async () => {
    const id = await seedIdentity(testDb);
    await executeAdmin(identityBlock, ['--id', id, '--as', 'suspended'], env);
    const out = await executeAdmin(identityUnblock, ['--id', id], env);
    expect(out).toEqual({ code: 0, line: 'ok' });
    expect(await stateOf(id)).toBe('active');
    expect((await feed()).changes.map((c) => c.change)).toEqual(['suspended', 'lifted']);
    const all = await events();
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ action: 'identity-unblock', targetKind: 'identity', target: id });
  });

  it('leaves an open server suspension in place', async () => {
    await seedServer(testDb, 'eu');
    await testDb.server.update({ where: { id: 'eu' }, data: { canSuspend: true } });
    const id = await seedIdentity(testDb);
    await testDb.$transaction((tx) => suspendIdentity(tx, { identityId: id, serverId: 'eu' }));
    await executeAdmin(identityBlock, ['--id', id, '--as', 'deleted'], env);
    await executeAdmin(identityUnblock, ['--id', id], env);
    expect(await stateOf(id)).toBe('suspended');
    expect((await feed()).changes.map((c) => c.change)).toEqual(['suspended']);
  });

  it('with no block it is block-not-found, and writes no event', async () => {
    const id = await seedIdentity(testDb);
    expect(await executeAdmin(identityUnblock, ['--id', id], env)).toEqual({ code: 1, line: 'failed: block-not-found' });
    expect(await events()).toEqual([]);
  });
});

describe('the vocabulary and the scripts of the package', () => {
  it('lists both actions: identity target, kind a fixed list', () => {
    expect(eventShapeError({ action: 'identity-block', targetKind: 'identity', detail: { kind: 'suspended' } })).toBeNull();
    expect(eventShapeError({ action: 'identity-block', targetKind: 'identity', detail: { kind: 'deleted' } })).toBeNull();
    expect(eventShapeError({ action: 'identity-block', targetKind: 'identity', detail: { kind: 'gone' } })).toBe('detail-value');
    expect(eventShapeError({ action: 'identity-block', targetKind: 'identity', detail: { why: 'x' } })).toBe('detail-key');
    expect(eventShapeError({ action: 'identity-unblock', targetKind: 'identity' })).toBeNull();
    expect(eventShapeError({ action: 'identity-unblock', targetKind: 'identity', detail: { kind: 'suspended' } })).toBe('detail-key');
    expect(eventShapeError({ action: 'identity-unblock', targetKind: 'server' })).toBe('target-kind');
  });

  it('package.json has admin:identity-block and admin:identity-unblock', () => {
    const scripts = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['admin:identity-block']).toBe('tsx src/admin/identity-block.ts');
    expect(scripts['admin:identity-unblock']).toBe('tsx src/admin/identity-unblock.ts');
  });
});
