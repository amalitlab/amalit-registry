/**
 * R14b (amalit-registry#22), the judging (plan R14 step 3): one test per rule. Fixture: joined servers `a` and `b`, receipts made through
 * reserve, confirm, commit under K1, a run opened with K2, and forged receipts signed with the test's software key under the old kid, as a
 * thief who holds K1 would make them.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { allDone, codeOf, forgeReceipt, judge, makeReceipt, notes, openRun, present, seedRegistry, verdicts } from '../test/reissueFixtures.js';
import { seedServer } from '../test/serverFixtures.js';
import { OperatorError } from './operatorError.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry();
});

const phase = async () => (await testDb.reissueRun.findFirstOrThrow()).phase;

describe('when the judging may run', () => {
  it('judge is refused until every joined server is done, and names the servers that are not', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt], done: true });
    let refusal: unknown;
    try {
      await judge();
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(OperatorError);
    expect((refusal as OperatorError).reason).toBe('reissue-servers-not-done');
    // Server ids, which are not names: the operator needs to know whom to chase.
    expect((refusal as OperatorError).lines).toEqual(['not done: b']);
    expect(await phase()).toBe('presenting');
    expect((await notes()).map((n) => n.verdict)).toEqual([null]);
    await present('b', { done: true });
    expect(await judge()).toMatchObject({ clean: 1, review: 0 });
    expect(await phase()).toBe('judged');
  });

  it('judge is refused while a server is suspended (lift or revoke it first)', async () => {
    await openRun();
    await allDone();
    await seedServer(testDb, 'c', 'suspended');
    expect(await codeOf(judge())).toBe('reissue-server-suspended');
    expect(await phase()).toBe('presenting');
    await testDb.server.update({ where: { id: 'c' }, data: { state: 'revoked', revokedAt: new Date() } });
    expect(await codeOf(judge())).toBe('none');
  });

  it('judge is refused with no run, and a second time once judged', async () => {
    expect(await codeOf(judge())).toBe('reissue-not-open');
    await openRun();
    await allDone();
    await judge();
    expect(await codeOf(judge())).toBe('reissue-not-presenting');
  });
});

describe("the judge's own lock", () => {
  // Bruno's LOCAL P3-a on #141: the present-side pin holds the lock itself, so a judge that took the run row FOR SHARE stayed green.
  // Here a present holds FOR SHARE and has written a note it has not committed; the judge must wait for it at its first read, and so
  // judge that note. A judge that took FOR SHARE would run the rules before the note is visible, and leave it unjudged (null).
  it('judge waits for a present that holds the run row and judges the note that present commits', async () => {
    await openRun();
    await allDone();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    const presenting = testDb.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM reissue_runs FOR SHARE`;
      await tx.$executeRaw`
        INSERT INTO reissue_notes (name, server_id, kind, id_digest, receipt_kind, exposed) VALUES ('acme', 'a', 'held', NULL, 'org', true)`;
      locked();
      await held;
    });
    await hasLock;
    const judging = judge();
    const first = await Promise.race([judging.then(() => 'done'), new Promise((r) => setTimeout(() => r('waiting'), 300))]);
    expect(first).toBe('waiting');
    release();
    await presenting;
    expect(await judging).toMatchObject({ clean: 1, review: 0 });
    expect(await verdicts()).toEqual({ 'acme/a/held': 'clean' });
  });
});

describe('the rules', () => {
  it('a name held by one server with one id is clean', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt] });
    await allDone();
    expect(await judge()).toMatchObject({ clean: 1, review: 0 });
    expect(await verdicts()).toEqual({ 'alice/a/held': 'clean' });
  });

  it('one name with two ids goes to review', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    const forged = await forgeReceipt({ name: 'alice', server: 'a', sub: 'd'.repeat(32) });
    await present('a', { held: [receipt, forged] });
    await allDone();
    expect(await judge()).toMatchObject({ clean: 0, review: 1 });
    expect((await notes()).map((n) => n.verdict)).toEqual(['review', 'review']);
    expect((await notes()).every((n) => n.reasons.includes('two-ids'))).toBe(true);
  });

  it('one name from two servers goes to review', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    // The thief's server b presents a forged receipt naming itself the holder of a's name, with the same id.
    const claims = JSON.parse(Buffer.from(receipt.split('.')[1]!, 'base64url').toString()) as { sub: string };
    const forged = await forgeReceipt({ name: 'alice', server: 'b', sub: claims.sub });
    await present('a', { held: [receipt] });
    await present('b', { held: [forged] });
    await allDone();
    await judge();
    expect(await verdicts()).toEqual({ 'alice/a/held': 'review', 'alice/b/held': 'review' });
    expect((await notes()).every((n) => n.reasons.includes('two-servers'))).toBe(true);
  });

  it('one id under two names: a forged receipt pairs a second name with a real id, and neither name gets a receipt', async () => {
    const real = await makeReceipt('alice', 'a');
    await makeReceipt('mallory', 'b');
    await openRun();
    const forged = await forgeReceipt({ name: 'mallory', server: 'b', sub: real.id! });
    await present('a', { held: [real.receipt] });
    await present('b', { held: [forged] });
    await allDone();
    await judge();
    expect(await verdicts()).toEqual({ 'alice/a/held': 'review', 'mallory/b/held': 'review' });
    expect((await notes()).every((n) => n.reasons.includes('id-two-names'))).toBe(true);
    // Presenting either again answers review, and no receipt.
    expect(await present('a', { held: [real.receipt] })).toMatchObject({ held: [{ status: 'review' }] });
    expect(await present('b', { held: [forged] })).toMatchObject({ held: [{ status: 'review' }] });
  });

  it('a `gone` name and an `orphaned` name go to review, also when another server holds a receipt for it', async () => {
    const alice = await makeReceipt('alice', 'a');
    await makeReceipt('bob', 'a');
    await makeReceipt('carol', 'a');
    await openRun();
    await present('a', { held: [alice.receipt] });
    await present('b', { gone: ['alice', 'bob'], orphaned: ['carol'] });
    await allDone();
    await judge();
    expect(await verdicts()).toEqual({ 'alice/a/held': 'review', 'alice/b/gone': 'review', 'bob/b/gone': 'review', 'carol/b/orphaned': 'review' });
    expect((await notes()).every((n) => n.reasons.includes('gone-or-orphaned'))).toBe(true);
  });

  it('a name whose id is `deleted` goes to review, and its digest is written nowhere', async () => {
    const alice = await makeReceipt('alice', 'a');
    const bob = await makeReceipt('bob', 'a');
    await openRun();
    await present('a', { held: [alice.receipt, bob.receipt] });
    await allDone();
    await testDb.identity.update({ where: { id: alice.id! }, data: { state: 'deleted' } });
    // A deleted id no server presented: its digest must not be written anywhere either.
    await testDb.identity.create({ data: { id: 'e'.repeat(32), state: 'deleted' } });
    const before = await testDb.reissueNote.count();
    await judge();
    expect(await verdicts()).toEqual({ 'alice/a/held': 'review', 'bob/a/held': 'clean' });
    expect((await notes()).find((n) => n.name === 'alice')!.reasons).toEqual(['deleted-id']);
    expect(await testDb.reissueNote.count()).toBe(before);
  });

  it('an org receipt (no id) is clean when one server holds it', async () => {
    const { receipt } = await makeReceipt('acme', 'a', 'org');
    await openRun();
    await present('a', { held: [receipt] });
    await allDone();
    await judge();
    expect(await verdicts()).toEqual({ 'acme/a/held': 'clean' });
  });

  it('a clean name beside review names stays clean, and the counts are per name and per server (Riana P2-5: a flood stands out)', async () => {
    const alice = await makeReceipt('alice', 'a');
    const bob = await makeReceipt('bob', 'b');
    await openRun();
    await present('a', { held: [alice.receipt] });
    await present('b', { held: [bob.receipt], gone: ['alice'] });
    await allDone();
    const result = await judge();
    expect(result).toEqual({
      clean: 1,
      review: 1,
      servers: [
        { serverId: 'a', clean: 0, review: 1, unexposed: 0, reasons: { 'two-servers': 1, 'gone-or-orphaned': 1 } },
        { serverId: 'b', clean: 1, review: 1, unexposed: 0, reasons: { 'two-servers': 1, 'gone-or-orphaned': 1 } },
      ],
    });
    // Nothing in the result is a name.
    expect(JSON.stringify(result)).not.toMatch(/alice|bob/);
  });
});
