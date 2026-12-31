/**
 * amalit-registry#144 (R14b follow-up, #141 LOCAL F2): #140's two rules for `gone` and `orphaned` notes, applied to `linked` notes in the
 * judged phase. (1) A `linked` receipt for a name that is not `active` is `invalid` and stores nothing. (2) The `linked` notes one server may
 * hold are capped by `maxNotesPerServer`; past it the whole call is `REISSUE_NOTE_LIMIT` and rolled back. The cap counts that server's
 * `linked` notes only: another server's do not count against it, nor do its own `gone` and `orphaned` notes (their budget closed at `done`).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { allDone, codeOf, forgeReceipt, judge, makeReceipt, notes, openRun, present, seedRegistry } from '../test/reissueFixtures.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry(['a', 'b', 'c']);
});

const linkedNotes = async () => (await notes()).filter((n) => n.kind === 'linked');

/** Active names nobody presented: a `linked` receipt for one is a mismatch. */
async function activate(...names: string[]): Promise<void> {
  for (const name of names) await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES (${name}, 'active')`;
}

/** A judged run in which a holds alice (clean). */
async function judgedRun(o: { cGone?: string[] } = {}) {
  const alice = await makeReceipt('alice', 'a');
  await openRun();
  await present('a', { held: [alice.receipt] });
  if (o.cGone) await present('c', { gone: o.cGone });
  await allDone();
  await judge();
  return { alice };
}

const forgedFor = (names: string[]) => Promise.all(names.map((name) => forgeReceipt({ name, server: 'a' })));

describe('a linked receipt for a name that is not active', () => {
  it('is `invalid` and stores nothing: a retired name, and a name the registry never had', async () => {
    await judgedRun();
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('old-name', 'retired')`;
    const [retired, unknown] = await forgedFor(['old-name', 'never-had']);
    const answer = await present('b', { linked: [retired!, unknown!] });
    expect(answer.linked).toEqual([
      { status: 'invalid', code: 'RECEIPT_INVALID' },
      { status: 'invalid', code: 'RECEIPT_INVALID' },
    ]);
    expect(await linkedNotes()).toEqual([]);
  });

  it('an active name with the same receipt shape is still a mismatch and stored (the check is the name, not the receipt)', async () => {
    await judgedRun();
    await activate('zed');
    const [zed] = await forgedFor(['zed']);
    expect((await present('b', { linked: [zed!] })).linked).toEqual([{ status: 'review' }]);
    expect((await linkedNotes()).map((n) => [n.name, n.serverId])).toEqual([['zed', 'b']]);
  });

  it('is checked before the holder standing: a retired name whose holder has a `clean` note is `invalid`, not `matches` (#146 item 1)', async () => {
    const { alice } = await judgedRun();
    await testDb.$executeRaw`UPDATE handles SET state = 'retired' WHERE name = 'alice'`;
    expect((await present('b', { linked: [alice.receipt] })).linked).toEqual([{ status: 'invalid', code: 'RECEIPT_INVALID' }]);
    expect(await linkedNotes()).toEqual([]);
  });

  it('a `pending` name (confirmed, not yet committed) is `invalid` and stores nothing (#146 item 2)', async () => {
    await judgedRun();
    await testDb.$executeRaw`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at, confirm_seal) VALUES ('half-way', 'pending', ${Buffer.alloc(32, 1)}, now() + interval '15 minutes', ${Buffer.alloc(32, 2)})`;
    const [halfWay] = await forgedFor(['half-way']);
    expect((await present('b', { linked: [halfWay!] })).linked).toEqual([{ status: 'invalid', code: 'RECEIPT_INVALID' }]);
    expect(await linkedNotes()).toEqual([]);
  });
});

describe('the cap on linked notes', () => {
  it('past the cap the whole call is REISSUE_NOTE_LIMIT and nothing it sent is stored', async () => {
    await judgedRun();
    await activate('l-1', 'l-2', 'l-3');
    const forged = await forgedFor(['l-1', 'l-2', 'l-3']);
    expect(await codeOf(present('b', { linked: forged }, { max: 2 }))).toBe('REISSUE_NOTE_LIMIT');
    expect(await linkedNotes()).toEqual([]);
    // At the cap exactly, the call is taken.
    expect((await present('b', { linked: forged.slice(0, 2) }, { max: 2 })).linked).toEqual([{ status: 'review' }, { status: 'review' }]);
    // One more, in a later call, is past it.
    expect(await codeOf(present('b', { linked: forged.slice(2) }, { max: 2 }))).toBe('REISSUE_NOTE_LIMIT');
    expect(await linkedNotes()).toHaveLength(2);
  });

  it('a receipt sent again adds no note, so it does not count twice', async () => {
    await judgedRun();
    await activate('l-1', 'l-2');
    const forged = await forgedFor(['l-1', 'l-2']);
    await present('b', { linked: forged }, { max: 2 });
    expect((await present('b', { linked: forged }, { max: 2 })).linked).toEqual([{ status: 'review' }, { status: 'review' }]);
  });

  it('is scoped by server: another server at the cap does not block this one', async () => {
    await judgedRun();
    await activate('l-1', 'l-2');
    const forged = await forgedFor(['l-1', 'l-2']);
    await present('c', { linked: forged }, { max: 2 });
    expect((await present('b', { linked: forged }, { max: 2 })).linked).toEqual([{ status: 'review' }, { status: 'review' }]);
    expect(await linkedNotes()).toHaveLength(4);
  });

  it("counts only linked notes: the server's own gone notes from the presenting phase do not count", async () => {
    await activate('g-1', 'g-2', 'l-1', 'l-2');
    await judgedRun({ cGone: ['g-1', 'g-2'] });
    const forged = await forgedFor(['l-1', 'l-2']);
    expect((await present('c', { linked: forged }, { max: 2 })).linked).toEqual([{ status: 'review' }, { status: 'review' }]);
  });

  it('a matching receipt stores nothing, so it never meets the cap', async () => {
    const { alice } = await judgedRun();
    expect((await present('b', { linked: [alice.receipt] }, { max: 1 })).linked).toEqual([{ status: 'matches' }]);
    await activate('l-1');
    const [l1] = await forgedFor(['l-1']);
    expect((await present('b', { linked: [alice.receipt, l1!] }, { max: 1 })).linked).toEqual([{ status: 'matches' }, { status: 'review' }]);
  });

  it('a mixed call, `held` issued and `linked` past the cap, is refused whole: no receipt is answered and nothing is stored (#146 item 4)', async () => {
    const { alice } = await judgedRun();
    await activate('l-1', 'l-2');
    const linked = await Promise.all(['l-1', 'l-2'].map((name) => forgeReceipt({ name, server: 'b' })));
    // Alone, the held receipt is issued: the refusal below is the cap's, not the held receipt's.
    expect((await present('a', { held: [alice.receipt] }, { max: 1 })).held).toMatchObject([{ status: 'issued' }]);
    const before = await notes();
    expect(await codeOf(present('a', { held: [alice.receipt], linked }, { max: 1 }))).toBe('REISSUE_NOTE_LIMIT');
    expect(await notes()).toEqual(before);
    expect(await linkedNotes()).toEqual([]);
  });
});

describe("one server's calls are serialised by its advisory lock (#146 item 3)", () => {
  /** Holds `reissue:<server>`'s transaction lock, as a call of that server in flight does, until `release` is called. */
  async function holdLock(server: string) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const done = testDb.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`reissue:${server}`}, 0))`;
        held();
        await gate;
      },
      { timeout: 20_000 },
    );
    await isHeld;
    return { release, done };
  }

  it("a call waits while the server's lock is held, and another server's call does not", async () => {
    await judgedRun();
    await activate('l-1', 'l-2');
    const [l1, l2] = await forgedFor(['l-1', 'l-2']);
    const lock = await holdLock('b');
    let answered = false;
    const waiting = present('b', { linked: [l1!] }, { max: 1 }).then((r) => ((answered = true), r));
    expect((await present('c', { linked: [l2!] }, { max: 1 })).linked).toEqual([{ status: 'review' }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(answered).toBe(false);
    lock.release();
    await lock.done;
    expect((await waiting).linked).toEqual([{ status: 'review' }]);
  });

  it('two parallel calls of one server at a cap of one: one is taken, the other is REISSUE_NOTE_LIMIT, and one note is stored', async () => {
    await judgedRun();
    await activate('l-1', 'l-2');
    const [l1, l2] = await forgedFor(['l-1', 'l-2']);
    const outcomes = await Promise.all(
      [l1!, l2!].map((r) => present('b', { linked: [r] }, { max: 1 }).then((a) => a.linked![0]!.status, (e: unknown) => (e as { code?: string }).code)),
    );
    expect(outcomes.sort()).toEqual(['REISSUE_NOTE_LIMIT', 'review']);
    expect(await linkedNotes()).toHaveLength(1);
  });
});
