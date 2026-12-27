/**
 * R12b (amalit-registry#127): after a restore the feed number goes back; `raiseFeed` moves `feed_state.last_seq` UP so a re-applied
 * suspension gets a number above every position a server holds (a server at 50 would skip a 41). It only moves up, and it is
 * serialised with the feed's one writer (`refreshIdentityState`) by the feed row's lock.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { changesSince } from './changesSince.js';
import { setOperatorBlock } from './operatorBlocks.js';
import { raiseFeed, MAX_FEED_RAISE, MAX_FEED_NUMBER } from './raiseFeed.js';
import { resetDb, testDb } from '../test/db.js';
import { addChanges } from '../test/pushFixtures.js';
import { seedIdentity, seedServer } from '../test/serverFixtures.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const lastSeq = async () => Number((await testDb.$queryRaw<{ last_seq: bigint }[]>`SELECT last_seq FROM feed_state WHERE id = 1`)[0]!.last_seq);
const raise = (to: number) => testDb.$transaction((tx) => raiseFeed(tx, to));
const suspend = async () => {
  const id = await seedIdentity(testDb);
  await testDb.$transaction((tx) => setOperatorBlock(tx, { identityId: id, kind: 'suspended' }));
  return id;
};
const pull = (since: number) => testDb.$transaction((tx) => changesSince(tx, { serverId: 'a', since }));

describe('raiseFeed: the registry half of the restore gap', () => {
  beforeEach(async () => {
    await seedServer(testDb, 'a', 'joined');
    await addChanges(40); // the restored feed is at 40; changes 41 to 50 were lost
  });

  it('moves last_seq up and says from and to', async () => {
    expect(await raise(1_000_050)).toEqual({ from: 40, to: 1_000_050 });
    expect(await lastSeq()).toBe(1_000_050);
  });

  it('a re-applied suspension then gets a number above every reported position (a server at 50 does not skip it)', async () => {
    await raise(50 + 1_000_000);
    await suspend();
    expect(await lastSeq()).toBe(1_000_051);
    const [row] = await testDb.$queryRaw<{ seq: bigint }[]>`SELECT max(seq) AS seq FROM identity_changes`;
    expect(Number(row!.seq)).toBe(1_000_051);
  });

  it('changesSince from 38 returns 39, 40 and the new change, from 50 returns the new change; before the re-apply the answer says last is the raised number', async () => {
    await raise(1_000_050);
    expect((await pull(38)).last).toBe(1_000_050);
    expect((await pull(38)).changes!.map((c) => c.seq)).toEqual([39, 40]);
    await suspend();
    const from38 = await pull(38);
    expect(from38.changes!.map((c) => c.seq)).toEqual([39, 40, 1_000_051]);
    expect(from38.last).toBe(1_000_051);
    expect((await pull(50)).changes!.map((c) => c.seq)).toEqual([1_000_051]);
  });

  it('a server that is not behind the raised number keeps its position: the pull never lowers it below what it had (up to last)', async () => {
    await raise(1_000_050);
    await testDb.$executeRaw`UPDATE servers SET push_acked_seq = 50 WHERE id = 'a'`;
    await pull(50);
    expect(Number((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).pushAckedSeq)).toBe(50);
  });

  it('refuses a number at or below the current one, and changes nothing', async () => {
    for (const to of [40, 39, 1, 0]) {
      await expect(raise(to), String(to)).rejects.toMatchObject({ reason: 'feed-not-raised' });
    }
    expect(await lastSeq()).toBe(40);
  });

  it('refuses what is not a whole number, a jump past the cap and a number past the largest a token can carry', async () => {
    for (const to of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      await expect(raise(to), String(to)).rejects.toThrow();
    }
    await expect(raise(40 + MAX_FEED_RAISE + 1)).rejects.toMatchObject({ reason: 'feed-raise-too-far' });
    await expect(raise(MAX_FEED_NUMBER + 1)).rejects.toThrow();
    expect(await lastSeq()).toBe(40);
    expect(await raise(40 + MAX_FEED_RAISE)).toMatchObject({ to: 40 + MAX_FEED_RAISE });
  });

  it('can be run again to raise further, and never moves down', async () => {
    await raise(100);
    await raise(200);
    await expect(raise(150)).rejects.toMatchObject({ reason: 'feed-not-raised' });
    expect(await lastSeq()).toBe(200);
  });

  it('writes no identity change and no other row of the feed: only last_seq moves', async () => {
    const before = await testDb.identityChange.count();
    await raise(1_000_050);
    expect(await testDb.identityChange.count()).toBe(before);
    expect(await testDb.operatorEvent.count()).toBe(0); // the event is the script's, in its own transaction
  });
});

describe('raiseFeed and the feed writer at the same time', () => {
  it('serialised by the feed lock: every number is unique and increasing, none falls between the old end and the raised number, last_seq ends at the highest', async () => {
    await addChanges(5);
    const ids = await Promise.all(Array.from({ length: 8 }, () => seedIdentity(testDb)));
    const jobs: Promise<unknown>[] = ids.map((id) => testDb.$transaction((tx) => setOperatorBlock(tx, { identityId: id, kind: 'suspended' })));
    jobs.splice(4, 0, raise(1_000_000));
    await Promise.all(jobs);
    const seqs = (await testDb.$queryRaw<{ seq: bigint }[]>`SELECT seq FROM identity_changes ORDER BY seq`).map((r) => Number(r.seq));
    expect(new Set(seqs).size).toBe(seqs.length);
    const added = seqs.filter((s) => s > 5);
    expect(added).toHaveLength(8);
    for (const s of added) expect(s <= 5 + 8 || s > 1_000_000, String(s)).toBe(true);
    expect(await lastSeq()).toBe(Math.max(...seqs, 1_000_000));
  });
});
