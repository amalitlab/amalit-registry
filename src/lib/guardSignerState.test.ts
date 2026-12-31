/** R14a (amalit-registry#21; Riana's P1-1(c)): the signer checks its own key's state at sign time, not only at boot. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { k1, openRun, seedRegistry } from '../test/reissueFixtures.js';
import { addRegistryKey } from './addRegistryKey.js';
import { SignerNotCurrentError } from './assertSignerIsCurrent.js';
import { guardSignerState } from './guardSignerState.js';
import { rotateRegistryKey } from './rotateRegistryKey.js';
import { OperatorError } from './operatorError.js';
import { createSoftwareSigner } from './signer.js';
import { newP256Jwk } from '../test/keys.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry([]);
});

const digest = new Uint8Array(32).fill(1);

describe('a signer whose key is reissue_only signs nothing', () => {
  it('signs while its key is current, and refuses at its next signature after the key became reissue_only (no restart)', async () => {
    const guarded = guardSignerState(testDb, await k1, { ttlMs: 0 });
    expect((await guarded.signDigest(digest)).length).toBe(64);
    await openRun();
    await expect(guarded.signDigest(digest)).rejects.toBeInstanceOf(SignerNotCurrentError);
  });

  it('refuses a revoked key and a key that is not in the table, and caches only a pass', async () => {
    let t = 1000;
    const guarded = guardSignerState(testDb, await k1, { ttlMs: 5000, now: () => t });
    await guarded.signDigest(digest);
    await testDb.registryKey.updateMany({ data: { state: 'revoked' } });
    await guarded.signDigest(digest); // inside the cache window: the pass is kept for a few seconds
    t += 5001;
    await expect(guarded.signDigest(digest)).rejects.toBeInstanceOf(SignerNotCurrentError);
    await expect(guarded.signDigest(digest)).rejects.toBeInstanceOf(SignerNotCurrentError); // a refusal is not cached
    await testDb.registryKey.deleteMany();
    await expect(guarded.signDigest(digest)).rejects.toBeInstanceOf(SignerNotCurrentError);
  });

  it('keeps a routine rotation\'s grace: a verify_only key still signs until its host restarts', async () => {
    const next = await createSoftwareSigner(newP256Jwk());
    await addRegistryKey(testDb, { publicJwk: next.publicJwk, actor: 'ops' });
    await rotateRegistryKey(testDb, { kid: next.kid, actor: 'ops' });
    const guarded = guardSignerState(testDb, await k1, { ttlMs: 0 });
    expect((await guarded.signDigest(digest)).length).toBe(64);
  });
});

describe('key scripts beside a running reissue', () => {
  it('registry-key-add and registry-key-rotate are refused, and a rotate of a verify_only key cannot demote the run\'s new key', async () => {
    const run = await openRun();
    const other = await createSoftwareSigner(newP256Jwk());
    await expect(addRegistryKey(testDb, { publicJwk: other.publicJwk, actor: 'ops' })).rejects.toMatchObject({ reason: 'reissue-running' });
    await testDb.registryKey.create({ data: { kid: other.kid, publicJwk: other.publicJwk as object, state: 'verify_only' } });
    const err = await rotateRegistryKey(testDb, { kid: other.kid, actor: 'ops' }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(OperatorError);
    expect((err as OperatorError).reason).toBe('reissue-running');
    expect((await testDb.registryKey.findUniqueOrThrow({ where: { kid: run.newKid } })).state).toBe('current');
  });
});
