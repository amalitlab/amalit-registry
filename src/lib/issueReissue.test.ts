/**
 * R14b (amalit-registry#22), the issuing (plan R14 step 4): after the judging, the same route answers each clean receipt with a new one under
 * the new key; the operator's review list and settling. Fixture as in judgeReissue.test.ts.
 */
import { verifyReceipt, type RegistryKeyView } from '@amalit/registry-client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import {
  allDone,
  codeOf,
  forgeReceipt,
  holderKid,
  ISSUER,
  judge,
  k1,
  lastRunSigner,
  makeReceipt,
  notes,
  openRun,
  present,
  reviewList,
  seedRegistry,
  settle,
  verdicts,
  type OpenedRun,
} from '../test/reissueFixtures.js';
import { IdentityPool } from './identityPool.js';
import { confirmName } from './confirmName.js';
import { reserveName } from './reserveName.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry();
});

const claimsOf = (receipt: string) => JSON.parse(Buffer.from(receipt.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;
const headerOf = (receipt: string) => JSON.parse(Buffer.from(receipt.split('.')[0]!, 'base64url').toString()) as Record<string, unknown>;

async function newKeyView(run: OpenedRun): Promise<RegistryKeyView[]> {
  const row = await testDb.registryKey.findUniqueOrThrow({ where: { kid: run.newKid } });
  return [{ kid: row.kid, publicJwk: row.publicJwk as RegistryKeyView['publicJwk'], state: 'current' }];
}

async function issued(server: string, receipt: string): Promise<string> {
  const answer = await present(server, { held: [receipt] });
  const item = answer.held![0]!;
  if (item.status !== 'issued') throw new Error(`expected issued, got ${item.status}`);
  return item.receipt;
}

describe('issuing', () => {
  it('after judging, the same route answers each clean receipt with a new one, with the same four claims under the new key', async () => {
    const user = await makeReceipt('alice', 'a');
    const org = await makeReceipt('acme', 'a', 'org');
    const run = await openRun();
    await present('a', { held: [user.receipt, org.receipt] });
    await allDone();
    await judge();
    for (const old of [user.receipt, org.receipt]) {
      const fresh = await issued('a', old);
      expect(headerOf(fresh).kid).toBe(run.newKid);
      const verified = await verifyReceipt(fresh, await newKeyView(run), { issuer: ISSUER });
      const was = claimsOf(old);
      expect({ name: verified.name, kind: verified.kind, sub: verified.sub, holder: verified.holder }).toEqual({ name: was.name, kind: was.kind, sub: was.sub, holder: was.holder });
    }
    // Asking again signs again; every answer is valid, and nothing about it is stored.
    const notesBefore = await testDb.reissueNote.findMany({ orderBy: { id: 'asc' } });
    const again = await issued('a', user.receipt);
    await expect(verifyReceipt(again, await newKeyView(run), { issuer: ISSUER })).resolves.toMatchObject({ name: 'alice' });
    expect(await testDb.reissueNote.findMany({ orderBy: { id: 'asc' } })).toEqual(notesBefore);
  });

  it('a server that is not the holder gets no receipt', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt] });
    await allDone();
    await judge();
    expect(await present('b', { held: [receipt] })).toEqual({ held: [{ status: 'refused', code: 'NOT_HOLDER' }], done: true, linkedDone: false });
  });

  it('a receipt that was never presented gets none', async () => {
    const presented = await makeReceipt('alice', 'a');
    const never = await makeReceipt('bob', 'a');
    await openRun();
    await present('a', { held: [presented.receipt] });
    await allDone();
    await judge();
    expect((await present('a', { held: [never.receipt] })).held).toEqual([{ status: 'refused', code: 'RECEIPT_INVALID' }]);
    // A forged receipt for a presented name, under another id, matches no note either.
    const forged = await forgeReceipt({ name: 'alice', server: 'a', sub: 'd'.repeat(32) });
    expect((await present('a', { held: [forged] })).held).toEqual([{ status: 'refused', code: 'RECEIPT_INVALID' }]);
  });

  it('in the judged phase a good receipt under the new key is REISSUE_CLOSED (still good), and junk is RECEIPT_INVALID', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    const run = await openRun();
    await present('a', { held: [receipt] });
    await allDone();
    await judge();
    const underNew = await forgeReceipt({ name: 'alice', server: 'a', signer: run.k2 });
    expect((await present('a', { held: [underNew, 'junk'] })).held).toEqual([
      { status: 'refused', code: 'REISSUE_CLOSED' },
      { status: 'refused', code: 'RECEIPT_INVALID' },
    ]);
  });

  it('a name that stopped being active after the judging gets no receipt (RECEIPT_STALE)', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt] });
    await allDone();
    await judge();
    await testDb.$executeRaw`UPDATE handles SET state = 'retired', reservation_hash = NULL, reservation_expires_at = NULL, confirm_seal = NULL WHERE name = 'alice'`;
    expect((await present('a', { held: [receipt] })).held).toEqual([{ status: 'refused', code: 'RECEIPT_STALE' }]);
  });

  it('a review name answers review, with no receipt', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt] });
    await present('b', { gone: ['alice'] });
    await allDone();
    await judge();
    expect((await present('a', { held: [receipt] })).held).toEqual([{ status: 'review' }]);
  });

  it('`gone`, `orphaned` and `done` are BAD_REQUEST in the judged phase', async () => {
    await makeReceipt('alice', 'a');
    await openRun();
    await allDone();
    await judge();
    expect(await codeOf(present('a', { gone: ['alice'] }))).toBe('BAD_REQUEST');
    expect(await codeOf(present('a', { orphaned: ['alice'] }))).toBe('BAD_REQUEST');
    expect(await codeOf(present('a', { done: true }))).toBe('BAD_REQUEST');
  });

  it('a host whose signer is not the run\'s new key issues nothing (INTERNAL)', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt] });
    await allDone();
    await judge();
    expect(await codeOf(present('a', { held: [receipt] }, { signer: await k1 }))).toBe('INTERNAL');
  });

  it('the new receipt renames normally (R6), and the old one answers REISSUE_OPEN until the close', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt] });
    await allDone();
    await judge();
    const fresh = await issued('a', receipt);
    const rename = async (previousReceipt: string, to: string) => {
      const { reservation } = await reserveName(testDb, to, 3600);
      return confirmName(
        { db: testDb, signer: lastRunSigner(), issuer: ISSUER, pool: new IdentityPool(testDb), commitWindowSeconds: 900 },
        { reservation, kind: 'user', previousReceipt, caller: { serverId: 'a', kid: holderKid('a') } },
      );
    };
    expect(await codeOf(rename(receipt, 'alice-old-key'))).toBe('REISSUE_OPEN');
    expect(await codeOf(rename(fresh, 'alice-renamed'))).toBe('none');
  });
});

describe('review and settling', () => {
  it('a settled name gets a receipt for the chosen server only; the other server\'s note is refused', async () => {
    const real = await makeReceipt('alice', 'a');
    await openRun();
    const claims = claimsOf(real.receipt) as { sub: string };
    const forged = await forgeReceipt({ name: 'alice', server: 'b', sub: claims.sub });
    await present('a', { held: [real.receipt] });
    await present('b', { held: [forged] });
    await allDone();
    await judge();
    await settle({ name: 'alice', serverId: 'a', decision: 'issue' });
    expect(await verdicts()).toEqual({ 'alice/a/held': 'settled', 'alice/b/held': 'refused' });
    expect((await present('a', { held: [real.receipt] })).held![0]!.status).toBe('issued');
    expect((await present('b', { held: [forged] })).held).toEqual([{ status: 'refused' }]);
  });

  it('settling fails for a server with two ids for the name, and for a server with no held note for it', async () => {
    const real = await makeReceipt('alice', 'a');
    await makeReceipt('bob', 'a');
    await openRun();
    const forged = await forgeReceipt({ name: 'alice', server: 'a', sub: 'd'.repeat(32) });
    await present('a', { held: [real.receipt, forged] });
    await present('b', { gone: ['bob'] });
    await allDone();
    await judge();
    expect(await codeOf(settle({ name: 'alice', serverId: 'a', decision: 'issue' }))).toBe('reissue-ambiguous');
    expect(await codeOf(settle({ name: 'bob', serverId: 'b', decision: 'issue' }))).toBe('reissue-no-held-note');
    expect((await notes()).map((n) => n.verdict)).toEqual(['review', 'review', 'review']);
    // `refuse` is always possible.
    await settle({ name: 'alice', serverId: 'a', decision: 'refuse' });
    expect((await notes()).filter((n) => n.name === 'alice').map((n) => n.verdict)).toEqual(['refused', 'refused']);
  });

  it('settling is refused before the judging, and for a decision that does not fit the note', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt] });
    expect(await codeOf(settle({ name: 'alice', serverId: 'a', decision: 'issue' }))).toBe('reissue-not-judged');
    await allDone();
    await judge();
    expect(await codeOf(settle({ name: 'alice', serverId: 'a', decision: 'keep' }))).toBe('reissue-no-linked-note');
    expect(await codeOf(settle({ name: 'nobody', serverId: 'a', decision: 'refuse' }))).toBe('reissue-no-note');
  });

  it('the review list shows names and servers, and no id or digest', async () => {
    const real = await makeReceipt('alice', 'a');
    await makeReceipt('bob', 'b');
    await openRun();
    await present('a', { held: [real.receipt] });
    await present('b', { gone: ['alice'], orphaned: ['bob'] });
    await allDone();
    await judge();
    const list = await reviewList();
    expect(list).toEqual([
      { name: 'alice', serverId: 'a', kind: 'held', reasons: ['two-servers', 'gone-or-orphaned'] },
      { name: 'alice', serverId: 'b', kind: 'gone', reasons: ['two-servers', 'gone-or-orphaned'] },
      { name: 'bob', serverId: 'b', kind: 'orphaned', reasons: ['gone-or-orphaned'] },
    ]);
    for (const row of list) expect(Object.keys(row).sort()).toEqual(['kind', 'name', 'reasons', 'serverId']);
    expect(JSON.stringify(list)).not.toContain(real.id!);
    // A settled note leaves the list.
    await settle({ name: 'bob', serverId: 'b', decision: 'refuse' });
    expect((await reviewList()).map((r) => r.name)).toEqual(['alice', 'alice']);
  });
});
