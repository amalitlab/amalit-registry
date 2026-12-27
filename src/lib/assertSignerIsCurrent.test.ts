import { spawnSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { newP256Jwk, publicOf } from '../test/keys.js';
import { assertSignerIsCurrent, SignerNotCurrentError } from './assertSignerIsCurrent.js';
import { createSoftwareSigner, type DigestSigner } from './signer.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** The prime of the P-256 field. */
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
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

  it('refuses a current row equal to the signer\'s key under another kid (#36 item 2a)', async () => {
    const jwk = newP256Jwk();
    const signer = await createSoftwareSigner(jwk);
    await testDb.registryKey.create({ data: { kid: `${signer.kid.slice(1)}_`, publicJwk: publicOf(jwk), state: 'current' } });
    await expect(assertSignerIsCurrent(testDb, signer)).rejects.toBeInstanceOf(SignerNotCurrentError);
  });

  it('refuses a current row with the signer\'s kid and x but the other y of that x, p - y (#36 item 2a)', async () => {
    const jwk = newP256Jwk();
    const signer = await createSoftwareSigner(jwk);
    const y = BigInt(`0x${Buffer.from(jwk.y!, 'base64url').toString('hex')}`);
    const negated = Buffer.from((P256_P - y).toString(16).padStart(64, '0'), 'hex').toString('base64url');
    expect(negated).not.toBe(jwk.y);
    // The control: the negated point is itself a valid key, so only the comparison of y can refuse it.
    expect(createPublicKey({ key: { ...publicOf(jwk), y: negated }, format: 'jwk' }).type).toBe('public');
    await keyRow(signer, 'current', { ...publicOf(jwk), y: negated });
    await expect(assertSignerIsCurrent(testDb, signer)).rejects.toBeInstanceOf(SignerNotCurrentError);
  });

  it('refuses a current row with the signer\'s kid and y but another x (#42 item 2)', async () => {
    // Another x with the same y that is still a point of the curve: the other roots of X^3 - 3X + b = y^2 are
    // (-x +- sqrt(12 - 3x^2)) / 2, found by trial over fresh keys (P is 3 mod 4, so a root is a^((P+1)/4)).
    const pow = (b: bigint, e: bigint): bigint => { let r = 1n; for (b %= P256_P; e > 0n; e >>= 1n, b = (b * b) % P256_P) if (e & 1n) r = (r * b) % P256_P; return r; };
    const big = (s: string) => BigInt(`0x${Buffer.from(s, 'base64url').toString('hex')}`);
    const b64 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex').toString('base64url');
    for (let attempt = 0; attempt < 64; attempt++) {
      const jwk = newP256Jwk();
      const signer = await createSoftwareSigner(jwk);
      const x = big(jwk.x!);
      const d = (((12n - 3n * x * x) % P256_P) + P256_P) % P256_P;
      const root = pow(d, (P256_P + 1n) / 4n);
      if ((root * root) % P256_P !== d) continue;
      const half = pow(2n, P256_P - 2n);
      const other = ((P256_P - x + root) * half) % P256_P;
      if (other === x) continue;
      const row = { ...publicOf(jwk), x: b64(other) };
      // The control: the row is itself a valid key with the signer's y, so only the comparison of x can refuse it.
      expect(createPublicKey({ key: row, format: 'jwk' }).type).toBe('public');
      await keyRow(signer, 'current', row);
      await expect(assertSignerIsCurrent(testDb, signer)).rejects.toBeInstanceOf(SignerNotCurrentError);
      return;
    }
    throw new Error('no key with a second x for its y in 64 tries');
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
      NODE_ENV: 'test',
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
