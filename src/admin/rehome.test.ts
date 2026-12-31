/** R15 (amalit-registry#23): the three rehome scripts. Each changing script writes ONE event with a server id and no name. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { openRun, personOn, rehome, revoke, seedRehomeWorld, storedAgo, hopOf, type RehomeWorld } from '../test/rehomeFixtures.js';
import { executeAdmin } from './runAdmin.js';
import { rehomeClose, rehomeIssue, rehomeOpen } from './rehomeScripts.js';

afterAll(() => testDb.$disconnect());
let world: RehomeWorld;
beforeEach(async () => {
  await resetDb();
  world = await seedRehomeWorld();
});
const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });
const present = (p: { receipt: string; hops: string[] }, who = 'b', hops = p.hops) => rehome(world, who, { receipt: p.receipt, hops, storedAt: storedAgo() });

describe('rehome scripts', () => {
  it('rehome-open refuses a server that is not revoked and writes nothing; then opens with one event', async () => {
    expect((await executeAdmin(rehomeOpen, ['--server', 'x'], env)).line).toBe('failed: server-not-revoked');
    expect(await events()).toEqual([]);
    await revoke('x');
    expect((await executeAdmin(rehomeOpen, ['--server', 'x'], env)).code).toBe(0);
    expect(await events()).toMatchObject([{ actor: 'op', action: 'rehome-open', targetKind: 'rehome', target: 'x' }]);
  });

  it('each changing script writes one event row with no name; --list prints names and servers and writes no event', async () => {
    const alice = await personOn(world, 'alice');
    const bob = await personOn(world, 'bob');
    await revoke('x');
    await executeAdmin(rehomeOpen, ['--server', 'x'], env);
    await present(alice);
    await present(bob);
    const list = await executeAdmin(rehomeIssue, ['--list'], env);
    expect(list.more).toEqual(['total 2', 'alice\tb\tnoted', 'bob\tb\tnoted']);
    expect(await events()).toHaveLength(1);
    expect((await executeAdmin(rehomeIssue, ['--name', 'alice', '--server', 'b', '--decision', 'approve'], env)).code).toBe(0);
    expect((await executeAdmin(rehomeIssue, ['--name', 'bob', '--server', 'b', '--decision', 'maybe'], env)).line).toBe('failed: BAD_REQUEST');
    expect((await executeAdmin(rehomeIssue, ['--name', 'bob', '--server', 'b', '--decision', 'refuse'], env)).code).toBe(0);
    expect((await executeAdmin(rehomeClose, ['--confirm', 'nope'], env)).line).toBe('failed: confirm-mismatch');
    expect((await executeAdmin(rehomeClose, ['--confirm', 'close'], env)).code).toBe(0);
    const rows = await events();
    expect(rows.map((e) => [e.action, e.target])).toEqual([['rehome-open', 'x'], ['rehome-issue', 'b'], ['rehome-issue', 'b'], ['rehome-close', 'x']]);
    expect(JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/alice|bob/);
    expect(await testDb.rehomeNote.count()).toBe(0);
    expect(await testDb.rehomeRun.count()).toBe(0);
  });

  it('--all-single approves every noted name from one server, in one event, and leaves a name from two servers in review', async () => {
    const alice = await personOn(world, 'alice');
    const bob = await personOn(world, 'bob');
    const bobToC = await hopOf(world, { from: 'x', to: 'c', sub: bob.id, receipt: bob.receipt });
    await revoke('x');
    await openRun();
    await present(alice);
    await present(bob);
    await present(bob, 'c', [bobToC]);
    const out = await executeAdmin(rehomeIssue, ['--all-single', '--expect', '3'], env);
    expect(out.code).toBe(0);
    const verdicts = Object.fromEntries((await testDb.rehomeNote.findMany()).map((n) => [`${n.name}/${n.serverId}`, n.verdict]));
    expect(verdicts).toEqual({ 'alice/b': 'approved', 'bob/b': 'review', 'bob/c': 'review' });
    expect(await events()).toMatchObject([{ action: 'rehome-issue', target: 'x', detail: { decision: 'approve-single', count: 1 } }]);
  });

  it('--all-single needs the total --list printed, and refuses when a note arrived since', async () => {
    const alice = await personOn(world, 'alice');
    const bob = await personOn(world, 'bob');
    await revoke('x');
    await openRun();
    await present(alice);
    expect((await executeAdmin(rehomeIssue, ['--all-single'], env)).line).toBe('failed: BAD_REQUEST');
    await present(bob);
    expect((await executeAdmin(rehomeIssue, ['--all-single', '--expect', '1'], env)).line).toBe('failed: rehome-notes-changed');
    expect((await testDb.rehomeNote.findMany()).map((n) => n.verdict)).toEqual(['noted', 'noted']);
    expect(await events()).toEqual([]);
  });

  it('outside a run, settle, list and close are refused with rehome-not-open and write nothing', async () => {
    for (const args of [['--list'], ['--all-single', '--expect', '0'], ['--name', 'a', '--server', 'b', '--decision', 'approve']]) {
      expect((await executeAdmin(rehomeIssue, args, env)).line).toBe('failed: rehome-not-open');
    }
    expect((await executeAdmin(rehomeClose, ['--confirm', 'close'], env)).line).toBe('failed: rehome-not-open');
    expect(await events()).toEqual([]);
  });
});
