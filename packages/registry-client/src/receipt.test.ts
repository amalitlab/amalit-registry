import { createHash } from 'node:crypto';
import { CompactSign, calculateJwkThumbprint, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose';
import { describe, expect, it } from 'vitest';
import { RegistryClientError, receiptHash, verifyReceipt, type RegistryKeyView } from './index.js';

const ID = '0123456789abcdef0123456789abcdef';
const ISS = 'https://registry.example';
const HOLDER = { server: 'eu', kid: 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs' };
const USER = { v: 1, iss: ISS, name: 'holger', kind: 'user', sub: ID, holder: HOLDER };
const ORG = { v: 1, iss: ISS, name: 'acme', kind: 'org', holder: HOLDER };

interface Key { privateKey: CryptoKey; publicJwk: JWK; kid: string }

async function newKey(alg: 'ES256' | 'EdDSA' = 'ES256'): Promise<Key> {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  return { privateKey, publicJwk, kid: await calculateJwkThumbprint(publicJwk) };
}

const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** Signs as the registry does: ES256 with a low S (WebCrypto gives either; the registry normalises, #35). */
async function sign(key: Key, payload: object, header: Record<string, unknown> = {}): Promise<string> {
  const token = await new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
    .setProtectedHeader({ alg: 'ES256', typ: 'amalit-receipt+jwt', kid: key.kid, ...header })
    .sign(key.privateKey);
  const [h, p, sig] = token.split('.');
  const bytes = Buffer.from(sig!, 'base64url');
  const s = BigInt(`0x${bytes.subarray(32).toString('hex')}`);
  if (bytes.length !== 64 || s <= N / 2n) return token;
  const low = Buffer.concat([bytes.subarray(0, 32), Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex')]);
  return `${h}.${p}.${low.toString('base64url')}`;
}

const view = (key: Key, state: RegistryKeyView['state'] = 'current'): RegistryKeyView => ({ kid: key.kid, publicJwk: key.publicJwk, state });

/** The promise rejects with RegistryClientError('RECEIPT_INVALID'), whose message is the code and nothing of the token. */
async function expectInvalid(p: Promise<unknown>, token?: string): Promise<void> {
  let caught: unknown;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(RegistryClientError);
  const err = caught as RegistryClientError;
  expect([err.code, err.message, err.name]).toEqual(['RECEIPT_INVALID', 'RECEIPT_INVALID', 'RegistryClientError']);
  if (token) for (const part of token.split('.').filter(Boolean)) expect(err.stack ?? '').not.toContain(part);
}

/** Replaces one character in the middle of segment `i` with another base64url character. */
function flip(token: string, i: number): string {
  const parts = token.split('.');
  const seg = parts[i]!;
  const at = Math.floor(seg.length / 2);
  parts[i] = seg.slice(0, at) + (seg[at] === 'A' ? 'B' : 'A') + seg.slice(at + 1);
  return parts.join('.');
}

describe('verifyReceipt', () => {
  it('a receipt verifies against the published keys', async () => {
    const key = await newKey();
    expect(await verifyReceipt(await sign(key, USER), [view(key)])).toEqual(USER);
    expect(await verifyReceipt(await sign(key, ORG), [view(key)], { issuer: ISS })).toEqual(ORG);
  });

  it('iss must equal opts.issuer when given', async () => {
    const key = await newKey();
    await expectInvalid(verifyReceipt(await sign(key, USER), [view(key)], { issuer: 'https://other.example' }));
  });

  it('a changed byte fails: one character of the payload, and one of the signature', async () => {
    const key = await newKey();
    const token = await sign(key, USER);
    await expectInvalid(verifyReceipt(flip(token, 1), [view(key)]), token);
    await expectInvalid(verifyReceipt(flip(token, 2), [view(key)]), token);
  });

  it('another typ fails', async () => {
    const key = await newKey();
    for (const typ of ['amalit-change+jwt', 'JWT', undefined]) {
      await expectInvalid(verifyReceipt(await sign(key, USER, { typ }), [view(key)]));
    }
  });

  it('another alg fails: EdDSA (with its key offered), HS256 and none', async () => {
    const es = await newKey();
    const ed = await newKey('EdDSA');
    const eddsa = await new CompactSign(new TextEncoder().encode(JSON.stringify(USER)))
      .setProtectedHeader({ alg: 'EdDSA', typ: 'amalit-receipt+jwt', kid: ed.kid })
      .sign(ed.privateKey);
    await expectInvalid(verifyReceipt(eddsa, [view(ed), view(es, 'verify_only')]));

    const secret = new Uint8Array(32).fill(7);
    const hs = await new CompactSign(new TextEncoder().encode(JSON.stringify(USER)))
      .setProtectedHeader({ alg: 'HS256', typ: 'amalit-receipt+jwt', kid: es.kid })
      .sign(secret);
    await expectInvalid(verifyReceipt(hs, [view(es)]));

    const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const none = `${b64({ alg: 'none', typ: 'amalit-receipt+jwt', kid: es.kid })}.${b64(USER)}.`;
    await expectInvalid(verifyReceipt(none, [view(es)]));
    await expectInvalid(verifyReceipt(`${none}AAAA`, [view(es)]));
  });

  it('it verifies under a verify_only key', async () => {
    const key = await newKey();
    expect(await verifyReceipt(await sign(key, USER), [view(key, 'verify_only')])).toEqual(USER);
  });

  it('it does not verify under a revoked key, nor under a reissue_only key', async () => {
    const key = await newKey();
    const token = await sign(key, USER);
    await expectInvalid(verifyReceipt(token, [view(key, 'revoked')]));
    await expectInvalid(verifyReceipt(token, [view(key, 'reissue_only')]));
    // A list that names the kid twice, once revoked, is not read in the token's favour.
    await expectInvalid(verifyReceipt(token, [view(key), view(key, 'revoked')]));
  });

  it('an unknown kid fails, and so does a kid offered with another key than its own', async () => {
    const key = await newKey();
    const other = await newKey();
    const token = await sign(key, USER);
    await expectInvalid(verifyReceipt(token, [view(other)]));
    await expectInvalid(verifyReceipt(token, []));
    // The kid is the RFC 7638 thumbprint of its key: a list that pairs it with another key does not verify.
    await expectInvalid(verifyReceipt(await sign(other, USER, { kid: key.kid }), [{ ...view(key), publicJwk: other.publicJwk }]));
  });

  it('a user receipt needs a sub; an org receipt must not have one', async () => {
    const key = await newKey();
    const { sub: _sub, ...userWithoutSub } = USER;
    await expectInvalid(verifyReceipt(await sign(key, userWithoutSub), [view(key)]));
    await expectInvalid(verifyReceipt(await sign(key, { ...ORG, sub: ID }), [view(key)]));
    for (const sub of [ID.toUpperCase(), ID.slice(1), `${ID}0`, 42]) {
      await expectInvalid(verifyReceipt(await sign(key, { ...USER, sub }), [view(key)]));
    }
  });

  it('an extra claim such as exp fails, and so does an extra member of the header or of holder', async () => {
    const key = await newKey();
    for (const payload of [{ ...USER, exp: 2_000_000_000 }, { ...USER, iat: 1 }, { ...ORG, holder: { ...HOLDER, at: 1 } }]) {
      await expectInvalid(verifyReceipt(await sign(key, payload), [view(key)]));
    }
    await expectInvalid(verifyReceipt(await sign(key, USER, { cty: 'x' }), [view(key)]));
  });

  it('v, kind and holder are checked', async () => {
    const key = await newKey();
    for (const payload of [{ ...USER, v: 2 }, { ...USER, kind: 'team' }, { ...ORG, holder: { server: 'EU', kid: HOLDER.kid } }, { ...ORG, holder: { server: 'eu' } }]) {
      await expectInvalid(verifyReceipt(await sign(key, payload), [view(key)]));
    }
  });

  it('the name is judged by its shape only: the root pattern, and not shaped like an id', async () => {
    const key = await newKey();
    // The rules for taking a name (reserved words, `tmp-`) are not applied to a name already held.
    for (const name of ['a', 'tmp-ab12-x', 'admin', 'a.b_c-d', 'x'.repeat(64)]) {
      expect((await verifyReceipt(await sign(key, { ...ORG, name }), [view(key)])).name).toBe(name);
    }
    for (const name of ['Holger', ID, '-a', 'a-', 'a b', '', 'x'.repeat(65)]) {
      await expectInvalid(verifyReceipt(await sign(key, { ...ORG, name }), [view(key)]));
    }
  });

  it('text that is not a compact token fails', async () => {
    const key = await newKey();
    const token = await sign(key, USER);
    for (const bad of ['', 'a.b', `${token}.x`, `${token} `, token.replace('.', '..'), `${token}${'A'.repeat(9000)}`]) {
      await expectInvalid(verifyReceipt(bad, [view(key)]));
    }
  });
});

describe('one receipt has one form (#35 SECURITY F1)', () => {
  const sigOf = (token: string) => Buffer.from(token.split('.')[2]!, 'base64url');
  const withSig = (token: string, sig: string) => `${token.split('.').slice(0, 2).join('.')}.${sig}`;

  it('a high S is refused: (r, n - s) of a valid signature does not verify', async () => {
    const key = await newKey();
    const token = await sign(key, USER);
    const sig = sigOf(token);
    const s = BigInt(`0x${sig.subarray(32).toString('hex')}`);
    const flipped = Buffer.concat([sig.subarray(0, 32), Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex')]);
    // Exactly one of the two forms is low; the low one verifies and the high one is refused.
    const [low, high] = s <= N / 2n ? [token, withSig(token, flipped.toString('base64url'))] : [withSig(token, flipped.toString('base64url')), token];
    expect(await verifyReceipt(low, [view(key)])).toEqual(USER);
    await expectInvalid(verifyReceipt(high, [view(key)]));
  });

  it('a signature segment that is not canonical base64url is refused', async () => {
    const key = await newKey();
    const token = await sign(key, USER);
    const seg = token.split('.')[2]!;
    // 64 bytes are 86 characters with 4 unused bits in the last one: set one of them.
    const last = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const altered = seg.slice(0, -1) + last[last.indexOf(seg.at(-1)!) ^ 1];
    expect(Buffer.from(altered, 'base64url').equals(Buffer.from(seg, 'base64url'))).toBe(true);
    await expectInvalid(verifyReceipt(withSig(token, altered), [view(key)]));
    await expectInvalid(verifyReceipt(withSig(token, `${seg}A`), [view(key)]));
  });
});

describe('receiptHash', () => {
  it('is base64url(SHA-256) of the token\'s ASCII bytes, and refuses text that is not a token', async () => {
    const key = await newKey();
    const token = await sign(key, USER);
    expect(receiptHash(token)).toBe(createHash('sha256').update(token, 'ascii').digest('base64url'));
    expect(receiptHash(token)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(receiptHash(flip(token, 2))).not.toBe(receiptHash(token));
    for (const bad of ['', 'ä.b.c', 'a.b']) expect(() => receiptHash(bad)).toThrow(RegistryClientError);
  });
});

describe('RegistryClientError', () => {
  it('carries its code, and the code is its message', () => {
    const e = new RegistryClientError('RECEIPT_INVALID');
    expect([e.code, e.message, e.name, e instanceof Error]).toEqual(['RECEIPT_INVALID', 'RECEIPT_INVALID', 'RegistryClientError', true]);
  });
});
