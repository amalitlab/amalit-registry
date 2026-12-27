/** R8b (amalit-registry#14): the registry signs a change once, however many servers get it, and not again after a takeover (Ruth's P3, B7). */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { verifyChange } from '../../packages/registry-client/src/index.js';
import { resetDb, testDb } from '../test/db.js';
import { newP256Jwk } from '../test/keys.js';
import { seedIdentity } from '../test/serverFixtures.js';
import { ChangeTokens } from './changeTokens.js';
import { createSoftwareSigner, type DigestSigner } from './signer.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const ISS = 'https://registry.example';
async function counting(fail = false): Promise<{ signer: DigestSigner; signs: () => number }> {
  const inner = await createSoftwareSigner(newP256Jwk());
  let n = 0;
  return { signer: { ...inner, signDigest: (d) => { n++; if (fail) throw new Error('kms down'); return inner.signDigest(d); } }, signs: () => n };
}
/** `n` changes in the feed, as rows (by SQL, as the other feed tests do). */
async function feedOf(n: number): Promise<{ seq: number; id: string; change: 'suspended' }[]> {
  const id = await seedIdentity(testDb);
  await testDb.$executeRaw`INSERT INTO identity_changes (seq, identity_id, change) SELECT g, ${id}, 'suspended'::identity_change_kind FROM generate_series(1, ${n}::int) g`;
  await testDb.$executeRaw`UPDATE feed_state SET last_seq = ${n}::bigint WHERE id = 1`;
  return Array.from({ length: n }, (_v, i) => ({ seq: i + 1, id, change: 'suspended' as const }));
}
const stored = async () => Number((await testDb.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM change_tokens`)[0]!.n);

describe('ChangeTokens', () => {
  it('signs a change the first time and keeps the token: asking again signs nothing', async () => {
    const [c] = await feedOf(1);
    const { signer, signs } = await counting();
    const tokens = new ChangeTokens({ db: testDb, signer, issuer: ISS });
    const a = await tokens.get(c!);
    const b = await tokens.get(c!);
    expect(b).toBe(a);
    expect(signs()).toBe(1);
    const keys = [{ kid: signer.kid, publicJwk: signer.publicJwk, state: 'current' as const }];
    expect(await verifyChange(a, keys, { issuer: ISS })).toEqual({ seq: 1, id: c!.id, change: 'suspended' });
  });

  it('one signature per change however many ask at once', async () => {
    const [c] = await feedOf(1);
    const { signer, signs } = await counting();
    const tokens = new ChangeTokens({ db: testDb, signer, issuer: ISS });
    const got = await Promise.all([tokens.get(c!), tokens.get(c!), tokens.get(c!)]);
    expect(new Set(got).size).toBe(1);
    expect(signs()).toBe(1);
  });

  it('the token is stored beside the change, so a new host (a takeover) signs nothing for it', async () => {
    const cs = await feedOf(3);
    const first = await counting();
    const a = new ChangeTokens({ db: testDb, signer: first.signer, issuer: ISS });
    const issued = await Promise.all(cs.map((c) => a.get(c)));
    expect(first.signs()).toBe(3);
    expect(await stored()).toBe(3);
    const second = await counting();
    const b = new ChangeTokens({ db: testDb, signer: second.signer, issuer: ISS });
    expect(await Promise.all(cs.map((c) => b.get(c)))).toEqual(issued);
    expect(second.signs()).toBe(0);
  });

  it('a change older than the memory cache is read from the table, not signed again', async () => {
    const cs = await feedOf(5);
    const { signer, signs } = await counting();
    const tokens = new ChangeTokens({ db: testDb, signer, issuer: ISS, capacity: 2 });
    for (const c of cs) await tokens.get(c);
    expect(signs()).toBe(5);
    for (const c of cs) await tokens.get(c);
    expect(signs()).toBe(5);
  });

  it('two hosts that sign the same change at once end with one stored token, and both return it', async () => {
    const [c] = await feedOf(1);
    const x = await counting();
    const y = await counting();
    const a = new ChangeTokens({ db: testDb, signer: x.signer, issuer: ISS });
    const b = new ChangeTokens({ db: testDb, signer: y.signer, issuer: ISS });
    const [ta, tb] = await Promise.all([a.get(c!), b.get(c!)]);
    expect(ta).toBe(tb);
    expect(await stored()).toBe(1);
  });

  it('a signer that throws stores nothing, caches nothing, and the next ask signs again', async () => {
    const [c] = await feedOf(1);
    const bad = await counting(true);
    const failing = new ChangeTokens({ db: testDb, signer: bad.signer, issuer: ISS });
    await expect(failing.get(c!)).rejects.toThrow('kms down');
    await expect(failing.get(c!)).rejects.toThrow('kms down');
    expect(bad.signs()).toBe(2);
    expect(await stored()).toBe(0);
    const good = await counting();
    const ok = new ChangeTokens({ db: testDb, signer: good.signer, issuer: ISS });
    expect(typeof (await ok.get(c!))).toBe('string');
  });

  it('the table refuses a token for a change that is not in the feed, and a second token for one', async () => {
    const [c] = await feedOf(1);
    await expect(testDb.$executeRaw`INSERT INTO change_tokens (seq, token) VALUES (99, 'x')`).rejects.toThrow(/change_tokens_seq_fkey/);
    await testDb.$executeRaw`INSERT INTO change_tokens (seq, token) VALUES (${c!.seq}, 'x')`;
    await expect(testDb.$executeRaw`INSERT INTO change_tokens (seq, token) VALUES (${c!.seq}, 'y')`).rejects.toThrow(/change_tokens_pkey|Unique constraint|duplicate key/);
  });
});
