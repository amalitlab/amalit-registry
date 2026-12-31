/**
 * Shared fixtures of the rehome tests (R15, amalit-registry#23): joined servers `x` (the holder to be revoked), `b`, `c` and `d`, each with
 * one real Ed25519 key; people's names claimed on `x` through reserve, confirm, commit under the registry key K1; a link accepted on `b`
 * (the hop x -> b, built with `buildHop` and x's key); then x revoked, with times moved by SQL and the builders' `now`.
 */
import { buildHop } from '@amalit/registry-client';
import { presentForRehome, type RehomeAnswer, type RehomeInput } from '../lib/presentForRehome.js';
import { RegistryError } from '../lib/errors.js';
import { ISSUER, k1, makeReceipt } from './reissueFixtures.js';
import { testDb } from './db.js';
import { publicOf } from './keys.js';
import { TEST_SIGNER_JWK } from './app.js';
import { addSigningKey, type TestServer } from './signed.js';
import { seedServer } from './serverFixtures.js';

export { ISSUER };

export interface RehomeWorld {
  servers: Record<string, TestServer>;
}

/** K1 as the registry's `current` key, and joined servers with real keys. */
export async function seedRehomeWorld(ids: string[] = ['x', 'b', 'c', 'd']): Promise<RehomeWorld> {
  const signer = await k1;
  await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: publicOf(TEST_SIGNER_JWK) as object, state: 'current' } });
  const servers: Record<string, TestServer> = {};
  for (const id of ids) {
    await seedServer(testDb, id, 'joined');
    await testDb.serverKey.deleteMany({ where: { serverId: id } });
    servers[id] = await addSigningKey(id);
  }
  return { servers };
}

export const HOUR = 3600_000;

/** A hop `from` -> `to` for a receipt, made at `now` (default: an hour ago, so before a revocation that happens now). */
export async function hopOf(world: RehomeWorld, o: { from: string; to: string; sub: string; receipt: string; now?: Date; key?: TestServer }): Promise<string> {
  const key = o.key ?? world.servers[o.from]!;
  return buildHop({ issuer: o.from, kid: key.kid, privateKey: key.privateKey, audience: o.to, sub: o.sub, receipt: o.receipt, now: o.now ?? new Date(Date.now() - HOUR) });
}

/** A name claimed on `holder`, and the one hop `holder` -> `to`. */
export async function personOn(world: RehomeWorld, name: string, o: { holder?: string; to?: string; now?: Date } = {}): Promise<{ name: string; receipt: string; id: string; hops: string[] }> {
  const holder = o.holder ?? 'x';
  const { receipt, id } = await makeReceipt(name, holder);
  const hop = await hopOf(world, { from: holder, to: o.to ?? 'b', sub: id!, receipt, ...(o.now ? { now: o.now } : {}) });
  return { name, receipt, id: id!, hops: [hop] };
}

/** X revoked as `server-revoke` does it (the server and every key `revoked`, `revoked_at` the database's now). */
export async function revoke(id: string): Promise<void> {
  await testDb.$executeRaw`UPDATE servers SET state = 'revoked', revoked_at = now() WHERE id = ${id}`;
  await testDb.$executeRaw`UPDATE server_keys SET state = 'revoked', revoked_at = now() WHERE server_id = ${id}`;
}

export async function openRun(id = 'x'): Promise<void> {
  await testDb.rehomeRun.create({ data: { serverId: id } });
}

export const storedAgo = (ms = HOUR / 2): string => new Date(Date.now() - ms).toISOString();

export function rehome(world: RehomeWorld, caller: string, input: Omit<RehomeInput, 'caller'>): Promise<RehomeAnswer> {
  return k1.then((signer) => presentForRehome({ db: testDb, signer, issuer: ISSUER }, { caller: { serverId: caller, kid: world.servers[caller]!.kid }, ...input }));
}

export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'none';
  } catch (err) {
    return err instanceof RegistryError ? err.code : 'other';
  }
}
