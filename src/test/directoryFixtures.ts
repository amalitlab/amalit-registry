/**
 * The fixture of R7's acceptance tests: eight servers, one listed and one unlisted in each of the four states, each with an
 * `active` and a `retired` key; one more `joined` server with a `revoked` key; registry keys in `current`, `verify_only`,
 * `reissue_only` and `revoked`. Rows are written by SQL, not by the operations under test.
 */
import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '../generated/prisma/index.js';
import { generateServerKeyPair } from '../../packages/registry-client/src/index.js';
import { testDb } from './db.js';
import { newP256Jwk, publicOf } from './keys.js';
import { seedServer, type ServerStateName } from './serverFixtures.js';

export const STATES: readonly ServerStateName[] = ['pending', 'joined', 'suspended', 'revoked'];

export interface Fixture {
  /** server id -> its keys, as written. */
  keys: Map<string, { kid: string; state: string; x: string }[]>;
  registryKids: Record<string, string>;
}

async function addKey(db: PrismaClient, serverId: string, state: 'active' | 'retired' | 'revoked', into: Fixture['keys']): Promise<void> {
  const pair = await generateServerKeyPair();
  await db.serverKey.create({ data: { kid: pair.kid, serverId, publicJwk: pair.publicJwk as object, state } });
  into.set(serverId, [...(into.get(serverId) ?? []), { kid: pair.kid, state, x: pair.publicJwk.x! }]);
}

export async function seedDirectoryFixture(db: PrismaClient = testDb): Promise<Fixture> {
  const keys: Fixture['keys'] = new Map();
  for (const state of STATES) {
    for (const listed of [true, false]) {
      const id = `${state}-${listed ? 'l' : 'u'}`;
      await seedServer(db, id, state, { listed, prefix: `${state.slice(0, 3)}${listed ? 'l' : 'u'}` });
      await db.serverKey.deleteMany({ where: { serverId: id } });
      // Names are set so that the display-name order differs from the id order.
      await db.server.update({ where: { id }, data: { displayName: `${listed ? 'B' : 'A'} ${state}`, note: `note of ${id}`, claimLimitPerDay: 7, pushAckedSeq: 9 } });
      await addKey(db, id, state === 'revoked' ? 'revoked' : 'active', keys);
      await addKey(db, id, 'retired', keys);
    }
  }
  await seedServer(db, 'extra', 'joined', { listed: false });
  await db.serverKey.deleteMany({ where: { serverId: 'extra' } });
  await addKey(db, 'extra', 'revoked', keys);

  // The damaged-row log remembers a kid for a day, in the process (src/lib/damagedRowLog.ts). A kid shared by two cases would let
  // the first one use up the day's line for the second, whatever order they run in (#96): every call gets its own kids, one nonce.
  const nonce = randomBytes(4).toString('hex');
  const registryKids: Record<string, string> = {};
  for (const state of ['current', 'verify_only', 'reissue_only', 'revoked'] as const) {
    const jwk = publicOf(newP256Jwk());
    const kid = `rk-${state}-${nonce}`;
    await db.registryKey.create({ data: { kid, publicJwk: jwk as object, state } });
    registryKids[state] = kid;
  }
  return { keys, registryKids };
}
