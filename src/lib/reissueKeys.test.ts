/**
 * R14b (amalit-registry#22) on top of #140's `exposed` flag, and the decisions on #22 and PR #141:
 *  - a `held` receipt under the run's NEW key is still noted after `done`, until the judging; nothing else is (#22 point 4: Bo
 *    8255032959, Riana 8255024760, Victor 8255084259);
 *  - only a receipt under the EXPOSED key is issued anew; the rules count servers and ids, not rows; `linked` matches the holder's note
 *    under any key; the close counts only names no server holds a good receipt for (Victor's FIT on #141, 8255118314);
 *  - the operator's `issue` is refused when nothing is exposed, when another server already has the name (Victor 8255480641 point 6),
 *    and when the id was already settled `issue` for another name (Bo 8255144382).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { newP256Jwk } from '../test/keys.js';
import { allDone, closeRun, codeOf, forgeReceipt, judge, makeReceipt, notes, openRun, present, seedRegistry, settle, verdicts } from '../test/reissueFixtures.js';
import { createSoftwareSigner, type DigestSigner } from './signer.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry();
});

/** An older registry key K0, `verify_only`: a receipt under it is real and still good. */
async function olderKey(): Promise<DigestSigner> {
  const k0 = await createSoftwareSigner(newP256Jwk());
  await testDb.registryKey.create({ data: { kid: k0.kid, publicJwk: k0.publicJwk as object, state: 'verify_only' } });
  return k0;
}

const noted = (n: number) => Array.from({ length: n }, () => ({ status: 'noted' }));

describe('after `done`: held under the new key, until the judging', () => {
  it('a name claimed after `done` is noted, not exposed, and the judging counts it for its server; no event is written for it', async () => {
    const alice = await makeReceipt('alice', 'a');
    const run = await openRun();
    await present('a', { held: [alice.receipt], done: true });
    await present('b', { done: true });
    const carol = await makeReceipt('carol', 'a', 'user', run.k2);
    const eventsBefore = await testDb.operatorEvent.count();
    expect(await present('a', { held: [carol.receipt] })).toEqual({ held: noted(1), done: true });
    expect(await testDb.operatorEvent.count()).toBe(eventsBefore);
    expect((await notes()).map((n) => [n.name, n.exposed])).toEqual([['alice', true], ['carol', false]]);
    const result = await judge();
    expect(result.servers.find((s) => s.serverId === 'a')).toMatchObject({ unexposed: 1 });
    expect(result.clean).toBe(2);
  });

  it('a forged exposed-key receipt for that name from another server is a conflict: both to review, and the forgery gets no receipt', async () => {
    const run = await openRun();
    await present('a', { done: true });
    const carol = await makeReceipt('carol', 'a', 'user', run.k2);
    const forged = await forgeReceipt({ name: 'carol', server: 'b' });
    await present('b', { held: [forged], done: true });
    await present('a', { held: [carol.receipt] });
    await judge();
    expect(await verdicts()).toEqual({ 'carol/a/held': 'review', 'carol/b/held': 'review' });
    expect((await present('b', { held: [forged] })).held).toEqual([{ status: 'review' }]);
    // The operator cannot issue the forgery while a holds the name under the new key.
    expect(await codeOf(settle({ name: 'carol', serverId: 'b', decision: 'issue' }))).toBe('reissue-name-held-elsewhere');
    expect((await present('b', { held: [forged] })).held).toEqual([{ status: 'review' }]);
  });

  it('a new-key receipt after `done` from a server that is not its holder is NOT_HOLDER', async () => {
    const run = await openRun();
    await allDone();
    const carol = await makeReceipt('carol', 'a', 'user', run.k2);
    expect((await present('b', { held: [carol.receipt] })).held).toEqual([{ status: 'refused', code: 'NOT_HOLDER' }]);
    expect(await notes()).toEqual([]);
  });

  it('after `done`, held under the exposed or an older key is REISSUE_CLOSED (a good receipt, never RECEIPT_INVALID), and `gone` and `orphaned` are BAD_REQUEST', async () => {
    const k0 = await olderKey();
    const alice = await makeReceipt('alice', 'a');
    const bob = await makeReceipt('bob', 'a');
    const older = await forgeReceipt({ name: 'alice', server: 'a', sub: alice.id!, signer: k0 });
    await openRun();
    await present('a', { done: true });
    expect((await present('a', { held: [older, bob.receipt] })).held).toEqual([
      { status: 'refused', code: 'REISSUE_CLOSED' },
      { status: 'refused', code: 'REISSUE_CLOSED' },
    ]);
    for (const input of [{ gone: ['bob'] }, { orphaned: ['bob'] }, { held: [], gone: ['bob'] }]) expect(await codeOf(present('a', input))).toBe('BAD_REQUEST');
    expect(await notes()).toEqual([]);
  });

  it('the judging closes the window: a new-key held after it is never noted', async () => {
    const run = await openRun();
    await allDone();
    await judge();
    const carol = await makeReceipt('carol', 'a', 'user', run.k2);
    expect((await present('a', { held: [carol.receipt] })).held).toEqual([{ status: 'refused', code: 'REISSUE_CLOSED' }]);
    expect(await notes()).toEqual([]);
  });
});

describe('judged: only the exposed key is issued anew', () => {
  it('one server with one id under two keys is one holder: clean, the exposed receipt is issued, the other is REISSUE_CLOSED', async () => {
    const k0 = await olderKey();
    const alice = await makeReceipt('alice', 'a');
    const older = await forgeReceipt({ name: 'alice', server: 'a', sub: alice.id!, signer: k0 });
    await openRun();
    await present('a', { held: [alice.receipt, older] });
    await allDone();
    expect(await judge()).toMatchObject({ clean: 1, review: 0 });
    expect((await notes()).map((n) => [n.exposed, n.verdict]).sort()).toEqual([[false, 'clean'], [true, 'clean']]);
    expect((await present('a', { held: [alice.receipt] })).held![0]!.status).toBe('issued');
    expect((await present('a', { held: [older] })).held).toEqual([{ status: 'refused', code: 'REISSUE_CLOSED' }]);
  });

  it('an exposed-key receipt whose id the server noted only under another key gets nothing: it matches no exposed note', async () => {
    const k0 = await olderKey();
    const alice = await makeReceipt('alice', 'a');
    const older = await forgeReceipt({ name: 'alice', server: 'a', sub: alice.id!, signer: k0 });
    await openRun();
    await present('a', { held: [older] });
    await allDone();
    await judge();
    expect((await present('a', { held: [alice.receipt] })).held).toEqual([{ status: 'refused', code: 'RECEIPT_INVALID' }]);
  });

  it('one call with an issuable receipt and a late new-key held: the first is issued, the second is REISSUE_CLOSED (Bo 8256415278)', async () => {
    const alice = await makeReceipt('alice', 'a');
    const run = await openRun();
    await present('a', { held: [alice.receipt] });
    await allDone();
    await judge();
    const late = await makeReceipt('carol', 'a', 'user', run.k2);
    const answer = await present('a', { held: [alice.receipt, late.receipt] });
    expect(answer.held![0]!.status).toBe('issued');
    expect(answer.held![1]).toEqual({ status: 'refused', code: 'REISSUE_CLOSED' });
    expect((await notes()).map((n) => n.name)).toEqual(['alice']);
  });

  it('one id under an older key for one name: `issue` for a second name with that id is refused (Victor 8256427867)', async () => {
    const k0 = await olderKey();
    const alice = await makeReceipt('alice', 'a');
    const older = await forgeReceipt({ name: 'alice', server: 'a', sub: alice.id!, signer: k0 });
    await makeReceipt('bob', 'b');
    await openRun();
    const forgedBob = await forgeReceipt({ name: 'bob', server: 'b', sub: alice.id! });
    await present('a', { held: [older] });
    await present('b', { held: [forgedBob] });
    await allDone();
    await judge();
    expect(await verdicts()).toEqual({ 'alice/a/held': 'review', 'bob/b/held': 'review' });
    expect(await codeOf(settle({ name: 'bob', serverId: 'b', decision: 'issue' }))).toBe('reissue-id-has-name');
    expect((await present('b', { held: [forgedBob] })).held).toEqual([{ status: 'review' }]);
  });

  it('`issue` is refused for a server whose notes for the name are all under another key, and for the forger beside it', async () => {
    const k0 = await olderKey();
    const real = await forgeReceipt({ name: 'ada', server: 'a', sub: 'e'.repeat(32), signer: k0 });
    await makeReceipt('ada', 'a');
    await openRun();
    const forged = await forgeReceipt({ name: 'ada', server: 'b', sub: 'f'.repeat(32) });
    await present('a', { held: [real] });
    await present('b', { held: [forged] });
    await allDone();
    await judge();
    expect(await codeOf(settle({ name: 'ada', serverId: 'a', decision: 'issue' }))).toBe('reissue-no-exposed-note');
    expect(await codeOf(settle({ name: 'ada', serverId: 'b', decision: 'issue' }))).toBe('reissue-name-held-elsewhere');
    expect(await verdicts()).toEqual({ 'ada/a/held': 'review', 'ada/b/held': 'review' });
  });

  it('`issue` is refused once another server\'s note is settled: a later decision cannot recall a receipt already fetched', async () => {
    const alice = await makeReceipt('alice', 'a');
    await openRun();
    const forged = await forgeReceipt({ name: 'alice', server: 'b', sub: 'f'.repeat(32) });
    await present('a', { held: [alice.receipt] });
    await present('b', { held: [forged] });
    await allDone();
    await judge();
    await settle({ name: 'alice', serverId: 'a', decision: 'issue' });
    expect((await present('a', { held: [alice.receipt] })).held![0]!.status).toBe('issued');
    expect(await codeOf(settle({ name: 'alice', serverId: 'b', decision: 'issue' }))).toBe('reissue-name-held-elsewhere');
    expect((await present('b', { held: [forged] })).held).toEqual([{ status: 'refused' }]);
    // Nor can the settled note be refused to make room: approve, refuse, approve another would give the name a second holder.
    expect(await codeOf(settle({ name: 'alice', serverId: 'a', decision: 'refuse' }))).toBe('reissue-name-settled');
    expect(await verdicts()).toEqual({ 'alice/a/held': 'settled', 'alice/b/held': 'refused' });
  });

  it('a clean note cannot be refused either: its receipt may be fetched already', async () => {
    const alice = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [alice.receipt] });
    await allDone();
    await judge();
    expect(await codeOf(settle({ name: 'alice', serverId: 'a', decision: 'refuse' }))).toBe('reissue-name-settled');
    expect(await verdicts()).toEqual({ 'alice/a/held': 'clean' });
  });

  it('two names for one id: the first is issued, the second is refused and nothing is issued for it (Bo 8255144382)', async () => {
    const alice = await makeReceipt('alice', 'a');
    await makeReceipt('bob', 'b');
    await openRun();
    // A forged receipt pairs bob with alice's real id.
    const forgedBob = await forgeReceipt({ name: 'bob', server: 'b', sub: alice.id! });
    await present('a', { held: [alice.receipt] });
    await present('b', { held: [forgedBob] });
    await allDone();
    await judge();
    expect(await verdicts()).toEqual({ 'alice/a/held': 'review', 'bob/b/held': 'review' });
    await settle({ name: 'alice', serverId: 'a', decision: 'issue' });
    const refused = settle({ name: 'bob', serverId: 'b', decision: 'issue' });
    await expect(refused).rejects.toMatchObject({ reason: 'reissue-id-has-name', lines: [] });
    expect((await verdicts())['bob/b/held']).toBe('review');
    expect((await present('b', { held: [forgedBob] })).held).toEqual([{ status: 'review' }]);
    expect((await present('a', { held: [alice.receipt] })).held![0]!.status).toBe('issued');
  });
});

describe('linked and the close, across keys', () => {
  it('`linked` matches the holder\'s note under another key, and stores nothing', async () => {
    const k0 = await olderKey();
    const alice = await makeReceipt('alice', 'a');
    const older = await forgeReceipt({ name: 'alice', server: 'a', sub: alice.id!, signer: k0 });
    await openRun();
    await present('a', { held: [older] });
    await allDone();
    await judge();
    // b stores alice's old-key receipt for an account it received by link from a.
    expect((await present('b', { linked: [alice.receipt] })).linked).toEqual([{ status: 'matches' }]);
    expect(await notes()).toHaveLength(1);
  });

  it('the close counts only names no server holds a good receipt for', async () => {
    const k0 = await olderKey();
    const alice = await makeReceipt('alice', 'a');
    const older = await forgeReceipt({ name: 'alice', server: 'a', sub: alice.id!, signer: k0 });
    const bob = await makeReceipt('bob', 'a');
    const ada = await makeReceipt('ada', 'a');
    const adaOlder = await forgeReceipt({ name: 'ada', server: 'a', sub: ada.id!, signer: k0 });
    await openRun();
    const forgedBob = await forgeReceipt({ name: 'bob', server: 'b', sub: 'f'.repeat(32) });
    const forgedAda = await forgeReceipt({ name: 'ada', server: 'b', sub: 'f'.repeat(32) });
    await present('a', { held: [older, bob.receipt, adaOlder] });
    await present('b', { held: [forgedBob, forgedAda] });
    await allDone();
    await judge();
    for (const name of ['bob', 'ada']) for (const serverId of ['a', 'b']) await settle({ name, serverId, decision: 'refuse' });
    // alice keeps her good K0 receipt, and so does ada although her K0 note was refused (the key is not revoked); bob has none.
    expect((await closeRun({ acceptIncomplete: true })).withoutReceipt).toBe(1);
  });
});
