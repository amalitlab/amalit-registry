/**
 * R14b (amalit-registry#22): `pnpm admin:reissue-issue` (`--judge`, `--list`, one decision, `--all-linked`) and `pnpm admin:reissue-close`,
 * through `executeAdmin` with the test vault and a stand-in KMS.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { TEST_VAULT } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { allDone, forgeReceipt, judge, makeReceipt, openRun, present, seedRegistry } from '../test/reissueFixtures.js';
import { reissueCloseMain, type CloseKms } from './reissueClose.js';
import { JUDGE_TIMEOUT_MS, reissueIssueMain } from './reissueIssue.js';
import { executeAdmin } from './runAdmin.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry();
});

const env = { DATABASE_URL: process.env.DATABASE_URL };
const issue = (...args: string[]) => executeAdmin(reissueIssueMain(() => TEST_VAULT), ['--actor', 'ops-ann', ...args], env);
const events = async () =>
  (await testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } })).map((e) => ({ actor: e.actor, action: e.action, targetKind: e.targetKind, target: e.target, detail: e.detail }));
const NAMES = /alice|bob|zed/;

async function presented() {
  const alice = await makeReceipt('alice', 'a');
  const bob = await makeReceipt('bob', 'a');
  const run = await openRun();
  await present('a', { held: [alice.receipt, bob.receipt] });
  await present('b', { gone: ['bob'] });
  await allDone();
  return { alice, bob, run };
}

describe('reissue-issue', () => {
  it('--judge runs the judging, prints the two counts and the counts per server, and writes one event row with no name', async () => {
    await presented();
    const answer = await issue('--judge');
    expect(answer.line).toBe('ok');
    expect(answer.more).toEqual([
      'judged: 1 clean, 1 under review (names)',
      'server a: 1 clean, 1 review, 0 under another key (two-servers 1, gone-or-orphaned 1)',
      'server b: 0 clean, 1 review, 0 under another key (two-servers 1, gone-or-orphaned 1)',
    ]);
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'reissue-judge', targetKind: 'reissue', target: 'run', detail: { clean: 1, review: 1 } });
    expect(JSON.stringify(rows)).not.toMatch(NAMES);
  });

  it('--judge runs in a transaction longer than Prisma\'s default 5 seconds: a judging that takes 6 still commits', async () => {
    await presented();
    await testDb.identity.create({ data: { id: 'e'.repeat(32), state: 'deleted' } });
    // A vault that answers after 6 seconds stands in for a large run (many names, many deleted ids) or a slow KMS.
    const slow = { generate: TEST_VAULT.generate.bind(TEST_VAULT), decrypt: async (...a: Parameters<typeof TEST_VAULT.decrypt>) => {
      await new Promise((r) => setTimeout(r, 6_000));
      return TEST_VAULT.decrypt(...a);
    } };
    const answer = await executeAdmin(reissueIssueMain(() => slow), ['--actor', 'ops-ann', '--judge'], env);
    expect(answer.line).toBe('ok');
    expect((await testDb.reissueRun.findFirstOrThrow()).phase).toBe('judged');
    expect(JUDGE_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  }, 20_000);

  it('--judge names the servers that are not done', async () => {
    await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { done: true });
    const answer = await issue('--judge');
    expect(answer).toEqual({ code: 1, line: 'failed: reissue-servers-not-done', more: ['not done: b'] });
    expect(await events()).toEqual([]);
  });

  it('--list prints names, servers, kinds and reasons, no id and no digest, and writes no event row', async () => {
    const { alice } = await presented();
    await judge();
    const answer = await issue('--list');
    expect(answer.more).toEqual(['bob a held two-servers,gone-or-orphaned', 'bob b gone two-servers,gone-or-orphaned']);
    expect(JSON.stringify(answer)).not.toContain(alice.id!);
    expect(await events()).toEqual([]);
  });

  it('one decision settles one name at one server and writes one event row with the server and the decision, and no name', async () => {
    await presented();
    await judge();
    const answer = await issue('--name', 'bob', '--server', 'a', '--decision', 'issue');
    expect(answer.line).toBe('ok');
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'reissue-issue', targetKind: 'reissue', target: 'a', detail: { decision: 'issue', notes: 2, scope: 'one' } });
    expect(JSON.stringify(rows)).not.toMatch(NAMES);
  });

  it('--all-linked settles every open linked note of one server with one event row', async () => {
    await presented();
    await judge();
    // Active names (a `linked` receipt for any other is `invalid` and stores nothing, #144).
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('zed', 'active'), ('yan', 'active')`;
    await present('b', { linked: [await forgeReceipt({ name: 'zed', server: 'a' }), await forgeReceipt({ name: 'yan', server: 'a' })] });
    const answer = await issue('--server', 'b', '--all-linked', '--decision', 'refuse');
    expect(answer.line).toBe('ok');
    expect(answer.more).toEqual(['settled: 2 notes']);
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'reissue-issue', target: 'b', detail: { decision: 'refuse', notes: 2, scope: 'all-linked' } });
  });

  it.each([
    ['no mode', []],
    ['two modes', ['--judge', '--list']],
    ['a decision without a server', ['--name', 'bob', '--decision', 'issue']],
    ['an unknown decision', ['--name', 'bob', '--server', 'a', '--decision', 'maybe']],
    ['issue for all linked notes', ['--server', 'b', '--all-linked', '--decision', 'issue']],
  ])('refuses %s with BAD_REQUEST and writes nothing', async (_label, args) => {
    await presented();
    await judge();
    expect((await issue(...args)).line).toBe('failed: BAD_REQUEST');
    expect(await events()).toEqual([]);
  });
});

function closeKms(o: { blobKey?: string; failDisable?: boolean } = {}) {
  const calls: string[] = [];
  const kms: CloseKms = {
    async keyArn(id) {
      calls.push(`describe:${id}`);
      return `arn:aws:kms:us-east-1:1:key/${id}`;
    },
    async blobKeyArn() {
      calls.push('decrypt');
      return `arn:aws:kms:us-east-1:1:key/${o.blobKey ?? 'wrap-key'}`;
    },
    async disable(id) {
      calls.push(`disable:${id}`);
      if (o.failDisable) throw new Error('AccessDenied');
    },
    async scheduleDeletion(id, days) {
      calls.push(`delete:${id}:${days}`);
    },
  };
  return { kms, calls };
}

const close = (kms: CloseKms, ...args: string[]) => executeAdmin(reissueCloseMain(kms), ['--actor', 'ops-ann', ...args], env);
const CLOSE = ['--digest-kms-key-id', 'wrap-key', '--confirm', 'close'];

async function judgedAndLinkedDone() {
  const run = await presented();
  await judge();
  for (const s of ['a', 'b']) await present(s, { linkedDone: true });
  return run;
}

describe('reissue-close', () => {
  it('close needs --confirm close, and touches neither the database nor the KMS without it', async () => {
    await judgedAndLinkedDone();
    const { kms, calls } = closeKms();
    expect((await close(kms, '--digest-kms-key-id', 'wrap-key')).line).toBe('failed: confirm-mismatch');
    expect((await close(kms, '--digest-kms-key-id', 'wrap-key', '--confirm', 'yes')).line).toBe('failed: confirm-mismatch');
    expect(calls).toEqual([]);
    expect(await testDb.reissueRun.count()).toBe(1);
  });

  it('closes, writes one event row, prints the count of names without a new receipt, and disables and schedules the deletion of the wrapping key (Riana P2-2)', async () => {
    const { run } = await judgedAndLinkedDone();
    const { kms, calls } = closeKms();
    const answer = await close(kms, ...CLOSE);
    expect(answer.line).toBe('ok');
    expect(calls).toEqual(['describe:wrap-key', 'decrypt', 'disable:wrap-key', 'delete:wrap-key:7']);
    expect(answer.more!.join('\n')).toContain('1 name stayed without a good receipt: there is no way back for it');
    expect(answer.more!.join('\n')).toMatch(/wrapping key is disabled.*deletion in 7 days/);
    expect(await testDb.reissueRun.count()).toBe(0);
    expect((await testDb.registryKey.findUniqueOrThrow({ where: { kid: run.oldKid } })).state).toBe('revoked');
    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'reissue-close', targetKind: 'reissue', target: 'run', detail: { withoutReceipt: 1, incomplete: 0 } });
    expect(JSON.stringify(rows)).not.toMatch(NAMES);
  });

  it('refuses a wrapping key that is not the run\'s, before anything is closed', async () => {
    await judgedAndLinkedDone();
    const { kms, calls } = closeKms({ blobKey: 'another-key' });
    expect((await close(kms, ...CLOSE)).line).toBe('failed: digest-key-mismatch');
    expect(calls).toEqual(['describe:wrap-key', 'decrypt']);
    expect(await testDb.reissueRun.count()).toBe(1);
  });

  it('a KMS that refuses the disable leaves the run closed and says what to do by hand', async () => {
    await judgedAndLinkedDone();
    const { kms } = closeKms({ failDisable: true });
    const answer = await close(kms, ...CLOSE);
    expect(answer.line).toBe('failed: digest-key-not-disabled');
    expect(answer.more!.join('\n')).toContain('aws kms disable-key');
    expect(await testDb.reissueRun.count()).toBe(0);
  });

  it('close is refused while a joined server has not sent linkedDone; --accept-incomplete lists it and writes one event', async () => {
    await presented();
    await judge();
    await present('a', { linkedDone: true });
    const { kms } = closeKms();
    const refused = await close(kms, ...CLOSE);
    expect(refused).toEqual({ code: 1, line: 'failed: reissue-linked-incomplete', more: ['linked not done: b'] });
    expect(await testDb.reissueRun.count()).toBe(1);
    const answer = await close(kms, ...CLOSE, '--accept-incomplete');
    expect(answer.line).toBe('ok');
    expect(answer.more).toContain('accepted without linkedDone: b');
    const rows = await events();
    expect(rows.map((r) => r.action)).toEqual(['reissue-accept-incomplete', 'reissue-close']);
    expect(rows[0]).toMatchObject({ targetKind: 'reissue', target: 'linked-done', detail: { servers: 'b' } });
    expect(rows[1]).toMatchObject({ detail: { incomplete: 1 } });
  });
});
