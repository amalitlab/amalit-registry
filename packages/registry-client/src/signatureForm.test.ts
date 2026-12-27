import { calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { verifyReceipt, type RegistryKeyView } from './index.js';

// The signature check itself is stubbed out: a signature of a chosen S cannot be made valid for a header that names the
// key's own thumbprint, so the form check ("exactly 64 bytes, S <= floor(n/2)") is isolated by letting every signature
// verify. What it refuses then, it refused by its form alone (#36 item 4).
vi.mock('jose', async (importOriginal) => {
  const jose = await importOriginal<typeof import('jose')>();
  return { ...jose, compactVerify: async (token: string) => ({ payload: Buffer.from(token.split('.')[1]!, 'base64url') }) };
});

const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF_N = N / 2n;
const ISS = 'https://registry.example';
const HOLDER = { server: 'eu', kid: 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs' };
const b64u = (text: string) => Buffer.from(text).toString('base64url');
const word = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');

async function setup() {
  const { publicKey } = await generateKeyPair('ES256', { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(publicJwk);
  const keys: RegistryKeyView[] = [{ kid, publicJwk, state: 'current' }];
  const input = `${b64u(JSON.stringify({ alg: 'ES256', typ: 'amalit-receipt+jwt', kid }))}.${b64u(JSON.stringify({ v: 1, iss: ISS, name: 'acme', kind: 'org', holder: HOLDER }))}`;
  return { keys, tokenWith: (signature: Buffer) => `${input}.${signature.toString('base64url')}` };
}

describe('the form of the signature segment (#36 item 4)', () => {
  it('S = floor(n/2) is accepted and floor(n/2) + 1 is refused', async () => {
    const { keys, tokenWith } = await setup();
    const r = word(5n);
    expect((await verifyReceipt(tokenWith(Buffer.concat([r, word(HALF_N)])), keys, { issuer: ISS })).name).toBe('acme');
    expect((await verifyReceipt(tokenWith(Buffer.concat([r, word(HALF_N - 1n)])), keys, { issuer: ISS })).name).toBe('acme');
    await expect(verifyReceipt(tokenWith(Buffer.concat([r, word(HALF_N + 1n)])), keys, { issuer: ISS })).rejects.toMatchObject({ code: 'RECEIPT_INVALID' });
  });

  it('exactly 64 bytes: 63 and 65 are refused, 64 is accepted', async () => {
    const { keys, tokenWith } = await setup();
    const sixtyFour = Buffer.concat([word(5n), word(7n)]);
    expect((await verifyReceipt(tokenWith(sixtyFour), keys, { issuer: ISS })).name).toBe('acme');
    await expect(verifyReceipt(tokenWith(sixtyFour.subarray(0, 63)), keys, { issuer: ISS })).rejects.toMatchObject({ code: 'RECEIPT_INVALID' });
    await expect(verifyReceipt(tokenWith(Buffer.concat([sixtyFour, Buffer.from([1])])), keys, { issuer: ISS })).rejects.toMatchObject({ code: 'RECEIPT_INVALID' });
  });
});
