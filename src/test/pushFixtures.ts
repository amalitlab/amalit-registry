/** Shared fixtures of the R8b push tests (amalit-registry#14). */
import type { PrismaClient } from '../generated/prisma/index.js';
import { ChangeTokens } from '../lib/changeTokens.js';
import { postChanges, type PushResult } from '../lib/postChanges.js';
import { createSoftwareSigner, type DigestSigner } from '../lib/signer.js';
import { newP256Jwk } from './keys.js';
import { seedIdentity } from './serverFixtures.js';
import { testDb } from './db.js';

export const ISS = 'https://registry.example';

export interface CountingSigner {
  signer: DigestSigner;
  signs(): number;
  /** Make every later signature throw (the KMS is down), or work again. */
  failing(on: boolean): void;
}

export async function countingSigner(): Promise<CountingSigner> {
  const inner = await createSoftwareSigner(newP256Jwk());
  let n = 0;
  let fail = false;
  return {
    signer: { ...inner, signDigest: (d) => { n++; if (fail) throw new Error('kms down'); return inner.signDigest(d); } },
    signs: () => n,
    failing: (on) => { fail = on; },
  };
}

/** `n` more changes in the feed, by SQL (the writer of the feed has its own tests): numbers continue from `last_seq`; returns the new `last_seq`. */
export async function addChanges(n: number, db: PrismaClient = testDb): Promise<number> {
  const id = await seedIdentity(db);
  const [{ last_seq }] = await db.$queryRaw<{ last_seq: bigint }[]>`SELECT last_seq FROM feed_state WHERE id = 1`;
  const from = Number(last_seq) + 1;
  await db.$executeRaw`INSERT INTO identity_changes (seq, identity_id, change) SELECT g, ${id}, CASE WHEN g % 2 = 1 THEN 'suspended'::identity_change_kind ELSE 'lifted'::identity_change_kind END FROM generate_series(${from}::int, ${from + n - 1}::int) g`;
  await db.$executeRaw`UPDATE feed_state SET last_seq = ${from + n - 1}::bigint WHERE id = 1`;
  // What the real writer sends at commit (`refreshIdentityState`): the wake of the push holder.
  await db.$executeRaw`SELECT pg_notify('amalit_changes', '')`;
  return from + n - 1;
}

export type Post = (url: string, tokens: string[]) => Promise<PushResult>;

/** The real post, to the fake servers on loopback, with a short timeout. */
export const devPost = (timeoutMs = 500): Post => (url, tokens) => postChanges(url, tokens, { allowPrivate: true, timeoutMs });

export async function tokensWith(counting: CountingSigner, db: PrismaClient = testDb, capacity?: number): Promise<ChangeTokens> {
  return new ChangeTokens({ db, signer: counting.signer, issuer: ISS, ...(capacity === undefined ? {} : { capacity }) });
}

export const serverRow = (id: string, db: PrismaClient = testDb) => db.server.findUniqueOrThrow({ where: { id } });
export const ackedOf = async (id: string) => Number((await serverRow(id)).pushAckedSeq);
