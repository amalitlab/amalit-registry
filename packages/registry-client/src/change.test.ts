import { describe, expect, it } from 'vitest';
import { RegistryClientError, seqStep, stepOf, verifyChange } from './index.js';
import { directoryOf, loadKeys, sign, TEST_REGISTRY, TEST_SUB } from '../scripts/kit.js';
import type { KeyEntry } from '../scripts/kit.js';

const keys = loadKeys();
const registryKeys = directoryOf(keys).registryKeys;
const change = (payload: Record<string, unknown> = {}, key: KeyEntry = keys.registry.current, header: Record<string, unknown> = {}): Promise<string> =>
  sign(key, 'ES256', { typ: 'amalit-change+jwt', ...header }, { v: 1, iss: TEST_REGISTRY, seq: 4711, id: TEST_SUB, change: 'suspended', ...payload });

const failure = async (p: Promise<unknown>): Promise<RegistryClientError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(RegistryClientError);
    return e as RegistryClientError;
  }
  throw new Error('did not fail');
};

describe('verifyChange', () => {
  it('returns the number, the id and the kind of a good change; a no-op has no id', async () => {
    expect(await verifyChange(await change(), registryKeys)).toEqual({ seq: 4711, id: TEST_SUB, change: 'suspended' });
    expect(await verifyChange(await change({ change: 'lifted' }), registryKeys, { issuer: TEST_REGISTRY })).toEqual({ seq: 4711, id: TEST_SUB, change: 'lifted' });
    expect(await verifyChange(await change({ change: 'noop', id: undefined }), registryKeys)).toEqual({ seq: 4711, change: 'noop' });
  });

  it('an unknown kid sets unknownKid; a kid of a key in another state, or a bad token, does not', async () => {
    const stranger = { ...keys.registry.current, kid: keys.servers.a!.active!.kid };
    const unknown = await failure(verifyChange(await change({}, stranger), registryKeys));
    expect([unknown.code, unknown.unknownKid, unknown.message]).toEqual(['CHANGE_INVALID', true, 'CHANGE_INVALID']);
    for (const token of [await change({}, keys.registry.revoked), await change({}, keys.registry.reissue_only), 'not a token', '', await change({}, keys.registry.current, { typ: 'amalit-receipt+jwt' })]) {
      const err = await failure(verifyChange(token, registryKeys));
      expect([err.code, err.unknownKid]).toEqual(['CHANGE_INVALID', undefined]);
    }
  });

  it('refuses a noop that names an identity, a real change with none, a seq of zero, and a key listed twice', async () => {
    for (const token of [await change({ change: 'noop' }), await change({ id: undefined }), await change({ seq: 0 }), await change({ seq: 1.5 }), await change({ id: 'x' })]) {
      expect((await failure(verifyChange(token, registryKeys))).code).toBe('CHANGE_INVALID');
    }
    const twice = [...registryKeys, ...registryKeys.filter((k) => k.state === 'current')];
    expect((await failure(verifyChange(await change(), twice))).code).toBe('CHANGE_INVALID');
  });

  it('an error holds a code and nothing of the token or the id', async () => {
    const err = await failure(verifyChange(await change({ iss: 'https://other.example' }), registryKeys, { issuer: TEST_REGISTRY }));
    expect(`${err.message} ${JSON.stringify(err)}`).not.toContain(TEST_SUB);
    expect(err.message).toBe('CHANGE_INVALID');
  });
});

describe('verifyChange: the header is exactly { alg, typ, kid }', () => {
  it('another header member is refused', async () => {
    expect((await failure(verifyChange(await change({}, keys.registry.current, { cty: 'x' }), registryKeys))).code).toBe('CHANGE_INVALID');
  });
});

describe('verifyChange: the kid is the key\'s thumbprint', () => {
  it('a registry key listed under a kid that is not its thumbprint verifies nothing', async () => {
    const FAKE = 'x'.repeat(43);
    const listed = registryKeys.map((k) => (k.kid === keys.registry.current.kid ? { ...k, kid: FAKE } : k));
    await verifyChange(await change(), registryKeys);
    expect((await failure(verifyChange(await change({}, { ...keys.registry.current, kid: FAKE }), listed))).code).toBe('CHANGE_INVALID');
  });
});

describe('stepOf', () => {
  it('takes the verified change, so a no-op is never apply', () => {
    expect(stepOf({ seq: 42, change: 'noop' }, 41)).toBe('gap');
    expect(stepOf({ seq: 42, id: 'x'.repeat(26), change: 'suspended' } as never, 41)).toBe('apply');
  });
});

describe('seqStep: a no-op is never applied', () => {
  it('a no-op above the cursor is a gap, never apply (it carries the feed\'s last number: a server that missed change 42 must not set its cursor to 42)', () => {
    expect([seqStep(42, 41, { noop: true }), seqStep(42, 42, { noop: true }), seqStep(41, 42, { noop: true }), seqStep(50, 41, { noop: true }), seqStep(0, 0, { noop: true })]).toEqual(['gap', 'skip', 'skip', 'gap', 'skip']);
    expect(seqStep(42, 41)).toBe('apply');
  });
});

describe('seqStep', () => {
  it('is skip below and at the cursor, apply at cursor + 1, and gap above', () => {
    expect([seqStep(3, 4), seqStep(4, 4), seqStep(5, 4), seqStep(6, 4), seqStep(1, 0), seqStep(2, 0), seqStep(0, 0)]).toEqual(['skip', 'skip', 'apply', 'gap', 'apply', 'gap', 'skip']);
  });
});
