/** Test helpers for the server operations (R3a): public Ed25519 keys, servers in any state, identities and suspensions by SQL. */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { PrismaClient } from '../generated/prisma/index.js';
import { testDb } from './db.js';

export interface PublicJwk {
  kty: string;
  crv: string;
  x: string;
  d?: string;
}

/** A fresh Ed25519 public JWK (the private half is thrown away). */
export function newPublicJwk(): PublicJwk {
  const { publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  return { kty: String(jwk.kty), crv: String(jwk.crv), x: String(jwk.x) };
}

export const addInput = (over: Record<string, unknown> = {}) => ({
  id: 'eu',
  displayName: 'Amalit EU',
  baseUrl: 'https://eu.example.test',
  region: 'eu',
  prefixCode: 'eu',
  publicJwk: newPublicJwk(),
  pushUrl: 'https://eu.example.test/registry/changes',
  ...over,
});

export type ServerStateName = 'pending' | 'joined' | 'suspended' | 'revoked';

/** Inserts a server straight into `state` (SQL, not the operation under test), with one active key. Returns its id. */
export async function seedServer(
  db: PrismaClient,
  id: string,
  state: ServerStateName = 'joined',
  over: { prefix?: string; pushUrl?: string | null; listed?: boolean } = {},
): Promise<string> {
  const prefix = over.prefix ?? id.replace(/[^a-z0-9]/g, '').slice(0, 8).padEnd(2, 'x');
  await db.server.create({
    data: {
      id,
      displayName: `Server ${id}`,
      baseUrl: `https://${id}.example.test`,
      region: 'eu',
      state,
      listed: over.listed ?? false,
      handlePrefix: `tmp-${prefix}-`,
      pushUrl: over.pushUrl === undefined ? `https://${id}.example.test/push` : over.pushUrl,
      approvedAt: state === 'pending' ? null : new Date(),
      revokedAt: state === 'revoked' ? new Date() : null,
    },
  });
  await db.serverKey.create({
    data: { kid: `kid-${id}-${randomBytes(4).toString('hex')}`, serverId: id, publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x' }, state: state === 'revoked' ? 'revoked' : 'active' },
  });
  return id;
}

/** An identity row with a fresh 32-hex id (the shape chk_identities_id wants). */
export async function seedIdentity(db: PrismaClient): Promise<string> {
  const id = randomBytes(16).toString('hex');
  await db.identity.create({ data: { id } });
  return id;
}

/** An open suspension that `serverId` set on `identityId`: a row only. The state is NOT refreshed (that is the operation's job). */
export async function seedSuspension(db: PrismaClient, identityId: string, serverId: string): Promise<void> {
  await db.identitySuspension.create({ data: { identityId, serverId } });
}

export async function seedBlock(db: PrismaClient, identityId: string, kind: 'suspended' | 'deleted'): Promise<void> {
  await db.operatorBlock.create({ data: { identityId, kind } });
}

/** A separate client = a separate connection, for the tests that need real parallel transactions. */
export function newClient(): PrismaClient {
  return new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
}

export const stateOf = async (id: string): Promise<string> => (await testDb.identity.findUniqueOrThrow({ where: { id } })).state;
export const feed = async () => ({
  lastSeq: Number((await testDb.feedState.findUniqueOrThrow({ where: { id: 1 } })).lastSeq),
  changes: (await testDb.identityChange.findMany({ orderBy: { seq: 'asc' } })).map((c) => ({ seq: Number(c.seq), change: c.change })),
});

/** Waits until some backend of this database waits for a lock (a transaction is blocked behind another). */
export async function waitForLockWait(db: PrismaClient, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (n > 0n) return;
    if (Date.now() > end) throw new Error('no backend is waiting for a lock');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** True when the feed_state row's lock is free right now (a NOWAIT probe on its own connection). */
export async function feedLockIsFree(): Promise<boolean> {
  const probe = newClient();
  try {
    return await probe.$transaction((t) => t.$queryRaw`SELECT last_seq FROM feed_state WHERE id = 1 FOR UPDATE NOWAIT`).then(() => true, () => false);
  } finally {
    await probe.$disconnect();
  }
}

/** Holds the row lock of `identityId` in another connection until `release()`; resolves once the lock is held. */
export async function holdIdentityRow(identityId: string): Promise<{ release: () => void; done: Promise<unknown> }> {
  const c = newClient();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const heldP = new Promise<void>((r) => { held = r; });
  const done = c
    .$transaction(async (t) => { await t.$queryRaw`SELECT id FROM identities WHERE id = ${identityId} FOR UPDATE`; held(); await gate; }, { timeout: 60_000 })
    .finally(() => c.$disconnect());
  await heldP;
  return { release, done };
}
