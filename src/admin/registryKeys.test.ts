import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { addRegistryKey } from '../lib/addRegistryKey.js';
import { RegistryError } from '../lib/errors.js';
import { rotateRegistryKey } from '../lib/rotateRegistryKey.js';
import { createSoftwareSigner, type DigestSigner } from '../lib/signer.js';
import { captureOutput } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { newP256Jwk } from '../test/keys.js';
import { registryKeyAddMain, registryKeyRotateMain } from './registryKeys.js';
import { executeAdmin } from './runAdmin.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const env = { DATABASE_URL: process.env.DATABASE_URL };
const ACTOR = 'ops-ann';

const states = async () =>
  Object.fromEntries((await testDb.registryKey.findMany()).map((r) => [r.kid, r.state]));

async function newSigner(): Promise<DigestSigner> {
  return createSoftwareSigner(newP256Jwk());
}

async function refusedWith(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(RegistryError);
  expect((err as RegistryError).code).toBe(code);
}

describe('addRegistryKey', () => {
  it('two first keys added at once give one current and one verify_only, never an error (#36 item 2c)', async () => {
    for (let round = 0; round < 8; round++) {
      await resetDb();
      const [a, b] = [await newSigner(), await newSigner()];
      const results = await Promise.all([a, b].map((k) => addRegistryKey(testDb, { publicJwk: k.publicJwk, actor: ACTOR })));
      expect(results.map((r) => r.state).sort(), `round ${round}`).toEqual(['current', 'verify_only']);
      expect(Object.values(await states()).sort()).toEqual(['current', 'verify_only']);
    }
  });

  it('the first key added is current', async () => {
    const a = await newSigner();
    expect(await addRegistryKey(testDb, { publicJwk: a.publicJwk, actor: ACTOR })).toEqual({ kid: a.kid, state: 'current' });
    const row = await testDb.registryKey.findUniqueOrThrow({ where: { kid: a.kid } });
    expect([row.state, row.publicJwk]).toEqual(['current', a.publicJwk]);
  });

  it('a second is verify_only', async () => {
    const a = await newSigner();
    const b = await newSigner();
    await addRegistryKey(testDb, { publicJwk: a.publicJwk, actor: ACTOR });
    expect(await addRegistryKey(testDb, { publicJwk: b.publicJwk, actor: ACTOR })).toEqual({ kid: b.kid, state: 'verify_only' });
    expect(await states()).toEqual({ [a.kid]: 'current', [b.kid]: 'verify_only' });
  });

  it('refuses a key it already holds, and a JWK that is not exactly a P-256 public key; writes nothing', async () => {
    const a = await newSigner();
    await addRegistryKey(testDb, { publicJwk: a.publicJwk, actor: ACTOR });
    await refusedWith(addRegistryKey(testDb, { publicJwk: a.publicJwk, actor: ACTOR }), 'BAD_REQUEST');
    const priv = newP256Jwk();
    for (const bad of [priv, { ...a.publicJwk, crv: 'P-384' }, { ...a.publicJwk, x: 'AAAA' }, { kty: 'OKP', crv: 'Ed25519', x: a.publicJwk.x }, null]) {
      await refusedWith(addRegistryKey(testDb, { publicJwk: bad, actor: ACTOR }), 'BAD_REQUEST');
    }
    expect(await testDb.registryKey.count()).toBe(1);
    expect(await testDb.operatorEvent.count()).toBe(1);
  });
});

describe('rotateRegistryKey', () => {
  it('rotate swaps the two in one transaction', async () => {
    const a = await newSigner();
    const b = await newSigner();
    await addRegistryKey(testDb, { publicJwk: a.publicJwk, actor: ACTOR });
    await addRegistryKey(testDb, { publicJwk: b.publicJwk, actor: ACTOR });

    // The event is written last in the transaction: when it is refused (an actor that holds an id), nothing changed.
    await refusedWith(rotateRegistryKey(testDb, { kid: b.kid, actor: '0123456789abcdef0123456789abcdef' }), 'BAD_REQUEST');
    expect(await states()).toEqual({ [a.kid]: 'current', [b.kid]: 'verify_only' });

    expect(await rotateRegistryKey(testDb, { kid: b.kid, actor: ACTOR })).toEqual({ kid: b.kid, retired: a.kid });
    expect(await states()).toEqual({ [a.kid]: 'verify_only', [b.kid]: 'current' });
  });

  it('rotate refuses an unknown, a revoked and a reissue_only kid, and the current one', async () => {
    const a = await newSigner();
    const r = await newSigner();
    const ro = await newSigner();
    await addRegistryKey(testDb, { publicJwk: a.publicJwk, actor: ACTOR });
    await testDb.registryKey.createMany({
      data: [
        { kid: r.kid, publicJwk: r.publicJwk, state: 'revoked' },
        { kid: ro.kid, publicJwk: ro.publicJwk, state: 'reissue_only' },
      ],
    });
    const before = await states();
    await refusedWith(rotateRegistryKey(testDb, { kid: 'unknown-kid', actor: ACTOR }), 'BAD_REQUEST');
    await refusedWith(rotateRegistryKey(testDb, { kid: r.kid, actor: ACTOR }), 'NOT_PERMITTED');
    await refusedWith(rotateRegistryKey(testDb, { kid: ro.kid, actor: ACTOR }), 'NOT_PERMITTED');
    await refusedWith(rotateRegistryKey(testDb, { kid: a.kid, actor: ACTOR }), 'NOT_PERMITTED');
    expect(await states()).toEqual(before);
    expect(await testDb.operatorEvent.count()).toBe(1);
  });
});

describe('the two scripts', () => {
  it('each script writes exactly one event row', async () => {
    const a = await newSigner();
    const b = await newSigner();
    const byKmsId: Record<string, DigestSigner> = { 'alias/a': a, 'alias/b': b };
    const add = registryKeyAddMain(async (kmsKeyId) => byKmsId[kmsKeyId]!);

    const out1 = await captureOutput(async () => {
      expect(await executeAdmin(add, ['--kms-key-id', 'alias/a', '--actor', ACTOR], env)).toEqual({ code: 0, line: 'ok' });
    });
    expect(await testDb.operatorEvent.count()).toBe(1);
    expect(out1.stdout).toContain(a.kid);

    await executeAdmin(add, ['--kms-key-id', 'alias/b', '--actor', ACTOR], env);
    expect(await testDb.operatorEvent.count()).toBe(2);

    const out2 = await captureOutput(async () => {
      expect(await executeAdmin(registryKeyRotateMain, ['--kid', b.kid, '--actor', ACTOR], env)).toEqual({ code: 0, line: 'ok' });
    });
    expect(out2.stdout).toMatch(/restart/i);
    expect(out2.stdout).toContain('KMS_KEY_ID');

    const events = await testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });
    expect(events.map((e) => [e.actor, e.action, e.targetKind, e.target, e.detail])).toEqual([
      [ACTOR, 'registry-key-add', 'registry_key', a.kid, { state: 'current' }],
      [ACTOR, 'registry-key-add', 'registry_key', b.kid, { state: 'verify_only' }],
      [ACTOR, 'registry-key-rotate', 'registry_key', b.kid, { retired: a.kid }],
    ]);
  });

  it('add --software adds the public half of the software signer, and takes no --kms-key-id beside it', async () => {
    const soft = await newSigner();
    let kmsAsked = 0;
    const add = registryKeyAddMain(async () => { kmsAsked++; return soft; }, async () => soft);
    expect(await executeAdmin(add, ['--software', '--kms-key-id', 'alias/a', '--actor', ACTOR], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(await executeAdmin(add, ['--software', 'yes', '--actor', ACTOR], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(await testDb.registryKey.count()).toBe(0);
    expect(await executeAdmin(add, ['--software', '--actor', ACTOR], env)).toEqual({ code: 0, line: 'ok' });
    expect(await states()).toEqual({ [soft.kid]: 'current' });
    expect(kmsAsked).toBe(0);
  });

  it('add --software reads SOFTWARE_SIGNER_JWK, and production refuses it', async () => {
    const jwk = newP256Jwk();
    const soft = await createSoftwareSigner(jwk);
    const saved = { ...process.env };
    const add = registryKeyAddMain(async () => { throw new Error('the KMS is not asked'); });
    try {
      Object.assign(process.env, { REGISTRY_PUBLIC_URL: 'https://registry.example', SIGNER: 'software', SOFTWARE_SIGNER_JWK: JSON.stringify(jwk), NODE_ENV: 'production' });
      expect(await executeAdmin(add, ['--software', '--actor', ACTOR], env)).toEqual({ code: 1, line: 'failed: config.invalid: SIGNER' });
      expect(await testDb.registryKey.count()).toBe(0);
      process.env.NODE_ENV = 'test';
      expect(await executeAdmin(add, ['--software', '--actor', ACTOR], env)).toEqual({ code: 0, line: 'ok' });
      expect(await states()).toEqual({ [soft.kid]: 'current' });
    } finally {
      for (const k of ['REGISTRY_PUBLIC_URL', 'SIGNER', 'SOFTWARE_SIGNER_JWK']) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  it('a script without its argument refuses and writes nothing', async () => {
    let asked = 0;
    const add = registryKeyAddMain(async () => { asked++; return newSigner(); });
    expect(await executeAdmin(add, ['--actor', ACTOR], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(await executeAdmin(add, ['--kms-key-id', '--actor', ACTOR], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(await executeAdmin(registryKeyRotateMain, ['--actor', ACTOR], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(asked).toBe(0);
    expect([await testDb.registryKey.count(), await testDb.operatorEvent.count()]).toEqual([0, 0]);
  });
});
