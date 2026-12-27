import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyReceipt } from '../../packages/registry-client/src/index.js';
import { newP256Jwk } from '../test/keys.js';
import { RegistryError } from './errors.js';
import { signReceipt } from './receipt.js';
import { createSoftwareSigner, type DigestSigner } from './signer.js';

const ID = '0123456789abcdef0123456789abcdef';
const ISS = 'https://registry.example';
const HOLDER = { server: 'eu', kid: 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs' };
const json = (segment: string) => JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;

describe('signReceipt', () => {
  it('signs a user and an org receipt that the client package verifies', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    const keys = [{ kid: signer.kid, publicJwk: signer.publicJwk, state: 'current' as const }];
    const user = await signReceipt(signer, ISS, { name: 'holger', kind: 'user', sub: ID, holder: HOLDER });
    const org = await signReceipt(signer, ISS, { name: 'acme', kind: 'org', holder: HOLDER });
    expect(await verifyReceipt(user, keys, { issuer: ISS })).toEqual({ v: 1, iss: ISS, name: 'holger', kind: 'user', sub: ID, holder: HOLDER });
    expect(await verifyReceipt(org, keys, { issuer: ISS })).toEqual({ v: 1, iss: ISS, name: 'acme', kind: 'org', holder: HOLDER });
  });

  it('the header is exactly { alg, typ, kid }, and the payload has no iat and no exp', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    const [header, payload] = (await signReceipt(signer, ISS, { name: 'holger', kind: 'user', sub: ID, holder: HOLDER })).split('.');
    expect(Object.entries(json(header!))).toEqual([['alg', 'ES256'], ['typ', 'amalit-receipt+jwt'], ['kid', signer.kid]]);
    expect(Object.keys(json(payload!))).toEqual(['v', 'iss', 'name', 'kind', 'sub', 'holder']);
  });

  it('hands the signer the SHA-256 of the signing input, and appends what it returns', async () => {
    const inner = await createSoftwareSigner(newP256Jwk());
    const digests: Uint8Array[] = [];
    const recording: DigestSigner = { kid: inner.kid, publicJwk: inner.publicJwk, signDigest: (d) => { digests.push(d); return inner.signDigest(d); } };
    const token = await signReceipt(recording, ISS, { name: 'acme', kind: 'org', holder: HOLDER });
    const [h, p, s] = token.split('.');
    expect(digests.map((d) => Buffer.from(d).toString('hex'))).toEqual([createHash('sha256').update(`${h}.${p}`, 'ascii').digest('hex')]);
    expect(Buffer.from(s!, 'base64url').length).toBe(64);
  });

  it('refuses claims the client would refuse, and signs nothing', async () => {
    const inner = await createSoftwareSigner(newP256Jwk());
    let signed = 0;
    const counting: DigestSigner = { ...inner, signDigest: (d) => { signed++; return inner.signDigest(d); } };
    const bad: unknown[] = [
      { name: 'holger', kind: 'user', holder: HOLDER }, // a user without sub
      { name: 'acme', kind: 'org', sub: ID, holder: HOLDER }, // an org with sub
      { name: 'holger', kind: 'user', sub: ID.toUpperCase(), holder: HOLDER },
      { name: 'Holger', kind: 'org', holder: HOLDER },
      { name: ID, kind: 'org', holder: HOLDER }, // an id-shaped name
      { name: 'acme', kind: 'team', holder: HOLDER },
      { name: 'acme', kind: 'org', holder: { server: 'eu' } },
      { name: 'acme', kind: 'org', holder: HOLDER, exp: 1 }, // an extra claim
    ];
    for (const claims of bad) {
      await expect(signReceipt(counting, ISS, claims as Parameters<typeof signReceipt>[2])).rejects.toBeInstanceOf(RegistryError);
    }
    await expect(signReceipt(counting, '', { name: 'acme', kind: 'org', holder: HOLDER })).rejects.toBeInstanceOf(RegistryError);
    expect(signed).toBe(0);
  });

  it('a refusal names no claim', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    const err = (await signReceipt(signer, ISS, { name: 'Canary-Name-2', kind: 'org', holder: HOLDER }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(RegistryError);
    expect(`${err.message}\n${err.stack ?? ''}`).not.toMatch(/canary-name-2/i);
  });
});
