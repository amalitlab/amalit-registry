import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RegistryError } from './errors.js';
import { openSeal, sealReceipt } from './seal.js';

const TOKEN = randomBytes(32);
const PAYLOAD = { receipt: 'a.b.c' };
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
    return 'none';
  } catch (err) {
    return err instanceof RegistryError ? err.code : 'other';
  }
};

describe('the seal (A2, U6)', () => {
  it('opens with its token and name', () => {
    expect(openSeal(TOKEN, 'holger', sealReceipt(TOKEN, 'holger', PAYLOAD))).toEqual(PAYLOAD);
  });

  it('carries `retire` for R6 and nothing else', () => {
    const payload = { receipt: 'a.b.c', retire: 'd.e.f' };
    expect(openSeal(TOKEN, 'holger', sealReceipt(TOKEN, 'holger', payload))).toEqual(payload);
  });

  it('is nonce (12), ciphertext, tag (16), in that order', () => {
    const seal = sealReceipt(TOKEN, 'holger', PAYLOAD);
    expect(seal.length).toBe(12 + Buffer.byteLength(JSON.stringify(PAYLOAD)) + 16);
  });

  it.each([31, 33, 0, 64])('a token of %i bytes is refused, on sealing and on opening', (n) => {
    expect(codeOf(() => sealReceipt(randomBytes(n), 'holger', PAYLOAD))).toBe('INTERNAL');
    expect(codeOf(() => openSeal(randomBytes(n), 'holger', sealReceipt(TOKEN, 'holger', PAYLOAD)))).toBe('INTERNAL');
  });

  it.each([
    ['the nonce', 0],
    ['the ciphertext', 12],
    ['the tag', -1],
  ])('a seal with a changed byte in %s does not open', (_where, at) => {
    const seal = sealReceipt(TOKEN, 'holger', PAYLOAD);
    const flipped = Buffer.from(seal);
    const i = at < 0 ? flipped.length + at : at;
    flipped[i] = flipped[i]! ^ 0x01;
    expect(codeOf(() => openSeal(TOKEN, 'holger', flipped))).toBe('INTERNAL');
  });

  it('a seal moved to another name\'s row does not open', () => {
    const seal = sealReceipt(TOKEN, 'holger', PAYLOAD);
    expect(codeOf(() => openSeal(TOKEN, 'holgers', seal))).toBe('INTERNAL');
  });

  it('a seal with another token does not open', () => {
    expect(codeOf(() => openSeal(randomBytes(32), 'holger', sealReceipt(TOKEN, 'holger', PAYLOAD)))).toBe('INTERNAL');
  });

  it.each([0, 5, 27])('a seal of %i bytes (too short) does not open', (n) => {
    expect(codeOf(() => openSeal(TOKEN, 'holger', randomBytes(n)))).toBe('INTERNAL');
  });

  it('a key derived from `reservation_hash` does not open it (the registry stores the hash, never the token)', () => {
    const seal = sealReceipt(TOKEN, 'holger', PAYLOAD);
    const hash = createHash('sha256').update(TOKEN).digest(); // what the handles row keeps
    // The same HKDF the seal uses, run over the hash instead of the token: a reader of the table must not get a key out of it.
    expect(codeOf(() => openSeal(hash, 'holger', seal))).toBe('INTERNAL');
    // And by hand, with the key the same HKDF gives from the hash: the real seal does not decrypt.
    const key = Buffer.from(hkdfSync('sha256', hash, Buffer.alloc(0), 'amalit-seal-v1', 32));
    const decipher = createDecipheriv('aes-256-gcm', key, seal.subarray(0, 12));
    decipher.setAAD(Buffer.from('holger', 'utf8'));
    decipher.setAuthTag(seal.subarray(seal.length - 16));
    expect(() => Buffer.concat([decipher.update(seal.subarray(12, seal.length - 16)), decipher.final()])).toThrow();
  });

  it('two seals of the same receipt differ (a random nonce)', () => {
    expect(sealReceipt(TOKEN, 'holger', PAYLOAD).equals(sealReceipt(TOKEN, 'holger', PAYLOAD))).toBe(false);
  });

  it('a seal whose plaintext is not a payload does not open', () => {
    // Sealed by hand with the right key and name, but not a SealPayload: the shape is checked on opening.
    const key = Buffer.from(hkdfSync('sha256', TOKEN, Buffer.alloc(0), 'amalit-seal-v1', 32));
    for (const plain of ['not json', '[]', '{"receipt":1}', '{"receipt":"a","retire":2}', '{"receipt":"a","more":true}', 'null']) {
      const nonce = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, nonce);
      c.setAAD(Buffer.from('holger', 'utf8'));
      const sealed = Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()]);
      expect(codeOf(() => openSeal(TOKEN, 'holger', sealed)), plain).toBe('INTERNAL');
    }
  });

  it('opening says nothing of why: the error carries a code and no text of the seal, the token or the name', () => {
    let error: unknown;
    try {
      openSeal(TOKEN, 'holger', randomBytes(40));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(RegistryError);
    expect(String((error as Error).message)).not.toContain('holger');
  });
});
