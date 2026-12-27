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
