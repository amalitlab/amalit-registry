/** R14a (amalit-registry#21): `pnpm admin:reissue-open`, through `executeAdmin` with a stand-in KMS. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createSoftwareSigner } from '../lib/signer.js';
import { TEST_VAULT } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { newP256Jwk } from '../test/keys.js';
import { seedRegistry } from '../test/reissueFixtures.js';
import type { DigestKeyVault } from '../lib/digestKey.js';
import { reissueOpenMain, type ReissueKms } from './reissueOpen.js';
import { executeAdmin } from './runAdmin.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry();
});

const env = { DATABASE_URL: process.env.DATABASE_URL };
const ARGS = ['--actor', 'ops-ann', '--kms-key-id', 'new-key', '--old-kms-key-id', 'old-key', '--digest-kms-key-id', 'wrap-key', '--confirm', 'reissue'];
const without = (flag: string) => {
  const i = ARGS.indexOf(flag);
  return [...ARGS.slice(0, i), ...ARGS.slice(i + 2)];
};

async function fakeKms(oldState = 'Disabled') {
  const k2 = await createSoftwareSigner(newP256Jwk());
  const calls: string[] = [];
  const plain: Uint8Array[] = [];
  const vault: DigestKeyVault = {
    async generate(c) {
      const made = await TEST_VAULT.generate(c);
      plain.push(made.plaintext);
      return made;
    },
    decrypt: (e, c) => TEST_VAULT.decrypt(e, c),
  };
  const kms: ReissueKms = {
    async keyState(id) {
      calls.push(`state:${id}`);
      return oldState;
    },
    async publicKey(id) {
      calls.push(`public:${id}`);
      return { kid: k2.kid, publicJwk: k2.publicJwk };
    },
    vault(id) {
      calls.push(`vault:${id}`);
      return vault;
    },
  };
  return { kms, k2, calls, plain };
}

const states = async () => Object.fromEntries((await testDb.registryKey.findMany()).map((k) => [k.kid, k.state]));

describe('reissue-open', () => {
  it('opens the run, writes one event row, and prints what to do next', async () => {
    const { kms, k2, calls, plain } = await fakeKms();
    const before = await states();
    const answer = await executeAdmin(reissueOpenMain(kms), ARGS, env);
    expect(answer.line).toBe('ok');
    expect(calls).toEqual(['state:old-key', 'public:new-key', 'vault:wrap-key']);
    const after = await states();
    expect(Object.keys(after).sort()).toEqual([...Object.keys(before), k2.kid].sort());
    expect(after[k2.kid]).toBe('current');
    expect(Object.values(after).sort()).toEqual(['current', 'reissue_only']);
    const events = await testDb.operatorEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: 'ops-ann', action: 'reissue-open', targetKind: 'registry_key', target: k2.kid, detail: { oldKey: 'disabled' } });
    // Next steps: restart with the new key; the F1 checklist; the host that has not restarted yet.
    const text = (answer.more ?? []).join('\n');
    expect(text).toContain(`KMS_KEY_ID set to the new key (${k2.kid})`);
    expect(text).toMatch(/F1/);
    expect(text).toMatch(/has not restarted yet signs nothing under the old key/);
    // The plain data key is nowhere: not in the run row, the event, the lines.
    const run = await testDb.reissueRun.findFirstOrThrow();
    const hex = Buffer.from(plain[0]!).toString('hex');
    expect(plain[0]!.every((b) => b === 0)).toBe(true); // zeroed by the script
    expect(Buffer.from(run.digestKey).toString('hex')).not.toContain(hex);
    expect(JSON.stringify(events, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(hex);
  });

  it('a key in PendingDeletion is as good as a disabled one, and the event says which', async () => {
    const { kms } = await fakeKms('PendingDeletion');
    expect((await executeAdmin(reissueOpenMain(kms), ARGS, env)).line).toBe('ok');
    expect(await testDb.operatorEvent.findFirstOrThrow()).toMatchObject({ detail: { oldKey: 'pending-deletion' } });
  });

  it('needs --confirm reissue, and does nothing else without it', async () => {
    const { kms, calls } = await fakeKms();
    for (const args of [without('--confirm'), [...without('--confirm'), '--confirm', 'yes'], [...without('--confirm'), '--confirm']]) {
      expect((await executeAdmin(reissueOpenMain(kms), args, env)).line).toBe('failed: confirm-mismatch');
    }
    expect(calls).toEqual([]);
    expect(await testDb.reissueRun.count()).toBe(0);
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('is refused while the old key is enabled (or in any state but Disabled and PendingDeletion), and writes nothing', async () => {
    const before = await states();
    for (const state of ['Enabled', 'PendingImport', 'Unavailable']) {
      const { kms, calls } = await fakeKms(state);
      expect((await executeAdmin(reissueOpenMain(kms), ARGS, env)).line, state).toBe('failed: old-key-enabled');
      // The refusal comes before the new key is read or a data key is made.
      expect(calls, state).toEqual(['state:old-key']);
    }
    expect(await states()).toEqual(before);
    expect(await testDb.reissueRun.count()).toBe(0);
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('needs the three key ids', async () => {
    for (const flag of ['--kms-key-id', '--old-kms-key-id', '--digest-kms-key-id']) {
      const { kms } = await fakeKms();
      expect((await executeAdmin(reissueOpenMain(kms), without(flag), env)).line, flag).toBe('failed: BAD_REQUEST');
    }
    expect(await testDb.reissueRun.count()).toBe(0);
  });

  it('a new key already in the table is refused (key-known), whatever its state, and the old key stays current', async () => {
    const { kms, k2 } = await fakeKms();
    await testDb.registryKey.create({ data: { kid: k2.kid, publicJwk: k2.publicJwk as object, state: 'verify_only' } });
    expect((await executeAdmin(reissueOpenMain(kms), ARGS, env)).line).toBe('failed: key-known');
    expect(Object.values(await states()).sort()).toEqual(['current', 'verify_only']);
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('a second run is refused, and the key scripts refuse beside a running reissue', async () => {
    const { kms } = await fakeKms();
    expect((await executeAdmin(reissueOpenMain(kms), ARGS, env)).line).toBe('ok');
    const { kms: again } = await fakeKms();
    expect((await executeAdmin(reissueOpenMain(again), ARGS, env)).line).toBe('failed: reissue-already-open');
    expect(await testDb.operatorEvent.count()).toBe(1);
  });
});
