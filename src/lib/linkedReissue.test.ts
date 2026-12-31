/**
 * R14b (amalit-registry#22), the delta "`linked` in the judged phase" (QAIN = narrow; Ruth's L1 to L4, Bo's point 5): a joined server B sends
 * the old-key receipts it stores for accounts it received by link. A match with a clean held note stores nothing; a match with a note under
 * review stores nothing either (`pending`); a mismatch is the one row `linked` writes.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { allDone, closeRun, codeOf, forgeReceipt, judge, makeReceipt, notes, openRun, present, reviewList, seedRegistry, settle } from '../test/reissueFixtures.js';
import { newP256Jwk } from '../test/keys.js';
import { createSoftwareSigner } from './signer.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry(['a', 'b', 'c']);
  // Active names nobody presents: a `linked` receipt for one is a mismatch (for a name that is not active it is `invalid`, #144).
  await activate('zed', 'yan');
});

async function activate(...names: string[]): Promise<void> {
  for (const name of names) await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES (${name}, 'active')`;
}

/** a holds alice (clean) and bob (review: c reported it gone); every server is done; judged. */
async function judgedRun() {
  const alice = await makeReceipt('alice', 'a');
  const bob = await makeReceipt('bob', 'a');
  const org = await makeReceipt('acme', 'a', 'org');
  const run = await openRun();
  await present('a', { held: [alice.receipt, bob.receipt, org.receipt] });
  await present('c', { gone: ['bob'] });
  await allDone();
  await judge();
  return { alice, bob, org, run };
}

const linkedNotes = async () => (await notes()).filter((n) => n.kind === 'linked');

describe('linked in the judged phase', () => {
  it('`linked` that matches a clean held note answers `matches` and stores nothing', async () => {
    const { alice } = await judgedRun();
    const before = await testDb.reissueNote.count();
    expect(await present('b', { linked: [alice.receipt] })).toEqual({ linked: [{ status: 'matches' }], done: true, linkedDone: false });
    expect(await testDb.reissueNote.count()).toBe(before);
  });

  it('an org receipt that matches answers `matches` (L4: name and holder, the digest empty on both)', async () => {
    const { org } = await judgedRun();
    expect((await present('b', { linked: [org.receipt] })).linked).toEqual([{ status: 'matches' }]);
    expect(await linkedNotes()).toEqual([]);
  });

  it('a settled `issue` also matches', async () => {
    const { bob } = await judgedRun();
    await settle({ name: 'bob', serverId: 'a', decision: 'issue' });
    expect((await present('b', { linked: [bob.receipt] })).linked).toEqual([{ status: 'matches' }]);
  });

  it('`linked` whose holder\'s note is under review answers `pending` and stores nothing', async () => {
    const { bob } = await judgedRun();
    const before = await testDb.reissueNote.count();
    expect((await present('b', { linked: [bob.receipt] })).linked).toEqual([{ status: 'pending' }]);
    expect(await testDb.reissueNote.count()).toBe(before);
  });

  it('`linked` with no held note, another id or another holder answers `review` and stores one `linked` note; sending it again adds none', async () => {
    const { alice } = await judgedRun();
    const claims = JSON.parse(Buffer.from(alice.receipt.split('.')[1]!, 'base64url').toString()) as { sub: string };
    const unknownName = await forgeReceipt({ name: 'zed', server: 'a' });
    const otherId = await forgeReceipt({ name: 'alice', server: 'a', sub: 'd'.repeat(32) });
    const otherHolder = await forgeReceipt({ name: 'alice', server: 'c', sub: claims.sub });
    const answer = await present('b', { linked: [unknownName, otherId, otherHolder] });
    expect(answer.linked).toEqual([{ status: 'review' }, { status: 'review' }, { status: 'review' }]);
    const rows = await linkedNotes();
    // One note per name and caller: zed, and alice once although two receipts for it mismatched.
    expect(rows.map((r) => [r.name, r.serverId, r.verdict])).toEqual([
      ['alice', 'b', 'review'],
      ['zed', 'b', 'review'],
    ]);
    await present('b', { linked: [unknownName, otherId, otherHolder] });
    expect(await linkedNotes()).toHaveLength(2);
  });

  it('a holder settled `refuse` makes the linked receipt a mismatch', async () => {
    const { bob } = await judgedRun();
    await settle({ name: 'bob', serverId: 'a', decision: 'refuse' });
    expect((await present('b', { linked: [bob.receipt] })).linked).toEqual([{ status: 'review' }]);
  });

  it('after `keep` the same receipt answers `keep`; after `refuse`, `refuse`', async () => {
    await judgedRun();
    const one = await forgeReceipt({ name: 'zed', server: 'a' });
    const two = await forgeReceipt({ name: 'yan', server: 'a' });
    await present('b', { linked: [one, two] });
    expect((await present('b', { linked: [one, two] })).linked).toEqual([{ status: 'review' }, { status: 'review' }]);
    await settle({ name: 'zed', serverId: 'b', decision: 'keep' });
    await settle({ name: 'yan', serverId: 'b', decision: 'refuse' });
    expect((await present('b', { linked: [one, two] })).linked).toEqual([{ status: 'keep' }, { status: 'refuse' }]);
  });

  it('`linked` under a key other than the old one is `invalid`, and an invalid receipt never answers `refuse` (L1)', async () => {
    const { run, alice } = await judgedRun();
    const underNew = await forgeReceipt({ name: 'zed', server: 'a', signer: run.k2 });
    const otherKey = await forgeReceipt({ name: 'zed', server: 'a', signer: await createSoftwareSigner(newP256Jwk()) });
    const invalid = { status: 'invalid', code: 'RECEIPT_INVALID' };
    expect((await present('b', { linked: [underNew, otherKey, 'junk'] })).linked).toEqual([invalid, invalid, invalid]);
    // Even once the operator refused every linked note of b, an invalid receipt stays `invalid`.
    const zed = await forgeReceipt({ name: 'zed', server: 'a' });
    await present('b', { linked: [zed] });
    await settle({ serverId: 'b', allLinked: true, decision: 'refuse' });
    expect((await present('b', { linked: [underNew, zed, alice.receipt] })).linked).toEqual([invalid, { status: 'refuse' }, { status: 'matches' }]);
    expect(await linkedNotes()).toHaveLength(1);
  });

  it('a rename at the holder: the old name is no longer active, so its `linked` receipt is `invalid` and stores nothing (#144)', async () => {
    await judgedRun();
    // b stored the receipt of a name the holder renamed before the open: the holder presented only its new name. Before #144 this went
    // to review, where the registry cannot tell it from a forgery; a name that is not active needs no review (Riana's P2-5 rule).
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('alice-before', 'retired')`;
    const oldName = await forgeReceipt({ name: 'alice-before', server: 'a' });
    expect((await present('b', { linked: [oldName] })).linked).toEqual([{ status: 'invalid', code: 'RECEIPT_INVALID' }]);
    expect(await linkedNotes()).toEqual([]);
  });

  it('`linked` while presenting is BAD_REQUEST, and so is `linkedDone`', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    expect(await codeOf(present('b', { linked: [receipt] }))).toBe('BAD_REQUEST');
    expect(await codeOf(present('b', { linkedDone: true }))).toBe('BAD_REQUEST');
    expect(await notes()).toEqual([]);
  });

  it('one server\'s 100 mismatches are settled with one command (L3)', async () => {
    await judgedRun();
    await activate(...Array.from({ length: 100 }, (_, i) => `flood-${i}`));
    const forged = await Promise.all(Array.from({ length: 100 }, (_, i) => forgeReceipt({ name: `flood-${i}`, server: 'a' })));
    expect((await present('b', { linked: forged })).linked!.every((r) => r.status === 'review')).toBe(true);
    const other = await forgeReceipt({ name: 'zed', server: 'a' });
    await present('c', { linked: [other] });
    expect(await settle({ serverId: 'b', allLinked: true, decision: 'keep' })).toEqual({ notes: 100 });
    const rows = await linkedNotes();
    expect(rows.filter((r) => r.serverId === 'b').every((r) => r.verdict === 'keep')).toBe(true);
    // Only b's: c's case is still open.
    expect(rows.filter((r) => r.serverId === 'c').map((r) => r.verdict)).toEqual(['review']);
  });

  it('the review list shows a `linked` case with name and server, and no id or digest', async () => {
    const { alice } = await judgedRun();
    const otherId = await forgeReceipt({ name: 'alice', server: 'a', sub: 'd'.repeat(32) });
    await present('b', { linked: [otherId] });
    const row = (await reviewList()).find((r) => r.kind === 'linked');
    expect(row).toEqual({ name: 'alice', serverId: 'b', kind: 'linked', reasons: ['linked-mismatch'] });
    expect(JSON.stringify(await reviewList())).not.toContain(alice.id!);
  });

  it('`linkedDone` is recorded beside `done` and repeats are harmless', async () => {
    await judgedRun();
    expect(await present('b', { linkedDone: true })).toEqual({ done: true, linkedDone: true });
    expect(await present('b', { linkedDone: true })).toEqual({ done: true, linkedDone: true });
    expect(await present('a', {})).toEqual({ done: true, linkedDone: false });
  });
});

describe('the close and linked', () => {
  it('close is refused while a joined server has not sent `linkedDone`; `--accept-incomplete` lists it', async () => {
    await judgedRun();
    await present('a', { linkedDone: true });
    await present('b', { linkedDone: true });
    expect(await codeOf(closeRun())).toBe('reissue-linked-incomplete');
    expect(await testDb.reissueRun.count()).toBe(1);
    const closed = await closeRun({ acceptIncomplete: true });
    expect(closed.incomplete).toEqual(['c']);
  });

  it('close is refused while a `linked` note is unsettled; after the close no `linked` note remains', async () => {
    await judgedRun();
    await present('b', { linked: [await forgeReceipt({ name: 'zed', server: 'a' })] });
    for (const s of ['a', 'b', 'c']) await present(s, { linkedDone: true });
    expect(await codeOf(closeRun())).toBe('reissue-linked-open');
    await settle({ name: 'zed', serverId: 'b', decision: 'refuse' });
    await closeRun();
    expect(await testDb.reissueNote.count()).toBe(0);
  });
});
