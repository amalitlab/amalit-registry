import { createHash, createPrivateKey } from 'node:crypto';
import { calculateJwkThumbprint, compactVerify, decodeProtectedHeader, importJWK } from 'jose';
import { describe, expect, it } from 'vitest';
import { bodyHash, generateServerKeyPair, signRequest } from './index.js';

describe('signRequest', () => {
  it('signs the request with EdDSA, typ amalit-request+jwt and the kid, over the plan claims', async () => {
    const pair = await generateServerKeyPair();
    const now = new Date('2026-12-27T12:00:00.500Z');
    const token = await signRequest({
      serverId: 'eu',
      kid: pair.kid,
      privateKey: createPrivateKey({ key: pair.privateJwk, format: 'jwk' }),
      registryUrl: 'https://registry.amalit.ai',
      method: 'post',
      path: '/v1/names/reserve?x=1',
      body: '{"a":1}',
      now,
    });
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'EdDSA', typ: 'amalit-request+jwt', kid: pair.kid });
    const { payload } = await compactVerify(token, await importJWK(pair.publicJwk as never, 'EdDSA'), { algorithms: ['EdDSA'] });
    const claims = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
    expect(Object.keys(claims).sort()).toEqual(['aud', 'bh', 'exp', 'htm', 'htu', 'iat', 'iss', 'jti', 'v']);
    expect(claims).toMatchObject({
      v: 1,
      iss: 'eu',
      aud: 'https://registry.amalit.ai',
      htm: 'POST',
      htu: '/v1/names/reserve?x=1',
      bh: createHash('sha256').update('{"a":1}').digest('base64url'),
      iat: 1798372800,
      exp: 1798372860,
    });
    expect(claims.jti).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it('a call without a body hashes zero bytes; bytes and their string hash alike', () => {
    expect(bodyHash()).toBe(createHash('sha256').update(Buffer.alloc(0)).digest('base64url'));
    expect(bodyHash(new TextEncoder().encode('é'))).toBe(bodyHash('é'));
  });

  it('every token has its own jti', async () => {
    const pair = await generateServerKeyPair();
    const input = { serverId: 'eu', kid: pair.kid, privateKey: createPrivateKey({ key: pair.privateJwk, format: 'jwk' }), registryUrl: 'https://r', method: 'GET', path: '/v1/x' };
    const jtiOf = (t: string) => (JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()) as { jti: string }).jti;
    expect(jtiOf(await signRequest(input))).not.toBe(jtiOf(await signRequest(input)));
  });

  it('a path that does not start with / is refused', async () => {
    const pair = await generateServerKeyPair();
    await expect(
      signRequest({ serverId: 'eu', kid: pair.kid, privateKey: createPrivateKey({ key: pair.privateJwk, format: 'jwk' }), registryUrl: 'https://r', method: 'GET', path: 'v1/x' }),
    ).rejects.toMatchObject({ code: 'REQUEST_PATH_INVALID' });
  });
});

describe('generateServerKeyPair', () => {
  it('an Ed25519 pair whose kid is the public key thumbprint, and whose public half is the three public members', async () => {
    const pair = await generateServerKeyPair();
    expect(Object.keys(pair.publicJwk).sort()).toEqual(['crv', 'kty', 'x']);
    expect(pair.publicJwk).toMatchObject({ kty: 'OKP', crv: 'Ed25519' });
    expect(pair.privateJwk).toHaveProperty('d');
    expect(pair.kid).toBe(await calculateJwkThumbprint(pair.publicJwk as never));
  });
});
