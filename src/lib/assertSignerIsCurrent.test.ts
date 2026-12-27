import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { newP256Jwk, publicOf } from '../test/keys.js';
import { assertSignerIsCurrent, SignerNotCurrentError } from './assertSignerIsCurrent.js';
import { createSoftwareSigner, type DigestSigner } from './signer.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SOCKETS = fileURLToPath(new URL('../test/fixtures/reportSockets.mjs', import.meta.url));

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

async function keyRow(signer: Pick<DigestSigner, 'kid' | 'publicJwk'>, state: 'current' | 'verify_only' | 'reissue_only' | 'revoked', publicJwk: object = signer.publicJwk) {
  await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk, state } });
}

describe('assertSignerIsCurrent', () => {
  it('the boot refuses a KMS key that is not the current one in the table', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    const other = await createSoftwareSigner(newP256Jwk());

    // No row.
    await expect(assertSignerIsCurrent(testDb, signer)).rejects.toBeInstanceOf(SignerNotCurrentError);
    // Another kid is current.
    await keyRow(other, 'current');
    await expect(assertSignerIsCurrent(testDb, signer)).rejects.toBeInstanceOf(SignerNotCurrentError);
    // The signer's row is verify_only.
    await keyRow(signer, 'verify_only');
    await expect(assertSignerIsCurrent(testDb, signer)).rejects.toBeInstanceOf(SignerNotCurrentError);
  });

  it('refuses a current row with the signer\'s kid but another public key, or with a member beyond kty, crv, x and y', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    const other = await createSoftwareSigner(newP256Jwk());
    await keyRow(signer, 'current', other.publicJwk);
    await expect(assertSignerIsCurrent(testDb, signer)).rejects.toBeInstanceOf(SignerNotCurrentError);

    await resetDb();
    const jwk = newP256Jwk();
    const withPrivate = await createSoftwareSigner(jwk);
    await keyRow(withPrivate, 'current', jwk); // a private member `d` in the table
    await expect(assertSignerIsCurrent(testDb, withPrivate)).rejects.toBeInstanceOf(SignerNotCurrentError);
  });

  it('it passes when they match', async () => {
    const jwk = newP256Jwk();
    const signer = await createSoftwareSigner(jwk);
    await keyRow(signer, 'current', publicOf(jwk));
    await expect(assertSignerIsCurrent(testDb, signer)).resolves.toBeUndefined();
  });

  it('the refusal names no key', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    const err = (await assertSignerIsCurrent(testDb, signer).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('signer.not_current');
    expect(err.stack ?? '').not.toContain(signer.kid);
  });
});

describe('src/index.ts', () => {
  it('prints signer.not_current and exits 1, without opening its port, when the signer is not the current key', async () => {
    const jwk = newP256Jwk();
    const env = {
      DATABASE_URL: process.env.DATABASE_URL,
      REGISTRY_PUBLIC_URL: 'https://registry.example',
      SIGNER: 'software',
      SOFTWARE_SIGNER_JWK: JSON.stringify(jwk),
      PORT: '0',
      LOG_LEVEL: 'silent',
    };
    const r = spawnSync(process.execPath, ['--import', SOCKETS, '--import', 'tsx', 'src/index.ts'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^signer\.not_current$/m);
    expect(r.stderr).not.toContain('canary.listen');
    expect(`${r.stdout}${r.stderr}`).not.toContain(jwk.d);
  }, 60_000);
});
