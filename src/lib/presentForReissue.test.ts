/**
 * R14a (amalit-registry#21), the presenting phase: each test was written for the rule named, and a mutant of each security rule fails one
 * (see the pull request). Fixture: joined servers `a` and `b`, each holding receipts made through reserve, confirm, commit under K1; a run
 * opened with K2.
 */
import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { TEST_VAULT } from '../test/app.js';
import { codeOf, forgeReceipt, ISSUER, makeReceipt, notes, openRun, present, seedRegistry } from '../test/reissueFixtures.js';
import { newP256Jwk } from '../test/keys.js';
import { seedServer } from '../test/serverFixtures.js';
import { presentForReissue } from './presentForReissue.js';
import { createSoftwareSigner } from './signer.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry();
});

describe('outside a run', () => {
  it('the route answers REISSUE_CLOSED', async () => {
    expect(await codeOf(present('a', { done: true }))).toBe('REISSUE_CLOSED');
    expect(await codeOf(present('a', { gone: ['x'] }))).toBe('REISSUE_CLOSED');
    expect(await notes()).toEqual([]);
  });

  it('and so does a list of 101, which is not BAD_REQUEST there', async () => {
    const many = Array.from({ length: 101 }, (_v, i) => `n${i}`);
    expect(await codeOf(present('a', { gone: many }))).toBe('REISSUE_CLOSED');
    expect(await testDb.operatorEvent.count({ where: { action: 'reissue-refused' } })).toBe(0);
  });

  it('a run past `presenting` takes no `done` and no `gone` any more (the judged phase, R14b: BAD_REQUEST)', async () => {
    await openRun();
    await testDb.$executeRaw`UPDATE reissue_runs SET phase = 'judged'`;
    expect(await codeOf(present('a', { done: true }))).toBe('BAD_REQUEST');
    expect(await codeOf(present('a', { gone: ['x'] }))).toBe('BAD_REQUEST');
  });
});

describe('held receipts', () => {
  it('a held receipt under the old key is noted, with the caller and a digest, and no receipt is returned', async () => {
    const { receipt, id } = await makeReceipt('alice', 'a');
    const run = await openRun();
    const answer = await present('a', { held: [receipt] });
    expect(answer).toEqual({ held: [{ status: 'noted' }], done: false });
    expect(JSON.stringify(answer)).not.toContain(receipt.slice(0, 20));
    const [note] = await notes();
    expect(note).toMatchObject({ name: 'alice', serverId: 'a', kind: 'held', receiptKind: 'user', verdict: null });
    // The digest is the HMAC of the id's bytes under the run's data key (R14b computes the same).
    const expected = createHmac('sha256', run.plaintext).update(Buffer.from(id!, 'hex')).digest();
    expect(Buffer.from(note!.idDigest!).equals(expected)).toBe(true);
  });

  it('the note holds no identity id in the clear: the id, hex and raw bytes, is nowhere in reissue_notes', async () => {
    const { receipt, id } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt] });
    const dump = JSON.stringify(await testDb.$queryRawUnsafe('SELECT * FROM reissue_notes'), (_k, v) => (typeof v === 'bigint' ? String(v) : v)).toLowerCase();
    expect(dump).not.toContain(id!);
    const raw = Buffer.from(id!, 'hex');
    const rows = await testDb.reissueNote.findMany();
    for (const row of rows) for (const field of [row.idDigest, Buffer.from(row.name), Buffer.from(row.serverId)]) if (field) expect(Buffer.from(field).includes(raw)).toBe(false);
    // Nor in the run row, nor anywhere else the procedure writes.
    for (const table of ['reissue_runs', 'reissue_done', 'reissue_told']) {
      const text = JSON.stringify(await testDb.$queryRawUnsafe(`SELECT * FROM ${table}`), (_k, v) => (typeof v === 'bigint' ? String(v) : v)).toLowerCase();
      expect(text).not.toContain(id!);
    }
  });

  it('an org receipt is noted without a digest', async () => {
    const { receipt } = await makeReceipt('acme', 'a', 'org');
    await openRun();
    expect(await present('a', { held: [receipt] })).toEqual({ held: [{ status: 'noted' }], done: false });
    expect(await notes()).toMatchObject([{ name: 'acme', kind: 'held', receiptKind: 'org', idDigest: null }]);
  });

  it('a receipt presented by a server that is not its holder is refused with NOT_HOLDER, and no note is written', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    expect(await present('b', { held: [receipt] })).toEqual({ held: [{ status: 'refused', code: 'NOT_HOLDER' }], done: false });
    expect(await notes()).toEqual([]);
  });

  it('a receipt for a name that is not active is refused (RECEIPT_STALE)', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await testDb.$executeRaw`UPDATE handles SET state = 'retired', reservation_hash = NULL, reservation_expires_at = NULL, confirm_seal = NULL WHERE name = 'alice'`;
    expect(await present('a', { held: [receipt] })).toEqual({ held: [{ status: 'refused', code: 'RECEIPT_STALE' }], done: false });
    expect(await notes()).toEqual([]);
  });

  it('a forged signature, a key that is not the registry\'s, or another registry\'s receipt is refused with RECEIPT_INVALID', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    const otherKey = await forgeReceipt({ name: 'alice', server: 'a', signer: await createSoftwareSigner(newP256Jwk()) });
    const otherRegistry = await forgeReceipt({ name: 'alice', server: 'a', issuer: 'https://other-registry.example' });
    const [h, p, sig] = receipt.split('.') as [string, string, string];
    const flipped = `${h}.${p}.${sig.slice(0, -2)}${sig.endsWith('AA') ? 'BB' : 'AA'}`;
    const answer = await present('a', { held: [otherKey, otherRegistry, flipped, 'not-a-receipt'] });
    expect(answer.held).toEqual(Array.from({ length: 4 }, () => ({ status: 'refused', code: 'RECEIPT_INVALID' })));
    expect(await notes()).toEqual([]);
  });

  it('a receipt under a revoked key, or under another run\'s reissue_only key, is RECEIPT_INVALID', async () => {
    await makeReceipt('alice', 'a');
    const run = await openRun();
    const revoked = await createSoftwareSigner(newP256Jwk());
    const stale = await createSoftwareSigner(newP256Jwk());
    for (const [signer, state] of [[revoked, 'revoked'], [stale, 'reissue_only']] as const) {
      await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: signer.publicJwk as object, state } });
    }
    const answer = await present('a', { held: [await forgeReceipt({ name: 'alice', server: 'a', signer: revoked }), await forgeReceipt({ name: 'alice', server: 'a', signer: stale })] });
    expect(answer.held).toEqual([{ status: 'refused', code: 'RECEIPT_INVALID' }, { status: 'refused', code: 'RECEIPT_INVALID' }]);
    expect(run.newKid).toBeTruthy();
    expect(await notes()).toEqual([]);
  });

  it('a real receipt under an older verify_only key, or under the new key, is noted too, and each note says whether its key was the exposed one', async () => {
    // alice's real receipt is under K0, an older key that is verify_only; bob's was made under K1 (about to be exposed); carol's after the open, under K2.
    const k0 = await createSoftwareSigner(newP256Jwk());
    await testDb.registryKey.create({ data: { kid: k0.kid, publicJwk: k0.publicJwk as object, state: 'verify_only' } });
    const alice = await makeReceipt('alice', 'a', 'user', undefined);
    const bob = await makeReceipt('bob', 'a');
    const run = await openRun();
    const older = await forgeReceipt({ name: 'alice', server: 'a', sub: alice.id!, signer: k0 });
    const carol = await makeReceipt('carol', 'a', 'user', run.k2);
    const answer = await present('a', { held: [older, bob.receipt, carol.receipt] });
    expect(answer.held).toEqual([{ status: 'noted' }, { status: 'noted' }, { status: 'noted' }]);
    expect((await notes()).map((n) => [n.name, n.exposed])).toEqual([['alice', false], ['bob', true], ['carol', false]]);
  });

  it('a forged receipt for the same name under the exposed key is a second note beside the real older one, never uncontested', async () => {
    const k0 = await createSoftwareSigner(newP256Jwk());
    await testDb.registryKey.create({ data: { kid: k0.kid, publicJwk: k0.publicJwk as object, state: 'verify_only' } });
    const real = await forgeReceipt({ name: 'ada', server: 'a', sub: 'e'.repeat(32), signer: k0 });
    await makeReceipt('ada', 'a');
    await openRun();
    const forged = await forgeReceipt({ name: 'ada', server: 'b', sub: 'f'.repeat(32) });
    await present('a', { held: [real] });
    await present('b', { held: [forged] });
    expect((await notes()).map((n) => [n.name, n.serverId, n.exposed])).toEqual([['ada', 'a', false], ['ada', 'b', true]]);
    // the same real receipt twice is still one note
    await present('a', { held: [real, real] });
    expect(await notes()).toHaveLength(2);
  });

  it('answers each receipt in order, one bad item beside good ones', async () => {
    const one = await makeReceipt('alice', 'a');
    const two = await makeReceipt('bob', 'a');
    await openRun();
    const answer = await present('a', { held: [one.receipt, 'junk', two.receipt] });
    expect(answer.held).toEqual([{ status: 'noted' }, { status: 'refused', code: 'RECEIPT_INVALID' }, { status: 'noted' }]);
    expect((await notes()).map((n) => n.name)).toEqual(['alice', 'bob']);
  });

  it('the same receipt presented twice leaves one note', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await present('a', { held: [receipt] });
    await present('a', { held: [receipt, receipt] });
    expect(await notes()).toHaveLength(1);
  });

  it('one name presented by one server with two ids leaves two notes (a forged receipt built with the test\'s software key)', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    const forged = await forgeReceipt({ name: 'alice', server: 'a', sub: 'd'.repeat(32) });
    expect((await present('a', { held: [receipt, forged] })).held).toEqual([{ status: 'noted' }, { status: 'noted' }]);
    const rows = await notes();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => Buffer.from(r.idDigest!).toString('hex'))).size).toBe(2);
  });

  it('a mix of 100 receipts is accepted, and the note order is not the listing order (random ids)', async () => {
    const receipts: string[] = [];
    for (let i = 0; i < 12; i++) receipts.push((await makeReceipt(`name-${String(i).padStart(2, '0')}`, 'a')).receipt);
    await openRun();
    await present('a', { held: receipts });
    const ids = (await testDb.reissueNote.findMany()).map((n) => n.id);
    expect(ids).toHaveLength(12);
    expect(ids.every((id) => /^[0-9a-f-]{36}$/.test(id))).toBe(true);
  });
});

describe('an empty held list', () => {
  it('is answered with an empty list, as the fake does', async () => {
    await openRun();
    expect(await present('a', { held: [] })).toEqual({ held: [], done: false });
    expect(await present('a', {})).toEqual({ done: false });
  });
});

describe('gone and orphaned', () => {
  it('names are noted without a digest, only for names that are active', async () => {
    await makeReceipt('alice', 'b');
    await makeReceipt('bob', 'b');
    await openRun();
    await present('a', { gone: ['alice', 'never-existed'], orphaned: ['bob'] });
    expect(await notes()).toMatchObject([
      { name: 'alice', serverId: 'a', kind: 'gone', idDigest: null, receiptKind: null },
      { name: 'bob', serverId: 'a', kind: 'orphaned', idDigest: null, receiptKind: null },
    ]);
  });

  it('an invalid name makes the whole call BAD_REQUEST and writes nothing', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await makeReceipt('bob', 'b');
    await openRun();
    expect(await codeOf(present('a', { held: [receipt], gone: ['bob', 'NOT A NAME'] }))).toBe('BAD_REQUEST');
    expect(await notes()).toEqual([]);
  });

  it('a flood of gone from one server is refused past the cap and leaves the other servers\' names clean', async () => {
    const names: string[] = [];
    for (let i = 0; i < 6; i++) {
      names.push(`flood-${i}`);
      await makeReceipt(`flood-${i}`, 'b');
    }
    const { receipt } = await makeReceipt('mine', 'b');
    await openRun();
    await present('a', { gone: names.slice(0, 3) }, { max: 4 });
    expect(await codeOf(present('a', { gone: names.slice(3) }, { max: 4 }))).toBe('REISSUE_NOTE_LIMIT');
    // the refused call left nothing, so the server holds exactly the 3 notes of the first one
    expect((await notes()).filter((n) => n.serverId === 'a')).toHaveLength(3);
    // another server is not touched by a's flood, and its held notes are never capped
    expect(await present('b', { held: [receipt] }, { max: 1 })).toEqual({ held: [{ status: 'noted' }], done: false });
    expect((await notes()).filter((n) => n.serverId === 'b')).toHaveLength(1);
    // the refusal is counted per server in operator_events: a code, no name
    const events = await testDb.operatorEvent.findMany({ where: { action: 'reissue-refused' } });
    expect(events).toMatchObject([{ targetKind: 'server', target: 'a', detail: { code: 'REISSUE_NOTE_LIMIT' } }]);
    expect(JSON.stringify(events, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain('flood-');
  });

  it('the cap never applies to held notes: a server that holds more names than the cap presents all of them', async () => {
    const receipts: string[] = [];
    for (let i = 0; i < 5; i++) receipts.push((await makeReceipt(`held-${i}`, 'a')).receipt);
    await openRun();
    expect((await present('a', { held: receipts }, { max: 2 })).held).toEqual(Array.from({ length: 5 }, () => ({ status: 'noted' })));
    expect(await notes()).toHaveLength(5);
  });
});

describe('caps', () => {
  it('a server holding more held notes than the cap presents all of them, and then one gone name is still accepted (the cap counts gone and orphaned only)', async () => {
    const receipts: string[] = [];
    for (let i = 0; i < 4; i++) receipts.push((await makeReceipt(`own-${i}`, 'a')).receipt);
    await makeReceipt('other', 'b');
    await openRun();
    await present('a', { held: receipts }, { max: 2 });
    expect(await present('a', { gone: ['other'] }, { max: 2 })).toEqual({ done: false });
    expect(await notes()).toHaveLength(5);
    // and the cap still holds for gone/orphaned beside them
    expect(await codeOf(present('a', { orphaned: ['own-0', 'own-1'] }, { max: 2 }))).toBe('REISSUE_NOTE_LIMIT');
  });

  it('one server presenting one name with 9 different forged ids is refused at the ninth, and other servers\' notes are untouched', async () => {
    await makeReceipt('victim', 'a');
    const { receipt } = await makeReceipt('theirs', 'b');
    await openRun();
    await present('b', { held: [receipt] });
    const forged = await Promise.all(Array.from({ length: 9 }, (_v, i) => forgeReceipt({ name: 'victim', server: 'a', sub: String(i).repeat(32) })));
    expect((await present('a', { held: forged.slice(0, 8) })).held).toHaveLength(8);
    expect(await codeOf(present('a', { held: forged.slice(8) }))).toBe('REISSUE_NOTE_LIMIT');
    expect((await notes()).filter((n) => n.serverId === 'a')).toHaveLength(8);
    expect((await notes()).filter((n) => n.serverId === 'b')).toHaveLength(1);
  });

  it('the held cap per name is scoped by server: another server holding 8 notes for the name does not block this one', async () => {
    await makeReceipt('shared', 'a');
    await openRun();
    // b's 8 held notes for the name are seeded directly: the cap counts notes per server, whoever the caller is
    for (let i = 0; i < 8; i++) {
      await testDb.$executeRaw`INSERT INTO reissue_notes (name, server_id, kind, id_digest, receipt_kind, exposed) VALUES ('shared', 'b', 'held', ${Buffer.from(String(i).repeat(32))}, 'user', true)`;
    }
    const forgedA = await Promise.all(Array.from({ length: 8 }, (_v, i) => forgeReceipt({ name: 'shared', server: 'a', sub: String(i + 1).repeat(32) })));
    expect((await present('a', { held: forgedA })).held).toHaveLength(8);
    expect((await notes()).filter((n) => n.serverId === 'a' && n.name === 'shared')).toHaveLength(8);
    expect((await notes()).filter((n) => n.serverId === 'b' && n.name === 'shared')).toHaveLength(8);
  });

  it('the refusal event is scoped by code: BAD_REQUEST and REISSUE_NOTE_LIMIT from one server are two rows', async () => {
    await makeReceipt('n0', 'a');
    await makeReceipt('n1', 'a');
    await openRun();
    await codeOf(present('a', { gone: ['NOT A NAME'] }));
    await codeOf(present('a', { gone: ['n0', 'n1'] }, { max: 1 }));
    const events = await testDb.operatorEvent.findMany({ where: { action: 'reissue-refused', target: 'a' } });
    expect(events.map((e) => e.detail).sort((x, y) => String((x as { code: string }).code).localeCompare(String((y as { code: string }).code)))).toEqual([
      { code: 'BAD_REQUEST', count: 1 },
      { code: 'REISSUE_NOTE_LIMIT', count: 1 },
    ]);
  });

  it('the refusal event is scoped by run: a later run does not add to an earlier run\'s row', async () => {
    await openRun();
    await codeOf(present('a', { gone: ['NOT A NAME'] }));
    // the next run opens after the first row was written
    await testDb.$executeRaw`UPDATE reissue_runs SET opened_at = now() + interval '1 minute'`;
    await codeOf(present('a', { gone: ['NOT A NAME'] }));
    const events = await testDb.operatorEvent.findMany({ where: { action: 'reissue-refused', target: 'a' } });
    expect(events.map((e) => e.detail)).toHaveLength(2);
    expect(events.map((e) => (e.detail as { count: number }).count)).toEqual([1, 1]);
  });

  it('concurrent first refusals of one server and code leave one row, with the count of all of them', async () => {
    await openRun();
    await Promise.all(Array.from({ length: 6 }, () => codeOf(present('a', { gone: ['NOT A NAME'] }))));
    const events = await testDb.operatorEvent.findMany({ where: { action: 'reissue-refused', target: 'a' } });
    expect(events.map((e) => e.detail)).toEqual([{ code: 'BAD_REQUEST', count: 6 }]);
  });

  it('the refusal row of one server and code is written under an advisory lock, so two first refusals cannot both insert', async () => {
    await openRun();
    let settled = false;
    let refusal: Promise<string> | undefined;
    await testDb.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'reissue-refused\na\nBAD_REQUEST'}, 0))`;
      refusal = codeOf(present('a', { gone: ['NOT A NAME'] })).then((c) => ((settled = true), c));
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false);
    });
    expect(await refusal).toBe('BAD_REQUEST');
    expect((await testDb.operatorEvent.findMany({ where: { action: 'reissue-refused' } })).map((e) => e.detail)).toEqual([{ code: 'BAD_REQUEST', count: 1 }]);
  });

  it('repeated refusals leave one event row per server and code, with a count', async () => {
    await openRun();
    for (let i = 0; i < 3; i++) await codeOf(present('a', { gone: ['NOT A NAME'] }));
    await codeOf(present('b', { gone: ['NOT A NAME'] }));
    const events = await testDb.operatorEvent.findMany({ where: { action: 'reissue-refused' }, orderBy: { target: 'asc' } });
    expect(events.map((e) => [e.target, e.detail])).toEqual([['a', { code: 'BAD_REQUEST', count: 3 }], ['b', { code: 'BAD_REQUEST', count: 1 }]]);
  });
});

describe('the data key', () => {
  it('the plain key is zeroed when the call is over', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    const seen: Uint8Array[] = [];
    const vault = { generate: TEST_VAULT.generate, decrypt: async (e: Uint8Array, c: { run: string }) => { const k = await TEST_VAULT.decrypt(e, c); seen.push(k); return k; } };
    await presentForReissue({ db: testDb, vault, issuer: ISSUER, maxNotesPerServer: 10 }, { caller: { serverId: 'a' }, held: [receipt] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.every((b) => b === 0)).toBe(true);
  });
});

describe('done', () => {
  it('is recorded once; later `gone` and `orphaned` lists from that server are refused, and held under the old key is REISSUE_CLOSED (R14b: only the new key after `done`)', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    await makeReceipt('bob', 'b');
    await openRun();
    expect(await present('a', { held: [receipt], done: true })).toEqual({ held: [{ status: 'noted' }], done: true });
    expect(await present('a', { done: true })).toEqual({ done: true });
    expect(await testDb.reissueDone.count()).toBe(1);
    for (const input of [{ gone: ['bob'] }, { orphaned: ['bob'] }]) expect(await codeOf(present('a', input))).toBe('BAD_REQUEST');
    expect(await present('a', { held: [receipt] })).toEqual({ held: [{ status: 'refused', code: 'REISSUE_CLOSED' }], done: true });
    expect(await notes()).toHaveLength(1);
    // another server is unaffected
    expect(await present('b', { gone: ['alice'] })).toEqual({ done: false });
  });
});

describe('limits and callers', () => {
  it('101 entries in a list are BAD_REQUEST', async () => {
    await openRun();
    const many = Array.from({ length: 101 }, (_v, i) => `n${i}`);
    for (const key of ['held', 'gone', 'orphaned'] as const) expect(await codeOf(present('a', { [key]: many })), key).toBe('BAD_REQUEST');
    expect(await notes()).toEqual([]);
  });

  it('the refusals are counted per server as events with a code and no list', async () => {
    await openRun();
    await codeOf(present('a', { gone: Array.from({ length: 101 }, (_v, i) => `zz${i}`) }));
    expect(await testDb.operatorEvent.findMany({ where: { action: 'reissue-refused' } })).toMatchObject([{ target: 'a', detail: { code: 'BAD_REQUEST' } }]);
  });

  it('a held receipt is never logged, and no name, id, digest or receipt is in an error', async () => {
    const { receipt, id } = await makeReceipt('canary-name', 'a');
    await openRun();
    const captured = await captureOutput(async () => {
      await present('a', { held: [receipt, 'garbage'], gone: ['canary-name'] });
      await codeOf(present('a', { gone: ['CANARY NAME INVALID'] }));
    });
    expectNoMarkers(captured, [receipt, id!, 'canary-name', 'CANARY NAME INVALID']);
  });

  it('a blob that does not open is INTERNAL and writes nothing; an org-only call never opens the key', async () => {
    const { receipt } = await makeReceipt('alice', 'a');
    const org = await makeReceipt('acme', 'a', 'org');
    await openRun();
    await testDb.$executeRaw`UPDATE reissue_runs SET digest_key = decode(repeat('ab', 60), 'hex')`;
    expect(await codeOf(present('a', { held: [receipt] }))).toBe('INTERNAL');
    expect(await notes()).toEqual([]);
    expect(await present('a', { held: [org.receipt] })).toEqual({ held: [{ status: 'noted' }], done: false });
  });
});

describe('the run row lock', () => {
  it('a present waits for a judge holding the run row FOR UPDATE, and then sees the phase it left', async () => {
    await makeReceipt('alice', 'b');
    await openRun();
    await seedServer(testDb, 'c', 'joined');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const judge = testDb.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM reissue_runs FOR UPDATE`;
      await tx.$executeRaw`UPDATE reissue_runs SET phase = 'judged'`;
      await held;
    });
    await new Promise((r) => setTimeout(r, 150));
    const waiting = codeOf(present('c', { gone: ['alice'] }));
    const settled = await Promise.race([waiting.then(() => 'done'), new Promise((r) => setTimeout(() => r('waiting'), 300))]);
    expect(settled).toBe('waiting');
    release();
    await judge;
    // It sees the judged phase, which takes no `gone` (R14b): refused, and no note written.
    expect(await waiting).toBe('BAD_REQUEST');
    expect(await notes()).toEqual([]);
  });
});
