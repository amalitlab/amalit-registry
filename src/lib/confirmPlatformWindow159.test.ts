/**
 * amalit-registry#159 (p3s of #158): the confirm of a platform name judges the flag again in the statement that writes, and a server that is no
 * longer `joined` at the confirm does not confirm one. The window between the flag read and the update is opened here by a db whose read of the
 * flag is followed at once by the operator's withdrawal.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { TEST_SIGNER_JWK } from '../test/app.js';
import { publicOf } from '../test/keys.js';
import { newClient, seedServer } from '../test/serverFixtures.js';
import { confirmName } from './confirmName.js';
import { RegistryError } from './errors.js';
import { IdentityPool } from './identityPool.js';
import { reserveName } from './reserveName.js';
import { createSoftwareSigner } from './signer.js';

void newClient;
afterAll(() => testDb.$disconnect());

const platform = { serverId: 'platform-server', kid: 'P'.repeat(43) };
const signerPromise = createSoftwareSigner(TEST_SIGNER_JWK);
const pool = new IdentityPool(testDb);

beforeEach(async () => {
  await resetDb();
  const signer = await signerPromise;
  await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: publicOf(TEST_SIGNER_JWK) as object, state: 'current' } });
  await seedServer(testDb, platform.serverId);
  await testDb.server.update({ where: { id: platform.serverId }, data: { canClaimPlatformRoots: true } });
});

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'none';
  } catch (err) {
    return err instanceof RegistryError ? err.code : 'other';
  }
};
const stateOf = async (name: string) => (await testDb.$queryRaw<{ state: string }[]>`SELECT state::text AS state FROM handles WHERE name = ${name}`)[0]?.state;

/** `testDb` with one change: right after the read of the server's flag, `afterFlagRead` runs (the operator acting in the window). */
function dbWithWindow(afterFlagRead: () => Promise<unknown>): typeof testDb {
  return new Proxy(testDb, {
    get(target, prop, receiver) {
      if (prop !== '$queryRaw') return Reflect.get(target, prop, receiver);
      return async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const rows = await target.$queryRaw(strings, ...values);
        if (strings.join('?').includes('can_claim_platform_roots AS ok')) await afterFlagRead();
        return rows;
      };
    },
  });
}
const confirmWith = async (db: typeof testDb, reservation: string) =>
  confirmName({ db, signer: await signerPromise, issuer: 'http://registry.test', pool, commitWindowSeconds: 900 }, { reservation, kind: 'org', caller: platform });

describe('the window between the flag read and the update', () => {
  it('a withdrawal that commits in it stops the confirm: the name stays reserved', async () => {
    const { reservation } = await reserveName(testDb, 'amalit.ai', 3600, true);
    const db = dbWithWindow(() => testDb.server.update({ where: { id: platform.serverId }, data: { canClaimPlatformRoots: false } }));
    expect(await codeOf(confirmWith(db, reservation))).toBe('RESERVATION_NOT_FOUND');
    expect(await stateOf('amalit.ai')).toBe('reserved');
  });

  it('a suspension that commits in it stops the confirm too: the update\'s own `joined` clause, with the flag still set', async () => {
    const { reservation } = await reserveName(testDb, 'amalit.ai', 3600, true);
    const db = dbWithWindow(() => testDb.$executeRaw`UPDATE servers SET state = 'suspended' WHERE id = ${platform.serverId}`);
    expect(await codeOf(confirmWith(db, reservation))).toBe('RESERVATION_NOT_FOUND');
    expect(await stateOf('amalit.ai')).toBe('reserved');
  });

  it('without a withdrawal the same confirm goes through (the guard refuses nothing it should not)', async () => {
    const { reservation } = await reserveName(testDb, 'amalit.ai', 3600, true);
    expect(await codeOf(confirmWith(dbWithWindow(async () => {}), reservation))).toBe('none');
    expect(await stateOf('amalit.ai')).toBe('pending');
  });

  it('an ordinary name is not held up by the guard, for a server that holds no flag', async () => {
    await seedServer(testDb, 'ordinary-server');
    const { reservation } = await reserveName(testDb, 'alice', 3600);
    const answer = await confirmName(
      { db: testDb, signer: await signerPromise, issuer: 'http://registry.test', pool, commitWindowSeconds: 900 },
      { reservation, kind: 'org', caller: { serverId: 'ordinary-server', kid: 'O'.repeat(43) } },
    );
    expect(answer.commitBy).toBeInstanceOf(Date);
    expect(await stateOf('alice')).toBe('pending');
  });
});

describe('a flagged server that is no longer joined', () => {
  it('a suspended server does not confirm a platform name, and the name stays reserved', async () => {
    const { reservation } = await reserveName(testDb, 'hadronmemory.com', 3600, true);
    await testDb.$executeRaw`UPDATE servers SET state = 'suspended' WHERE id = ${platform.serverId}`;
    expect(await codeOf(confirmWith(testDb, reservation))).toBe('NAME_TAKEN');
    expect(await stateOf('hadronmemory.com')).toBe('reserved');
  });
});
