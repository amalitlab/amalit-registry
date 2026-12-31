/**
 * R14b (amalit-registry#22), the close (plan R14 step 5): the old key becomes `revoked`, and the notes, the done lists and the run row (with the
 * encrypted digest key) are deleted, in one transaction. The wrapping key's destruction is the script's (src/admin/reissue.test.ts).
 */
import { verifyReceipt, type RegistryKeyView } from '@amalit/registry-client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { findHandleIdentityLinks } from '../test/schemaRules.js';
import { allDone, closeRun, codeOf, ISSUER, judge, makeReceipt, openRun, present, seedRegistry, holderKid, lastRunSigner } from '../test/reissueFixtures.js';
import { confirmName } from './confirmName.js';
import { IdentityPool } from './identityPool.js';
import { readDirectory } from './readDirectory.js';
import { reserveName } from './reserveName.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry();
});

/** A run with one clean name and one review name, judged, every server done with its linked answers. */
async function readyToClose() {
  const alice = await makeReceipt('alice', 'a');
  const bob = await makeReceipt('bob', 'a');
  const run = await openRun();
  await present('a', { held: [alice.receipt, bob.receipt] });
  await present('b', { gone: ['bob'] });
  await allDone();
  await judge();
  for (const s of ['a', 'b']) await present(s, { linkedDone: true });
  return { alice, bob, run };
}

const tableCounts = async () => ({
  notes: await testDb.reissueNote.count(),
  done: await testDb.reissueDone.count(),
  runs: await testDb.reissueRun.count(),
  told: await testDb.reissueTold.count(),
  linkedDone: Number((await testDb.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM reissue_linked_done`)[0]!.n),
});

describe('closeReissue', () => {
  it('after the close the notes are gone: the tables are empty, and it counts the names left without a new receipt', async () => {
    await readyToClose();
    // The push job's row (deliverChanges): it has no cascade from the run row, so only the close's own DELETE empties it (Riana SECURITY P3-2).
    await testDb.$executeRaw`INSERT INTO reissue_told (server_id) VALUES ('a')`;
    expect((await tableCounts()).told).toBe(1);
    const closed = await closeRun();
    expect(closed).toMatchObject({ withoutReceipt: 1, incomplete: [] });
    expect(await tableCounts()).toEqual({ notes: 0, done: 0, runs: 0, told: 0, linkedDone: 0 });
  });

  it('a receipt under the old key fails everywhere: verifyReceipt refuses it, a rename answers RECEIPT_INVALID, the directory shows the key revoked', async () => {
    const { alice, run } = await readyToClose();
    await closeRun();
    const keys = await testDb.registryKey.findMany();
    expect(Object.fromEntries(keys.map((k) => [k.kid, k.state]))).toEqual({ [run.oldKid]: 'revoked', [run.newKid]: 'current' });
    const view: RegistryKeyView[] = keys.map((k) => ({ kid: k.kid, publicJwk: k.publicJwk as RegistryKeyView['publicJwk'], state: k.state as RegistryKeyView['state'] }));
    await expect(verifyReceipt(alice.receipt, view, { issuer: ISSUER })).rejects.toThrow();
    const { reservation } = await reserveName(testDb, 'alice-renamed', 3600);
    const rename = confirmName(
      { db: testDb, signer: lastRunSigner(), issuer: ISSUER, pool: new IdentityPool(testDb), commitWindowSeconds: 900 },
      { reservation, kind: 'user', previousReceipt: alice.receipt, caller: { serverId: 'a', kid: holderKid('a') } },
    );
    expect(await codeOf(rename)).toBe('RECEIPT_INVALID');
    const directory = await readDirectory(testDb);
    expect(directory.registryKeys.find((k: { kid: string }) => k.kid === run.oldKid)).toMatchObject({ state: 'revoked' });
  });

  it('outside a reissue the route answers REISSUE_CLOSED again', async () => {
    const { alice } = await readyToClose();
    await closeRun();
    expect(await codeOf(present('a', { held: [alice.receipt] }))).toBe('REISSUE_CLOSED');
    expect(await codeOf(present('a', { linked: [alice.receipt] }))).toBe('REISSUE_CLOSED');
  });

  it('close is refused before judging, and with no run', async () => {
    expect(await codeOf(closeRun())).toBe('reissue-not-open');
    await makeReceipt('alice', 'a');
    await openRun();
    await allDone();
    expect(await codeOf(closeRun())).toBe('reissue-not-judged');
    expect(await testDb.reissueRun.count()).toBe(1);
  });

  it('`findHandleIdentityLinks` is clean and `reissue_notes` is empty', async () => {
    await readyToClose();
    await closeRun();
    expect(await findHandleIdentityLinks(testDb)).toEqual([]);
    expect(await testDb.reissueNote.count()).toBe(0);
  });

  it('a new run can open after the close', async () => {
    await readyToClose();
    await closeRun();
    await expect(openRun()).resolves.toMatchObject({ oldKid: expect.any(String) });
  });
});
