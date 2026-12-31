/**
 * R14a (amalit-registry#21), `reissue-open`: each test was written before `openReissue`. Fixture: joined servers `a` and `b`, each holding
 * receipts made through reserve, confirm, commit under K1.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { call } from '../test/http.js';
import { testApp, TEST_VAULT } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { holderKid, ISSUER, k1, makeReceipt, openRun, seedRegistry } from '../test/reissueFixtures.js';
import { newP256Jwk, publicOf } from '../test/keys.js';
import { verifyReceipt } from '../../packages/registry-client/src/index.js';
import { commitName } from './commitName.js';
import { confirmName } from './confirmName.js';
import { IdentityPool } from './identityPool.js';
import { readDirectory } from './readDirectory.js';
import { reserveName } from './reserveName.js';
import { openReissue } from './openReissue.js';
import { OperatorError } from './operatorError.js';
import { sealReceipt } from './seal.js';
import { createSoftwareSigner } from './signer.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry();
});

const states = async () => Object.fromEntries((await testDb.registryKey.findMany()).map((k) => [k.kid, k.state]));
async function reasonOf(p: Promise<unknown>): Promise<string> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(OperatorError);
  return (err as OperatorError).reason;
}

describe('openReissue', () => {
  it('open makes a new current key and sets the old one to reissue_only, in one transaction', async () => {
    const before = await states();
    const k2 = await createSoftwareSigner(newP256Jwk());
    // The second statement (the new key's insert) fails: its key is missing. Neither statement may have changed anything.
    await expect(
      testDb.$transaction((tx) => openReissue(tx, { newKid: k2.kid, newPublicJwk: undefined as never, encryptedDigestKey: new Uint8Array(40) })),
    ).rejects.toThrow();
    expect(await states()).toEqual(before);
    expect(await testDb.reissueRun.count()).toBe(0);

    const run = await openRun();
    expect(await states()).toEqual({ [run.oldKid]: 'reissue_only', [run.newKid]: 'current' });
    expect(await testDb.reissueRun.findFirstOrThrow()).toMatchObject({ oldKid: run.oldKid, newKid: run.newKid, phase: 'presenting' });
  });

  it('a second open is refused, and changes nothing', async () => {
    const run = await openRun();
    const jwk = newP256Jwk();
    const k3 = await createSoftwareSigner(jwk);
    const refused = testDb.$transaction((tx) => openReissue(tx, { newKid: k3.kid, newPublicJwk: { ...publicOf(jwk) } as Record<string, unknown>, encryptedDigestKey: new Uint8Array(40) }));
    expect(await reasonOf(refused)).toBe('reissue-already-open');
    expect(await states()).toEqual({ [run.oldKid]: 'reissue_only', [run.newKid]: 'current' });
  });

  it('is refused for a new kid already in registry_keys in any state (a key added ahead), a leftover reissue_only key, and no current key', async () => {
    const ahead = newP256Jwk();
    const kAhead = await createSoftwareSigner(ahead);
    await testDb.registryKey.create({ data: { kid: kAhead.kid, publicJwk: publicOf(ahead) as object, state: 'verify_only' } });
    const open = (kid: string, jwk = ahead) =>
      testDb.$transaction((tx) => openReissue(tx, { newKid: kid, newPublicJwk: { ...publicOf(jwk) } as Record<string, unknown>, encryptedDigestKey: new Uint8Array(40) }));
    expect(await reasonOf(open(kAhead.kid))).toBe('key-known');
    for (const state of ['revoked', 'current'] as const) {
      await testDb.registryKey.update({ where: { kid: kAhead.kid }, data: { state: state === 'current' ? 'verify_only' : state } });
      expect(await reasonOf(open(kAhead.kid)), state).toBe('key-known');
    }
    await testDb.registryKey.update({ where: { kid: kAhead.kid }, data: { state: 'reissue_only' } });
    const fresh = newP256Jwk();
    expect(await reasonOf(open((await createSoftwareSigner(fresh)).kid, fresh))).toBe('reissue-key-left');
    await testDb.registryKey.deleteMany({ where: { state: { in: ['reissue_only', 'current'] } } });
    expect(await reasonOf(open((await createSoftwareSigner(fresh)).kid, fresh))).toBe('no-current-key');
    expect(await testDb.reissueRun.count()).toBe(0);
  });

  it('the run row holds the digest key only encrypted', async () => {
    const run = await openRun();
    const row = await testDb.reissueRun.findFirstOrThrow();
    expect(Buffer.from(row.digestKey).equals(Buffer.from(run.encrypted))).toBe(true);
    expect(Buffer.from(row.digestKey).includes(Buffer.from(run.plaintext))).toBe(false);
    // It opens with the run's context and with no other.
    const plain = await TEST_VAULT.decrypt(row.digestKey, { run: run.newKid });
    expect(Buffer.from(plain).equals(Buffer.from(run.plaintext))).toBe(true);
    await expect(TEST_VAULT.decrypt(row.digestKey, { run: 'another-run' })).rejects.toBeTruthy();
  });

  it('the directory then shows the old key as reissue_only, and the JWKS no longer lists it', async () => {
    const run = await openRun();
    const dir = await readDirectory(testDb);
    expect(dir.registryKeys.find((k) => k.kid === run.oldKid)?.state).toBe('reissue_only');
    expect(dir.registryKeys.find((k) => k.kid === run.newKid)?.state).toBe('current');
    const jwks = JSON.parse((await call(testApp(), 'GET', '/.well-known/jwks.json')).text) as { keys: Array<{ kid: string }> };
    expect(jwks.keys.map((k) => k.kid)).toEqual([run.newKid]);
  });

  it('releases every pending name, so a claim confirmed before the open fails its commit and is retried under the new key', async () => {
    await makeReceipt('kept-active', 'a');
    const { reservation } = await reserveName(testDb, 'half-done', 3600);
    await confirmName(
      { db: testDb, signer: await k1, issuer: ISSUER, pool: new IdentityPool(testDb), commitWindowSeconds: 900 },
      { reservation, kind: 'user', caller: { serverId: 'a', kid: holderKid('a') } },
    );
    expect((await testDb.handle.findUniqueOrThrow({ where: { name: 'half-done' } })).state).toBe('pending');

    const run = await openRun();
    expect(await testDb.handle.findUnique({ where: { name: 'half-done' } })).toBeNull();
    expect((await testDb.handle.findUniqueOrThrow({ where: { name: 'kept-active' } })).state).toBe('active');
    await expect(commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation })).rejects.toMatchObject({ code: 'RESERVATION_NOT_FOUND' });

    // The retry, under the new key, gets a receipt the new key signed.
    const retry = await reserveName(testDb, 'half-done', 3600);
    await confirmName(
      { db: testDb, signer: run.k2, issuer: ISSUER, pool: new IdentityPool(testDb), commitWindowSeconds: 900 },
      { reservation: retry.reservation, kind: 'user', caller: { serverId: 'a', kid: holderKid('a') } },
    );
    const { receipt } = await commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation: retry.reservation });
    expect(JSON.parse(Buffer.from(receipt.split('.')[0]!, 'base64url').toString()).kid).toBe(run.newKid);
  });

  it('a claim confirmed under the old key just after the open is refused at its commit, and its name is freed', async () => {
    const run = await openRun();
    const { reservation } = await reserveName(testDb, 'raced', 3600);
    // A host that signed with K1 just before the open and wrote its row just after.
    await confirmName(
      { db: testDb, signer: await k1, issuer: ISSUER, pool: new IdentityPool(testDb), commitWindowSeconds: 900 },
      { reservation, kind: 'user', caller: { serverId: 'a', kid: holderKid('a') } },
    );
    await expect(commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation })).rejects.toMatchObject({ code: 'RESERVATION_NOT_FOUND' });
    expect(await testDb.handle.findUnique({ where: { name: 'raced' } })).toBeNull();
    expect(run.newKid).not.toBe(run.oldKid);
  });
});

describe('commit after a routine rotation', () => {
  it('a claim confirmed before a registry-key-rotate commits: a verify_only key still checks past signatures', async () => {
    const { rotateRegistryKey } = await import('./rotateRegistryKey.js');
    const { addRegistryKey } = await import('./addRegistryKey.js');
    const next = await createSoftwareSigner(newP256Jwk());
    await addRegistryKey(testDb, { publicJwk: next.publicJwk, actor: 'ops' });
    const { reservation } = await reserveName(testDb, 'across-rotation', 3600);
    await confirmName(
      { db: testDb, signer: await k1, issuer: ISSUER, pool: new IdentityPool(testDb), commitWindowSeconds: 900 },
      { reservation, kind: 'user', caller: { serverId: 'a', kid: holderKid('a') } },
    );
    await rotateRegistryKey(testDb, { kid: next.kid, actor: 'ops' });
    const { receipt } = await commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation });
    const keys = (await testDb.registryKey.findMany()).map((k) => ({ kid: k.kid, publicJwk: k.publicJwk as never, state: k.state }));
    expect((await verifyReceipt(receipt, keys, { issuer: ISSUER })).name).toBe('across-rotation');
  });
});

// Ruth's SECURITY F1 on amalit-registry#147: commitName's one query refuses a pending commit whose receipt key is revoked or not in the table
// (the table keeps other keys), and frees the name. Each arm fails under the mutant that admits it.
describe('a pending commit under a revoked or an unknown key', () => {
  async function confirmed(name: string) {
    const { addRegistryKey } = await import('./addRegistryKey.js');
    const next = await createSoftwareSigner(newP256Jwk());
    await addRegistryKey(testDb, { publicJwk: next.publicJwk, actor: 'ops' });
    const { reservation } = await reserveName(testDb, name, 3600);
    await confirmName(
      { db: testDb, signer: await k1, issuer: ISSUER, pool: new IdentityPool(testDb), commitWindowSeconds: 900 },
      { reservation, kind: 'user', caller: { serverId: 'a', kid: holderKid('a') } },
    );
    return reservation;
  }
  it('revoked: RESERVATION_NOT_FOUND and the name is freed', async () => {
    const reservation = await confirmed('under-revoked');
    await testDb.$executeRaw`UPDATE registry_keys SET state = 'revoked' WHERE kid = ${(await k1).kid}`;
    await expect(commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation })).rejects.toMatchObject({ code: 'RESERVATION_NOT_FOUND' });
    expect(await testDb.handle.findUnique({ where: { name: 'under-revoked' } })).toBeNull();
  });
  it('unknown (the key row is gone, others remain): RESERVATION_NOT_FOUND and the name is freed', async () => {
    const reservation = await confirmed('under-unknown');
    await testDb.$executeRaw`DELETE FROM registry_keys WHERE kid = ${(await k1).kid}`;
    expect(await testDb.registryKey.count()).toBeGreaterThan(0);
    await expect(commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation })).rejects.toMatchObject({ code: 'RESERVATION_NOT_FOUND' });
    expect(await testDb.handle.findUnique({ where: { name: 'under-unknown' } })).toBeNull();
  });
  it('no readable kid in the sealed receipt (Baloo P2): RESERVATION_NOT_FOUND and the name is freed', async () => {
    const reservation = await confirmed('under-nokid');
    await testDb.$executeRaw`UPDATE handles SET confirm_seal = ${sealReceipt(Buffer.from(reservation, 'base64url'), 'under-nokid', { receipt: 'x.y.z' })} WHERE name = 'under-nokid'`;
    await expect(commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation })).rejects.toMatchObject({ code: 'RESERVATION_NOT_FOUND' });
    expect(await testDb.handle.findUnique({ where: { name: 'under-nokid' } })).toBeNull();
  });
});
