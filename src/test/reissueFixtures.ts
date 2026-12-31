/**
 * Shared fixtures of the reissue tests (R14a, amalit-registry#21): joined servers `a` and `b`, each holding receipts made through reserve,
 * confirm and commit under key K1 (the test app's signer, the `current` registry key); a run opened with a second software key K2; and
 * forged receipts built with the test's own software key, as a thief who holds K1 would make them.
 */
import { createSoftwareSigner, type DigestSigner } from '../lib/signer.js';
import { commitName } from '../lib/commitName.js';
import { confirmName } from '../lib/confirmName.js';
import { IdentityPool } from '../lib/identityPool.js';
import { openReissue } from '../lib/openReissue.js';
import { presentForReissue, type PresentInput, type PresentResult } from '../lib/presentForReissue.js';
import { signReceipt } from '../lib/receipt.js';
import { reserveName } from '../lib/reserveName.js';
import { RegistryError } from '../lib/errors.js';
import { TEST_SIGNER_JWK, TEST_VAULT } from './app.js';
import { testDb } from './db.js';
import { newP256Jwk, publicOf } from './keys.js';
import { seedServer } from './serverFixtures.js';

export const ISSUER = 'http://registry.test';
export const holderKid = (server: string): string => (server === 'a' ? 'A' : 'B').repeat(43);

export const k1 = createSoftwareSigner(TEST_SIGNER_JWK);

/** The registry's key K1 as `current`, and servers `a` and `b` joined. */
export async function seedRegistry(servers: string[] = ['a', 'b']): Promise<void> {
  const signer = await k1;
  await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: publicOf(TEST_SIGNER_JWK) as object, state: 'current' } });
  for (const id of servers) await seedServer(testDb, id, 'joined');
}

/** An `active` name with a receipt under K1 held by `server`, through reserve, confirm, commit. `id` is the user's identity id. */
export async function makeReceipt(name: string, server: string, kind: 'user' | 'org' = 'user', signer?: DigestSigner): Promise<{ receipt: string; id?: string }> {
  const { reservation } = await reserveName(testDb, name, 3600);
  const confirmed = await confirmName(
    { db: testDb, signer: signer ?? (await k1), issuer: ISSUER, pool: new IdentityPool(testDb), commitWindowSeconds: 900 },
    { reservation, kind, caller: { serverId: server, kid: holderKid(server) } },
  );
  const { receipt } = await commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation });
  return { receipt, ...(confirmed.id === undefined ? {} : { id: confirmed.id }) };
}

/** A receipt the registry never issued, signed by `signer` (K1 by default: a thief who holds the exposed key). The name must exist `active` to be noted. */
export async function forgeReceipt(o: { name: string; server: string; sub?: string; kind?: 'user' | 'org'; signer?: DigestSigner; issuer?: string }): Promise<string> {
  const kind = o.kind ?? 'user';
  return signReceipt(o.signer ?? (await k1), o.issuer ?? ISSUER, {
    name: o.name,
    kind,
    ...(kind === 'user' ? { sub: o.sub ?? 'c'.repeat(32) } : {}),
    holder: { server: o.server, kid: holderKid(o.server) },
  });
}

export interface OpenedRun {
  oldKid: string;
  newKid: string;
  k2: DigestSigner;
  /** The data key's plain form, for a test that checks the database never holds it. */
  plaintext: Uint8Array;
  encrypted: Uint8Array;
}

/** `reissue-open` without the KMS: a second key K2 becomes `current`, K1 `reissue_only`, and the digest key is made with the test vault. */
export async function openRun(): Promise<OpenedRun> {
  const jwk = newP256Jwk();
  const k2 = await createSoftwareSigner(jwk);
  const made = await TEST_VAULT.generate({ run: k2.kid });
  const { oldKid } = await testDb.$transaction((tx) => openReissue(tx, { newKid: k2.kid, newPublicJwk: { ...publicOf(jwk) } as Record<string, unknown>, encryptedDigestKey: made.encrypted }));
  return { oldKid, newKid: k2.kid, k2, plaintext: made.plaintext, encrypted: made.encrypted };
}

export const present = (server: string, input: Omit<PresentInput, 'caller'> = {}, o: { max?: number } = {}): Promise<PresentResult> =>
  presentForReissue({ db: testDb, vault: TEST_VAULT, issuer: ISSUER, maxNotesPerServer: o.max ?? 10_000 }, { caller: { serverId: server }, ...input });

/** The code a promise is refused with, `'none'` when it is not, `'other'` for any other failure. */
export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'none';
  } catch (err) {
    return err instanceof RegistryError ? err.code : 'other';
  }
}

export const notes = () => testDb.reissueNote.findMany({ orderBy: [{ name: 'asc' }, { serverId: 'asc' }, { kind: 'asc' }] });
