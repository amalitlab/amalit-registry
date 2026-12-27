/** R8b (amalit-registry#14): the change token. Written before `signChange` existed. */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyChange } from '../../packages/registry-client/src/index.js';
import { newP256Jwk } from '../test/keys.js';
import { RegistryError } from './errors.js';
import { signChange } from './signChange.js';
import { createSoftwareSigner, type DigestSigner } from './signer.js';

const ID = '0123456789abcdef0123456789abcdef';
const ISS = 'https://registry.example';
const json = (segment: string) => JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;

describe('signChange', () => {
  it('a change token is accepted by verifyChange, for both kinds', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    const keys = [{ kid: signer.kid, publicJwk: signer.publicJwk, state: 'current' as const }];
    const a = await signChange(signer, ISS, { seq: 4711, id: ID, change: 'suspended' });
    const b = await signChange(signer, ISS, { seq: 4712, id: ID, change: 'lifted' });
    expect(await verifyChange(a, keys, { issuer: ISS })).toEqual({ seq: 4711, id: ID, change: 'suspended' });
    expect(await verifyChange(b, keys, { issuer: ISS })).toEqual({ seq: 4712, id: ID, change: 'lifted' });
  });

  it('has exactly the five claims, and a header of exactly { alg: ES256, typ: amalit-change+jwt, kid }', async () => {
    const signer = await createSoftwareSigner(newP256Jwk());
    const [header, payload] = (await signChange(signer, ISS, { seq: 1, id: ID, change: 'suspended' })).split('.');
    expect(Object.entries(json(header!))).toEqual([['alg', 'ES256'], ['typ', 'amalit-change+jwt'], ['kid', signer.kid]]);
    expect(json(payload!)).toEqual({ v: 1, iss: ISS, seq: 1, id: ID, change: 'suspended' });
    expect(Object.keys(json(payload!))).toEqual(['v', 'iss', 'seq', 'id', 'change']);
  });

  it('hands the signer only the 32-byte SHA-256 of the signing input (U12)', async () => {
    const inner = await createSoftwareSigner(newP256Jwk());
    const digests: Uint8Array[] = [];
    const recording: DigestSigner = { kid: inner.kid, publicJwk: inner.publicJwk, signDigest: (d) => { digests.push(d); return inner.signDigest(d); } };
    const token = await signChange(recording, ISS, { seq: 7, id: ID, change: 'lifted' });
    const [h, p] = token.split('.');
    expect(digests.map((d) => Buffer.from(d).toString('hex'))).toEqual([createHash('sha256').update(`${h}.${p}`, 'ascii').digest('hex')]);
  });

  it('refuses a change the client would refuse, and signs nothing', async () => {
    const inner = await createSoftwareSigner(newP256Jwk());
    let signed = 0;
    const counting: DigestSigner = { ...inner, signDigest: (d) => { signed++; return inner.signDigest(d); } };
    const bad: unknown[] = [
      { seq: 0, id: ID, change: 'suspended' }, { seq: -1, id: ID, change: 'suspended' }, { seq: 1.5, id: ID, change: 'suspended' },
      { seq: Number.MAX_SAFE_INTEGER + 1, id: ID, change: 'suspended' }, { seq: '1', id: ID, change: 'suspended' },
      { seq: 1, id: ID.toUpperCase(), change: 'suspended' }, { seq: 1, id: ID.slice(1), change: 'suspended' },
      { seq: 1, id: ID, change: 'noop' }, { seq: 1, id: ID, change: 'deleted' }, { seq: 1, id: ID, change: 'suspended', extra: 1 }, { seq: 1, change: 'suspended' },
    ];
    for (const change of bad) {
      await expect(signChange(counting, ISS, change as never), JSON.stringify(change)).rejects.toBeInstanceOf(RegistryError);
    }
    await expect(signChange(counting, '', { seq: 1, id: ID, change: 'suspended' })).rejects.toBeInstanceOf(RegistryError);
    expect(signed).toBe(0);
  });
});
