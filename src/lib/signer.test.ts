import { createHash, createPublicKey } from 'node:crypto';
import { GetPublicKeyCommand, SignCommand } from '@aws-sdk/client-kms';
import { p256 } from '@noble/curves/nist.js';
import { calculateJwkThumbprint, type JWK } from 'jose';
import { describe, expect, it } from 'vitest';
import { verifyReceipt } from '../../packages/registry-client/src/index.js';
import { markerForms } from '../test/canary.js';
import { newP256Jwk, publicOf } from '../test/keys.js';
import { RegistryError } from './errors.js';
import { signReceipt } from './receipt.js';
import { createSoftwareSigner } from './signer.js';
import { createKmsSigner, derToRawSignature, type KmsClientLike } from './signerKms.js';

const HOLDER = { server: 'eu', kid: 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs' };
const ISS = 'https://registry.example';
const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

interface Call { command: string; input: Record<string, unknown> }

/** A KMS that holds one P-256 key and records every call. It signs a digest as AWS KMS does: DER, either S. */
function fakeKms(opts: { keySpec?: string; keyUsage?: string; algorithms?: string[]; signWith?: Uint8Array } = {}) {
  const secret = p256.utils.randomSecretKey();
  const point = p256.getPublicKey(secret, false);
  const jwk: JWK = { kty: 'EC', crv: 'P-256', x: b64u(point.subarray(1, 33)), y: b64u(point.subarray(33)) };
  const spki = createPublicKey({ key: jwk, format: 'jwk' }).export({ format: 'der', type: 'spki' });
  const calls: Call[] = [];
  const client: KmsClientLike = {
    async send(command) {
      calls.push({ command: command.constructor.name, input: { ...(command.input as unknown as Record<string, unknown>) } });
      if (command instanceof GetPublicKeyCommand) {
        return {
          KeyId: 'arn:aws:kms:eu-central-1:000000000000:key/test',
          PublicKey: new Uint8Array(spki),
          KeySpec: opts.keySpec ?? 'ECC_NIST_P256',
          KeyUsage: opts.keyUsage ?? 'SIGN_VERIFY',
          SigningAlgorithms: opts.algorithms ?? ['ECDSA_SHA_256'],
        };
      }
      if (command instanceof SignCommand) {
        const digest = command.input.Message as Uint8Array;
        return { Signature: p256.sign(digest, opts.signWith ?? secret, { prehash: false, lowS: false, format: 'der' }), SigningAlgorithm: 'ECDSA_SHA_256' };
      }
      throw new Error('unexpected command');
    },
  };
  return { client, calls, jwk, point };
}

/** Every form a recorded call's values can be read in: strings as they are, bytes as UTF-8, latin1, hex and base64. */
function readable(calls: Call[]): string {
  const out: string[] = [];
  const add = (v: unknown): void => {
    if (v instanceof Uint8Array) {
      const b = Buffer.from(v);
      out.push(b.toString('utf8'), b.toString('latin1'), b.toString('hex'), b.toString('base64'), b.toString('base64url'));
    } else if (Array.isArray(v)) v.forEach(add);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(add);
    else out.push(String(v));
  };
  for (const c of calls) add(c.input);
  return out.join('\n');
}

/** Minimal DER of SEQUENCE { INTEGER r, INTEGER s } from 32-byte r and s, written here independently of the code. */
function der(r: Uint8Array, s: Uint8Array): Uint8Array {
  const int = (x: Uint8Array) => {
    let i = 0;
    while (i < x.length - 1 && x[i] === 0) i++;
    let v = x.subarray(i);
    if (v[0]! & 0x80) v = Uint8Array.from([0, ...v]);
    return [0x02, v.length, ...v];
  };
  const body = [...int(r), ...int(s)];
  return Uint8Array.from([0x30, body.length, ...body]);
}

function bytes32(fill: (i: number) => number): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_, i) => fill(i));
}

describe('the KMS signer', () => {
  it('reads its public key and kid from GetPublicKey', async () => {
    const kms = fakeKms();
    const signer = await createKmsSigner({ kmsKeyId: 'alias/registry' }, kms.client);
    expect(signer.publicJwk).toEqual(kms.jwk);
    expect(signer.kid).toBe(await calculateJwkThumbprint(kms.jwk, 'sha256'));
    expect(kms.calls).toEqual([{ command: 'GetPublicKeyCommand', input: { KeyId: 'alias/registry' } }]);
  });

  it('the KMS client gets 32 bytes, never a receipt\'s text', async () => {
    const kms = fakeKms();
    const signer = await createKmsSigner({ kmsKeyId: 'alias/registry' }, kms.client);
    const token = await signReceipt(signer, ISS, { name: 'canary-name-1', kind: 'org', holder: HOLDER });

    const signs = kms.calls.filter((c) => c.command === 'SignCommand');
    expect(signs).toHaveLength(1);
    for (const { input } of signs) {
      expect(Object.keys(input).sort()).toEqual(['KeyId', 'Message', 'MessageType', 'SigningAlgorithm']);
      expect(input.Message).toBeInstanceOf(Uint8Array);
      expect((input.Message as Uint8Array).length).toBe(32);
      expect([input.KeyId, input.MessageType, input.SigningAlgorithm]).toEqual(['alias/registry', 'DIGEST', 'ECDSA_SHA_256']);
    }
    const seen = readable(kms.calls);
    for (const form of markerForms('canary-name-1')) expect(seen).not.toContain(form);
    const [header, payload] = token.split('.');
    expect(seen).not.toContain(payload);
    expect(seen).not.toContain(`${header}.${payload}`);
    // What was signed is the SHA-256 of the token's signing input, and the token verifies with the KMS's public key.
    expect(Buffer.from(signs[0]!.input.Message as Uint8Array).toString('hex')).toBe(createHash('sha256').update(`${header}.${payload}`, 'ascii').digest('hex'));
    expect((await verifyReceipt(token, [{ kid: signer.kid, publicJwk: signer.publicJwk, state: 'current' }])).name).toBe('canary-name-1');
  });

  it('signDigest refuses 31 and 33 bytes, and the KMS is never asked', async () => {
    const kms = fakeKms();
    const signer = await createKmsSigner({ kmsKeyId: 'alias/registry' }, kms.client);
    for (const n of [0, 31, 33, 64]) await expect(signer.signDigest(new Uint8Array(n))).rejects.toBeInstanceOf(RegistryError);
    await expect(signer.signDigest('x'.repeat(32) as unknown as Uint8Array)).rejects.toBeInstanceOf(RegistryError);
    expect(kms.calls.filter((c) => c.command === 'SignCommand')).toHaveLength(0);
  });

  it('refuses a KMS key that is not a P-256 signing key', async () => {
    for (const opts of [{ keySpec: 'ECC_SECG_P256K1' }, { keyUsage: 'ENCRYPT_DECRYPT' }, { algorithms: ['ECDSA_SHA_384'] }]) {
      await expect(createKmsSigner({ kmsKeyId: 'alias/registry' }, fakeKms(opts).client)).rejects.toBeInstanceOf(RegistryError);
    }
  });

  it('refuses a signature that does not verify under the key it read (another key signed)', async () => {
    const kms = fakeKms({ signWith: p256.utils.randomSecretKey() });
    const signer = await createKmsSigner({ kmsKeyId: 'alias/registry' }, kms.client);
    await expect(signer.signDigest(new Uint8Array(32).fill(1))).rejects.toBeInstanceOf(RegistryError);
  });
});

describe('a signature has one form: S is low (#35 SECURITY F1)', () => {
  const HALF_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n / 2n;
  const sOf = (raw: Uint8Array) => BigInt(`0x${Buffer.from(raw.subarray(32)).toString('hex')}`);

  it('the KMS signer turns a high S from the KMS into a low one, and the signature still verifies', async () => {
    const kms = fakeKms();
    const signer = await createKmsSigner({ kmsKeyId: 'alias/registry' }, kms.client);
    let highFromKms = 0;
    for (let i = 0; i < 40; i++) {
      const digest = createHash('sha256').update(`s${i}`).digest();
      const raw = await signer.signDigest(new Uint8Array(digest));
      expect(sOf(raw) <= HALF_N).toBe(true);
      expect(p256.verify(raw, digest, kms.point, { prehash: false, lowS: true })).toBe(true);
    }
    // The fake KMS signs with either S; the loop above must have met a high one for the test to mean anything.
    for (let i = 0; i < 40 && highFromKms === 0; i++) {
      const digest = createHash('sha256').update(`s${i}`).digest();
      const der = p256.sign(digest, p256.utils.randomSecretKey(), { prehash: false, lowS: false, format: 'der' });
      if (sOf(derToRawSignature(der)) > HALF_N) highFromKms++;
    }
    expect(highFromKms).toBeGreaterThan(0);
  });

  it('the software signer signs with a low S', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    for (let i = 0; i < 40; i++) expect(sOf(await signer.signDigest(new Uint8Array(createHash('sha256').update(`t${i}`).digest()))) <= HALF_N).toBe(true);
  });
});

describe('a DER signature from the KMS becomes 64 bytes of R||S', () => {
  it('plain, with a leading zero byte (high bit set), and shorter than 32 bytes', () => {
    const plain = [bytes32((i) => 0x11 + i), bytes32((i) => 0x22 + i)] as const;
    const highBit = [bytes32((i) => (i === 0 ? 0x80 : i)), bytes32((i) => (i === 0 ? 0xff : 0x33))] as const;
    const short = [bytes32((i) => (i < 1 ? 0 : 0x44)), bytes32((i) => (i < 3 ? 0 : 0x55))] as const;
    const tiny = [bytes32((i) => (i === 31 ? 1 : 0)), bytes32((i) => (i === 31 ? 0x80 : 0))] as const;
    for (const [r, s] of [plain, highBit, short, tiny]) {
      const encoded = der(r, s);
      expect(Buffer.from(derToRawSignature(encoded)).toString('hex')).toBe(Buffer.from([...r, ...s]).toString('hex'));
    }
    // The cases are what they claim: 33-byte, 32-byte and short integers.
    expect(der(...highBit)[3]).toBe(33);
    expect(der(...short)[3]).toBe(31);
  });

  it('end to end: real KMS-style signatures with each shape verify through the signer', async () => {
    const kms = fakeKms();
    const signer = await createKmsSigner({ kmsKeyId: 'alias/registry' }, kms.client);
    const seen = { highBit: false, short: false };
    for (let i = 0; i < 4000 && !(seen.highBit && seen.short); i++) {
      const digest = createHash('sha256').update(`d${i}`).digest();
      const raw = await signer.signDigest(new Uint8Array(digest));
      expect(raw.length).toBe(64);
      expect(p256.verify(raw, digest, kms.point, { prehash: false, lowS: false })).toBe(true);
      if (raw[0]! & 0x80 || raw[32]! & 0x80) seen.highBit = true;
      if (raw[0] === 0 || raw[32] === 0) seen.short = true;
    }
    expect(seen).toEqual({ highBit: true, short: true });
  });

  it('refuses DER that is not exactly one SEQUENCE of two minimal positive INTEGERs of at most 32 bytes', () => {
    const r = bytes32((i) => 0x11 + i);
    const s = bytes32((i) => 0x22 + i);
    const good = der(r, s);
    const bad: Uint8Array[] = [
      new Uint8Array(0),
      Uint8Array.from([0x31, ...good.subarray(1)]), // not a SEQUENCE
      Uint8Array.from([0x30, good[1]! + 1, ...good.subarray(2)]), // length past the end
      Uint8Array.from([...good, 0]), // a trailing byte
      Uint8Array.from([0x30, good[1]!, 0x03, ...good.subarray(3)]), // not an INTEGER
      der(bytes32((i) => (i === 0 ? 0x80 : 1)), s).map((b, i) => (i === 4 ? 0x01 : b)), // padding byte that is not zero
      Uint8Array.from([0x30, 0x26, 0x02, 0x21, 0x00, ...r, 0x02, 0x01, 0x01]), // a needless leading zero
      Uint8Array.from([0x30, 0x25, 0x02, 0x20, 0x80, ...r.subarray(1), 0x02, 0x01, 0x01]), // a negative INTEGER
      Uint8Array.from([0x30, 0x27, 0x02, 0x22, 0x01, 0x01, ...r, 0x02, 0x01, 0x01]), // 34 bytes
      Uint8Array.from([0x30, 0x06, 0x02, 0x01, 0x00, 0x02, 0x01, 0x01]), // r is zero
      Uint8Array.from([0x30, 0x09, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]), // three INTEGERs
    ];
    const outcome = (b: Uint8Array) => {
      try {
        derToRawSignature(b);
        return 'accepted';
      } catch (e) {
        return e instanceof RegistryError ? 'refused' : 'threw something else';
      }
    };
    expect(bad.map((b, i) => [i, outcome(b)])).toEqual(bad.map((_, i) => [i, 'refused']));
  });
});

describe('the software signer', () => {
  it('signs a digest that verifies under its public key, and its kid is the thumbprint', async () => {
    const jwk = newP256Jwk();
    const signer = await createSoftwareSigner(jwk);
    expect(signer.publicJwk).toEqual(publicOf(jwk));
    expect(signer.kid).toBe(await calculateJwkThumbprint(publicOf(jwk), 'sha256'));
    const digest = createHash('sha256').update('x').digest();
    const sig = await signer.signDigest(new Uint8Array(digest));
    expect(sig.length).toBe(64);
    const point = createPublicKey({ key: publicOf(jwk), format: 'jwk' }).export({ format: 'der', type: 'spki' }).subarray(-65);
    expect(p256.verify(sig, digest, point, { prehash: false, lowS: false })).toBe(true);
  });

  it('signDigest refuses 31 and 33 bytes', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    for (const n of [31, 33]) await expect(signer.signDigest(new Uint8Array(n))).rejects.toBeInstanceOf(RegistryError);
  });

  it('refuses a JWK that is not a P-256 private key whose d matches its x and y', async () => {
    const jwk = newP256Jwk();
    const other = newP256Jwk();
    for (const bad of [publicOf(jwk), { ...jwk, crv: 'P-384' }, { ...jwk, kty: 'OKP' }, { ...jwk, d: other.d }, { ...jwk, d: 'AAAA' }]) {
      await expect(createSoftwareSigner(bad)).rejects.toBeInstanceOf(RegistryError);
    }
  });
});
