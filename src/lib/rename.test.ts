/**
 * R6 (#10): a rename is a normal claim of the new name whose confirm also carries the old receipt. Each case first makes an `active`
 * name with a receipt through reserve, confirm, commit as server `eu`, then renames it. The rules are D-2026-12-25-008 (only the holder
 * renames) and D-2026-12-25-001 (a released name is retired, never reused).
 */
import { createPrivateKey } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../generated/prisma/index.js';
import { buildHop, generateServerKeyPair, verifyReceipt } from '../../packages/registry-client/src/index.js';
import { resetDb, testDb } from '../test/db.js';
import { TEST_SIGNER_JWK } from '../test/app.js';
import { publicOf } from '../test/keys.js';
import { openRun } from '../test/reissueFixtures.js';
import { newClient } from '../test/serverFixtures.js';
import { checkNames } from './checkNames.js';
import { commitName } from './commitName.js';
import { confirmName } from './confirmName.js';
import { RegistryError } from './errors.js';
import { IdentityPool } from './identityPool.js';
import { signReceipt } from './receipt.js';
import { reserveName } from './reserveName.js';
import { openSeal } from './seal.js';
import { createSoftwareSigner } from './signer.js';

afterAll(() => testDb.$disconnect());

const ISSUER = 'http://registry.test';
const eu = { serverId: 'eu', kid: 'E'.repeat(43) };
const us = { serverId: 'us', kid: 'U'.repeat(43) };
const signerPromise = createSoftwareSigner(TEST_SIGNER_JWK);

// Two clients stand for two hosts (a rename's race needs two real connections); one pool of ids per host.
const clients: PrismaClient[] = [newClient(), newClient()];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.$disconnect()));
});
const hostA = { db: clients[0]!, pool: new IdentityPool(testDb) };
const hostB = { db: clients[1]!, pool: new IdentityPool(testDb) };
type Host = typeof hostA;

/** The registry's receipt key is a row of `registry_keys`, as in production: a rename reads its keys with their states from there. */
beforeEach(async () => {
  await resetDb();
  const signer = await signerPromise;
  await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: publicOf(TEST_SIGNER_JWK) as object, state: 'current' } });
});

const noIdPool = { take: async (): Promise<string> => { throw new Error('a rename takes no id from the pool'); } };

async function confirm(h: { db: PrismaClient; pool: { take(): Promise<string> } }, reservation: string, o: { kind?: 'user' | 'org'; caller?: typeof eu; previousReceipt?: string } = {}) {
  return confirmName(
    { db: h.db, signer: await signerPromise, issuer: ISSUER, pool: h.pool, commitWindowSeconds: 900 },
    { reservation, kind: o.kind ?? 'user', caller: o.caller ?? eu, ...(o.previousReceipt === undefined ? {} : { previousReceipt: o.previousReceipt }) },
  );
}
const commit = (h: Host, reservation: string) => commitName({ db: h.db, commitWindowSeconds: 900 }, { reservation });
const reserve = (name: string) => reserveName(testDb, name, 3600).then((r) => r.reservation);
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'none';
  } catch (err) {
    return err instanceof RegistryError ? err.code : 'other';
  }
};
const payloadOf = (receipt: string): Record<string, any> => JSON.parse(Buffer.from(receipt.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, any>;
const rowOf = async (name: string) =>
  (await testDb.$queryRaw<{ state: string; reservation_hash: Uint8Array | null; reservation_expires_at: Date | null; confirm_seal: Uint8Array | null }[]>`
    SELECT state::text AS state, reservation_hash, reservation_expires_at, confirm_seal FROM handles WHERE name = ${name}`)[0];
const keys = async () =>
  (await testDb.registryKey.findMany()).map((k) => ({ kid: k.kid, publicJwk: k.publicJwk as never, state: k.state }));

/** An `active` name and its receipt, claimed as `caller` (a user claim unless told otherwise). */
async function makeActive(name: string, kind: 'user' | 'org' = 'user', caller = eu): Promise<{ receipt: string; id?: string }> {
  const reservation = await reserve(name);
  const confirmed = await confirm(hostA, reservation, { kind, caller });
  const { receipt } = await commit(hostA, reservation);
  return { receipt, ...(confirmed.id === undefined ? {} : { id: confirmed.id }) };
}

/** A rename up to and including the confirm: the new name is `pending`. */
async function startRename(oldReceipt: string, newName: string, o: { kind?: 'user' | 'org'; caller?: typeof eu; host?: Host } = {}) {
  const reservation = await reserve(newName);
  const answer = await confirm({ db: (o.host ?? hostA).db, pool: noIdPool }, reservation, { kind: o.kind ?? 'user', caller: o.caller ?? eu, previousReceipt: oldReceipt });
  return { reservation, answer };
}

describe('a rename by the holder', () => {
  it('the new receipt has the old id, kind and holder; confirm answers the old id and takes none from the pool', async () => {
    const old = await makeActive('old-name');
    const { reservation, answer } = await startRename(old.receipt, 'new-name');
    expect(answer.id).toBe(old.id);
    expect(Object.keys(answer).sort()).toEqual(['commitBy', 'id']);
    const { receipt } = await commit(hostA, reservation);
    const claims = await verifyReceipt(receipt, await keys(), { issuer: ISSUER });
    expect(claims.name).toBe('new-name');
    expect(claims.kind).toBe('user');
    expect((claims as { sub?: string }).sub).toBe(old.id);
    expect(claims.holder.server).toBe('eu');
    expect(claims.holder.kid).toBe(eu.kid);
    expect(receipt).not.toBe(old.receipt);
  });

  it('the old name travels to the commit inside the seal, unreadable without the token', async () => {
    const old = await makeActive('old-name');
    const { reservation } = await startRename(old.receipt, 'new-name');
    const token = Buffer.from(reservation, 'base64url');
    const seal = (await rowOf('new-name'))!.confirm_seal!;
    expect(openSeal(token, 'new-name', seal).retire).toBe('old-name');
    expect(Buffer.from(seal).includes(Buffer.from('old-name'))).toBe(false);
  });

  it('the old name is retired in the commit\'s transaction: both rows change together, or neither does', async () => {
    const old = await makeActive('old-name');
    const { reservation } = await startRename(old.receipt, 'new-name');
    expect((await rowOf('old-name'))!.state).toBe('active');
    expect((await rowOf('new-name'))!.state).toBe('pending');

    // The test hook: the retire update fails, so the whole commit must leave both rows as they were.
    await testDb.$executeRawUnsafe(`CREATE FUNCTION test_refuse_retire() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state = 'retired' THEN RAISE EXCEPTION 'test hook'; END IF; RETURN NEW; END $$`);
    await testDb.$executeRawUnsafe(`CREATE TRIGGER test_refuse_retire BEFORE UPDATE ON handles FOR EACH ROW EXECUTE FUNCTION test_refuse_retire()`);
    try {
      expect(await codeOf(commit(hostA, reservation))).toBe('other');
    } finally {
      await testDb.$executeRawUnsafe(`DROP TRIGGER test_refuse_retire ON handles`);
      await testDb.$executeRawUnsafe(`DROP FUNCTION test_refuse_retire()`);
    }
    expect((await rowOf('old-name'))!.state).toBe('active');
    expect((await rowOf('new-name'))!.state).toBe('pending');

    await commit(hostA, reservation);
    expect((await rowOf('old-name'))!.state).toBe('retired');
    expect((await rowOf('new-name'))!.state).toBe('active');
  });

  it('a rename inside the window leaves the old row with its name and state only (the hash, the deadline and the seal are cleared)', async () => {
    const old = await makeActive('old-name');
    const before = (await rowOf('old-name'))!;
    expect(before.reservation_hash).not.toBeNull(); // still inside the commit window: the three columns are set
    expect(before.confirm_seal).not.toBeNull();
    const { reservation } = await startRename(old.receipt, 'new-name');
    await commit(hostA, reservation);
    const after = (await rowOf('old-name'))!;
    expect(after.state).toBe('retired');
    expect(after.reservation_hash).toBeNull();
    expect(after.reservation_expires_at).toBeNull();
    expect(after.confirm_seal).toBeNull();
  });

  it('the old receipt then answers RECEIPT_STALE at confirm, whoever presents it', async () => {
    const old = await makeActive('old-name');
    const { reservation } = await startRename(old.receipt, 'new-name');
    await commit(hostA, reservation);
    expect(await codeOf(startRename(old.receipt, 'another-name'))).toBe('RECEIPT_STALE');
    // staleness is checked before the holder: a receipt for a retired name answers the same for a server that is not the holder (R15 relies on it)
    expect(await codeOf(startRename(old.receipt, 'third-name', { caller: us }))).toBe('RECEIPT_STALE');
  });

  it('an org rename works and its receipts have no sub', async () => {
    const old = await makeActive('old-org', 'org');
    expect(old.id).toBeUndefined();
    expect(payloadOf(old.receipt).sub).toBeUndefined();
    const { reservation, answer } = await startRename(old.receipt, 'new-org', { kind: 'org' });
    expect(Object.keys(answer)).toEqual(['commitBy']);
    const { receipt } = await commit(hostA, reservation);
    const claims = await verifyReceipt(receipt, await keys(), { issuer: ISSUER });
    expect(claims.kind).toBe('org');
    expect('sub' in claims).toBe(false);
    expect((await rowOf('old-org'))!.state).toBe('retired');
  });

  it('writes no row of `identities` and reads none: no statement of a rename names the table', async () => {
    const old = await makeActive('old-name');
    const queries: string[] = [];
    const listening = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
    (listening as unknown as { $on(e: 'query', cb: (q: { query: string }) => void): void }).$on('query', (q) => queries.push(q.query));
    try {
      const reservation = await reserve('new-name');
      await confirm({ db: listening, pool: noIdPool }, reservation, { previousReceipt: old.receipt });
      await commitName({ db: listening, commitWindowSeconds: 900 }, { reservation });
    } finally {
      await listening.$disconnect();
    }
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.filter((q) => /identities/i.test(q))).toEqual([]);
  });

  it('the retired name answers NAME_TAKEN on reserve and `taken` on check', async () => {
    const old = await makeActive('old-name');
    const { reservation } = await startRename(old.receipt, 'new-name');
    await commit(hostA, reservation);
    expect(await codeOf(reserveName(testDb, 'old-name', 3600))).toBe('NAME_TAKEN');
    expect(await checkNames(testDb, ['old-name', 'new-name'])).toEqual([
      { name: 'old-name', state: 'taken' },
      { name: 'new-name', state: 'active' },
    ]);
  });
});

describe('only the holder renames', () => {
  it('the holder is judged by its server, not by the key that signs the request: after a key rotation the holder renames with its second key (#99)', async () => {
    const k2 = { serverId: 'eu', kid: 'F'.repeat(43) }; // the same server, a second key of its own: a different kid
    expect(k2.kid).not.toBe(eu.kid);
    const old = await makeActive('old-name'); // claimed as eu with K1
    expect(payloadOf(old.receipt).holder).toEqual({ server: 'eu', kid: eu.kid });
    const { reservation, answer } = await startRename(old.receipt, 'new-name', { caller: k2 });
    expect(answer.id).toBe(old.id);
    const { receipt } = await commit(hostA, reservation);
    const claims = await verifyReceipt(receipt, await keys(), { issuer: ISSUER });
    // The new receipt names the server and the key that signed THIS request: K2, not the old receipt's K1.
    expect(claims.holder).toEqual({ server: 'eu', kid: k2.kid });
    expect((await rowOf('old-name'))!.state).toBe('retired');
    expect((await rowOf('new-name'))!.state).toBe('active');
  });

  it('a server that is not the holder gets NOT_HOLDER', async () => {
    const old = await makeActive('old-name');
    expect(await codeOf(startRename(old.receipt, 'new-name', { caller: us }))).toBe('NOT_HOLDER');
    expect((await rowOf('old-name'))!.state).toBe('active');
  });

  it('also with a valid chain: us received the account by a valid link from eu, and its confirm with eu\'s receipt is still NOT_HOLDER', async () => {
    const old = await makeActive('old-name');
    const pair = await generateServerKeyPair();
    const hop = await buildHop({ issuer: 'eu', kid: pair.kid, privateKey: createPrivateKey({ key: pair.privateJwk, format: 'jwk' }), audience: 'us', sub: old.id!, receipt: old.receipt });
    expect(hop.split('.')).toHaveLength(3); // the hop exists; the route has no way to present it
    expect(await codeOf(startRename(old.receipt, 'new-name', { caller: us }))).toBe('NOT_HOLDER');
  });

  it('a rename that changes the kind is BAD_REQUEST, and so is a rename to the same name', async () => {
    const old = await makeActive('old-name');
    expect(await codeOf(startRename(old.receipt, 'new-name', { kind: 'org' }))).toBe('BAD_REQUEST');
    // The same name: a reserved row of the old name cannot coexist with its active row, so the case is built by hand (the check is cheap and
    // does not depend on the database, so it comes before the old name's state is read).
    const same = await reserve('same-name');
    const own = await signReceipt(await signerPromise, ISSUER, { name: 'same-name', kind: 'user', sub: 'a'.repeat(32), holder: { server: eu.serverId, kid: eu.kid } });
    expect(await codeOf(confirm({ db: hostA.db, pool: noIdPool }, same, { previousReceipt: own }))).toBe('BAD_REQUEST');
  });
});

describe('the receipt is checked first', () => {
  const setKey = async (state: string) => testDb.$executeRawUnsafe(`UPDATE registry_keys SET state = '${state}'`);

  it('a receipt under a verify_only key is accepted; under a revoked key RECEIPT_INVALID; under a reissue_only key REISSUE_OPEN', async () => {
    const old = await makeActive('old-name');
    await setKey('verify_only');
    expect(await codeOf(startRename(old.receipt, 'name-one'))).toBe('none');
    // the first rename made old-name stale, so each of the next two uses its own old name
    const second = await makeActive('old-two');
    await setKey('revoked');
    expect(await codeOf(startRename(second.receipt, 'name-two'))).toBe('RECEIPT_INVALID');
    await setKey('reissue_only');
    expect(await codeOf(startRename(second.receipt, 'name-three'))).toBe('REISSUE_OPEN');
  });

  it('a changed receipt, a receipt that is not one and a receipt of another registry (iss) are RECEIPT_INVALID', async () => {
    const old = await makeActive('old-name');
    const parts = old.receipt.split('.');
    const forged = payloadOf(old.receipt);
    forged.holder = { server: 'us', kid: us.kid };
    const changed = [parts[0], Buffer.from(JSON.stringify(forged)).toString('base64url'), parts[2]].join('.');
    expect(await codeOf(startRename(changed, 'name-one', { caller: us }))).toBe('RECEIPT_INVALID');
    expect(await codeOf(startRename('not-a-receipt', 'name-two'))).toBe('RECEIPT_INVALID');
    expect(await codeOf(startRename('', 'name-three'))).toBe('RECEIPT_INVALID');
    const other = await signReceipt(await signerPromise, 'http://other.test', { name: 'old-name', kind: 'user', sub: old.id!, holder: { server: eu.serverId, kid: eu.kid } });
    expect(await codeOf(startRename(other, 'name-four'))).toBe('RECEIPT_INVALID');
    expect((await rowOf('old-name'))!.state).toBe('active');
  });
});

describe('a repeat answers from the seal', () => {
  it('a repeated confirm returns the old id and writes one seal', async () => {
    const old = await makeActive('old-name');
    const { reservation, answer } = await startRename(old.receipt, 'new-name');
    const seal = Buffer.from((await rowOf('new-name'))!.confirm_seal!);
    const again = await confirm({ db: hostB.db, pool: noIdPool }, reservation, { previousReceipt: old.receipt });
    expect(again.id).toBe(answer.id);
    expect(Buffer.from((await rowOf('new-name'))!.confirm_seal!).equals(seal)).toBe(true);
  });

  it('a repeat after the commit, inside the window, answers the same id: the old name is retired and a reissue may be open, and neither matters', async () => {
    const old = await makeActive('old-name');
    const { reservation, answer } = await startRename(old.receipt, 'new-name');
    await commit(hostA, reservation);
    expect((await rowOf('old-name'))!.state).toBe('retired');
    const repeat = await confirm({ db: hostB.db, pool: noIdPool }, reservation, { previousReceipt: old.receipt });
    expect(repeat.id).toBe(answer.id);
    await testDb.$executeRawUnsafe(`UPDATE registry_keys SET state = 'reissue_only'`);
    expect((await confirm({ db: hostB.db, pool: noIdPool }, reservation, { previousReceipt: old.receipt })).id).toBe(answer.id);
    // a repeat that carries another previousReceipt, or none, still answers from the first seal
    expect((await confirm({ db: hostB.db, pool: noIdPool }, reservation, { previousReceipt: 'not-a-receipt' })).id).toBe(answer.id);
    expect((await confirm({ db: hostB.db, pool: noIdPool }, reservation)).id).toBe(answer.id);
  });

  it('a lost answer: commit the rename, drop the answer, commit again through a second host: the same receipt, and the old name is retired once', async () => {
    const old = await makeActive('old-name');
    const { reservation } = await startRename(old.receipt, 'new-name');
    const first = await commit(hostA, reservation);
    const second = await commit(hostB, reservation);
    expect(second.receipt).toBe(first.receipt);
    expect(await testDb.handle.count({ where: { state: 'retired' } })).toBe(1);
    expect((await rowOf('new-name'))!.state).toBe('active');
  });
});

describe('two renames from one receipt', () => {
  it('race: committed at the same moment over two connections, one wins and the other is RECEIPT_STALE with its new name freed (20 times)', async () => {
    for (let i = 0; i < 20; i++) {
      const old = await makeActive(`race-old-${i}`);
      const a = await startRename(old.receipt, `race-a-${i}`, { host: hostA });
      const b = await startRename(old.receipt, `race-b-${i}`, { host: hostB });
      const results = await Promise.all([codeOf(commit(hostA, a.reservation)), codeOf(commit(hostB, b.reservation))]);
      expect([...results].sort(), `round ${i}`).toEqual(['RECEIPT_STALE', 'none']);
      const [winner, loser] = results[0] === 'none' ? [`race-a-${i}`, `race-b-${i}`] : [`race-b-${i}`, `race-a-${i}`];
      expect((await rowOf(`race-old-${i}`))!.state).toBe('retired');
      expect((await rowOf(winner))!.state).toBe('active');
      expect(await rowOf(loser)).toBeUndefined();
      expect((await checkNames(testDb, [loser]))[0]).toEqual({ name: loser, state: 'free' });
      expect(await testDb.handle.count({ where: { name: { in: [`race-old-${i}`, `race-a-${i}`, `race-b-${i}`] }, state: 'active' } })).toBe(1);
    }
  }, 60_000);

  it('a commit whose old name is no longer active frees the new name and answers RECEIPT_STALE', async () => {
    const old = await makeActive('old-name');
    const { reservation } = await startRename(old.receipt, 'new-name');
    await testDb.$executeRaw`UPDATE handles SET state = 'retired' WHERE name = 'old-name'`; // retired by another rename that committed first
    expect(await codeOf(commit(hostA, reservation))).toBe('RECEIPT_STALE');
    expect(await rowOf('new-name')).toBeUndefined();
    expect((await checkNames(testDb, ['new-name']))[0]).toEqual({ name: 'new-name', state: 'free' });
  });
});

// R14a (amalit-registry#21): during a real reissue run, the old key's receipts are accepted only on /v1/receipts/reissue.
describe('during a reissue', () => {
  it('a rename with a receipt under the old key answers REISSUE_OPEN', async () => {
    const old = await makeActive('old-name');
    const { oldKid } = await openRun();
    expect((await testDb.registryKey.findUniqueOrThrow({ where: { kid: oldKid } })).state).toBe('reissue_only');
    const reservation = await reserve('new-name');
    expect(await codeOf(confirm({ db: hostA.db, pool: noIdPool }, reservation, { previousReceipt: old.receipt }))).toBe('REISSUE_OPEN');
    // nothing changed: the new name is still only reserved, the old one active
    expect((await rowOf('new-name'))!.state).toBe('reserved');
    expect((await rowOf('old-name'))!.state).toBe('active');
  });

  it('a rename with a receipt already under the new key works', async () => {
    const run = await openRun();
    const confirmUnderNew = async (reservation: string, previousReceipt?: string) =>
      confirmName(
        { db: hostA.db, signer: run.k2, issuer: ISSUER, pool: previousReceipt ? noIdPool : hostA.pool, commitWindowSeconds: 900 },
        { reservation, kind: 'user', caller: eu, ...(previousReceipt === undefined ? {} : { previousReceipt }) },
      );
    const first = await reserve('new-key-name');
    await confirmUnderNew(first);
    const { receipt } = await commit(hostA, first);
    expect(payloadOf(receipt).name).toBe('new-key-name');
    const second = await reserve('renamed');
    await confirmUnderNew(second, receipt);
    const renamed = await commit(hostA, second);
    expect(payloadOf(renamed.receipt).name).toBe('renamed');
    expect((await rowOf('new-key-name'))!.state).toBe('retired');
    expect((await rowOf('renamed'))!.state).toBe('active');
  });
});
