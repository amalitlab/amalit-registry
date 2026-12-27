/** R12b (amalit-registry#127): `pnpm admin:feed-raise --to <n>`, run in the restore state before the operator re-applies suspensions. */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deliverChanges } from '../lib/deliverChanges.js';
import { setOperatorBlock } from '../lib/operatorBlocks.js';
import { eventShapeError } from '../lib/operatorEventVocabulary.js';
import { holdRestoreState } from '../lib/restoreHost.js';
import { resetDb, testDb } from '../test/db.js';
import { startFakePush, noContent } from '../test/pushServer.js';
import { addChanges, countingSigner, devPost, tokensWith } from '../test/pushFixtures.js';
import { seedIdentity, seedServer } from '../test/serverFixtures.js';
import { feedRaise } from './restoreScripts.js';
import { executeAdmin } from './runAdmin.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());
const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op', RESTORE_STATE: 'true' };
let host: Awaited<ReturnType<typeof holdRestoreState>> | null = null;
afterEach(async () => { await host?.release(); host = null; });
const inRestoreState = async () => { host = await holdRestoreState(); };
const lastSeq = async () => Number((await testDb.$queryRaw<{ last_seq: bigint }[]>`SELECT last_seq FROM feed_state WHERE id = 1`)[0]!.last_seq);
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });

describe('admin:feed-raise', () => {
  beforeEach(async () => {
    await inRestoreState();
    await addChanges(40);
  });

  it('raises the feed number, prints only ok, and writes one event with the two numbers and no name', async () => {
    const out = await executeAdmin(feedRaise, ['--to', '1000050'], env);
    expect(out).toEqual({ code: 0, line: 'ok' });
    expect(await lastSeq()).toBe(1_000_050);
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'feed-raise', targetKind: 'feed', target: 'last-seq', detail: { from: 40, to: 1_000_050 } });
    expect(JSON.stringify({ ...e, id: undefined })).not.toMatch(/[0-9a-f]{32}/);
  });

  it('refuses a number at or below the current one: failed: feed-not-raised, nothing changes, no event', async () => {
    for (const to of ['40', '39', '1']) {
      expect(await executeAdmin(feedRaise, ['--to', to], env), to).toEqual({ code: 1, line: 'failed: feed-not-raised' });
    }
    expect(await lastSeq()).toBe(40);
    expect(await events()).toEqual([]);
  });

  it('refuses a jump past the cap, and what is not a string of digits, a missing --to, and any other flag', async () => {
    expect((await executeAdmin(feedRaise, ['--to', '2000000000'], env))).toEqual({ code: 1, line: 'failed: feed-raise-too-far' });
    for (const argv of [[], ['--to'], ['--to', ''], ['--to', '0'], ['--to', '-5'], ['--to', '1.5'], ['--to', '1e6'], ['--to', '0x10'], ['--to', ' 99'], ['--to', '99 '], ['--to', '9'.repeat(30)], ['--to', '100', '--force'], ['--to', '100', '--name', 'a']]) {
      expect((await executeAdmin(feedRaise, argv, env)).code, argv.join(' ')).toBe(1);
    }
    expect(await lastSeq()).toBe(40);
    expect(await events()).toEqual([]);
  });

  it('refuses outside the restore state: no setting, false or another value; and a host that is not in it, even with the setting in the shell', async () => {
    for (const RESTORE_STATE of [undefined, 'false', 'TRUE', '1', '']) {
      const out = await executeAdmin(feedRaise, ['--to', '100'], { ...env, ...(RESTORE_STATE === undefined ? { RESTORE_STATE: undefined } : { RESTORE_STATE }) });
      expect(out, String(RESTORE_STATE)).toEqual({ code: 1, line: 'failed: not-in-restore-state' });
    }
    await host?.release();
    host = null;
    expect(await executeAdmin(feedRaise, ['--to', '100'], env)).toEqual({ code: 1, line: 'failed: not-in-restore-state' });
    expect(await lastSeq()).toBe(40);
    expect(await events()).toEqual([]);
  });

  it('the raise and its event are one transaction: an event that is refused rolls the raise back', async () => {
    const out = await executeAdmin(feedRaise, ['--to', '100', '--actor', 'ffffffffffffffffffffffffffffffff'], env);
    expect(out.code).toBe(1);
    expect(await lastSeq()).toBe(40);
  });

  it('a re-applied suspension then gets a number above the raised one, and a server at 50 is sent it with that number (push job: the large number signs and posts)', async () => {
    const f = await startFakePush(noContent);
    try {
      await seedServer(testDb, 'a', 'joined', { pushUrl: f.url });
      await testDb.$executeRaw`UPDATE servers SET push_acked_seq = 40 WHERE id = 'a'`;
      await executeAdmin(feedRaise, ['--to', '1000050'], env);
      const counting = await countingSigner();
      const deps = { db: testDb, tokens: await tokensWith(counting), post: devPost(), failFlagHours: 24 };
      expect(await deliverChanges(deps, 'a')).toBe('idle'); // the unused numbers are not changes: nothing to send
      expect(f.calls).toHaveLength(0);
      const id = await seedIdentity(testDb);
      await testDb.$transaction((tx) => setOperatorBlock(tx, { identityId: id, kind: 'suspended' }));
      expect(await deliverChanges(deps, 'a')).toBe('sent');
      expect(f.seqs()).toEqual([1_000_051]);
      expect(Number((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).pushAckedSeq)).toBe(1_000_051);
    } finally {
      await f.close();
    }
  });
});

describe('the vocabulary, the script and the runbook of the package', () => {
  it('lists feed-raise: target kind feed, detail from and to as counts, nothing else', () => {
    expect(eventShapeError({ action: 'feed-raise', targetKind: 'feed', detail: { from: 40, to: 1_000_050 } })).toBeNull();
    expect(eventShapeError({ action: 'feed-raise', targetKind: 'feed', detail: { from: 'x', to: 1 } })).toBe('detail-value');
    expect(eventShapeError({ action: 'feed-raise', targetKind: 'feed', detail: { name: 'alice' } })).toBe('detail-key');
    expect(eventShapeError({ action: 'feed-raise', targetKind: 'name' })).toBe('target-kind');
  });

  it('package.json has admin:feed-raise', () => {
    const scripts = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['admin:feed-raise']).toBe('tsx src/admin/feed-raise.ts');
  });

  it('the README runbook names the script, its place before re-applying suspensions, the margin, and what admin:stats shows afterwards', () => {
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    expect(readme).toMatch(/admin:feed-raise --to/);
    expect(readme).toMatch(/before[^.]*re-appl/i);
    expect(readme).toMatch(/1,000,000/);
    expect(readme).toMatch(/admin:stats[^.]*behind/i);
  });

  it('the seqStep comment says it is for pushed changes only, and a pulled answer is applied in order (no behaviour change)', () => {
    const src = readFileSync(new URL('../../packages/registry-client/src/change.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/pushed changes only/);
  });
});
