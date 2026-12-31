/** R14a (Baloo's P2): the host's signer is the boot check plus the sign-time guard, and `src/index.ts` uses exactly that. */
import { readFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { k1, openRun, seedRegistry } from '../test/reissueFixtures.js';
import { SignerNotCurrentError } from './assertSignerIsCurrent.js';
import { bootSigner } from './bootSigner.js';
import { createSoftwareSigner } from './signer.js';
import { newP256Jwk } from '../test/keys.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry([]);
});

const digest = new Uint8Array(32).fill(2);

describe('bootSigner', () => {
  it('refuses a signer that is not the current key (the boot check)', async () => {
    await expect(bootSigner(testDb, await createSoftwareSigner(newP256Jwk()))).rejects.toBeInstanceOf(SignerNotCurrentError);
  });

  it('returns a signer that signs while its key is current and signs nothing after a reissue opened, with no restart', async () => {
    const signer = await bootSigner(testDb, await k1, { ttlMs: 0 });
    expect((await signer.signDigest(digest)).length).toBe(64);
    await openRun();
    await expect(signer.signDigest(digest)).rejects.toBeInstanceOf(SignerNotCurrentError);
  });

  it('src/index.ts serves with the signer bootSigner returns, and with no other', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    expect(index).toMatch(/signer = await bootSigner\(db, signer\)/);
    expect(index).not.toMatch(/assertSignerIsCurrent\(/);
    // `signer` is not reassigned from anything else after the boot check.
    expect(index.match(/\bsigner = /g)).toHaveLength(2);
  });
});
