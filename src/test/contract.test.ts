/**
 * The contract suite against the REAL registry (R9b, amalit-registry#16): `registryContract` from the shared package, run
 * through `RegistryClient` over HTTP to the registry's own app on the test database. The R9c fake runs the same suite.
 *
 * The target joins two servers, `a` (with `can_suspend`) and `b`, signs for them with real Ed25519 keys, and moves the
 * windows by SQL (`reservation_expires_at`), not by sleeping. The suite itself knows nothing of this file.
 */
import type { AddressInfo } from 'node:net';
import { afterAll } from 'vitest';
import { RegistryClient } from '../../packages/registry-client/src/client.js';
import { registryContract, type ContractTarget } from '../../packages/registry-client/src/contract/suite.js';
import type { RegistryKeyView } from '../../packages/registry-client/src/index.js';
import { testApp } from './app.js';
import { resetDb, testDb } from './db.js';
import { publicOf } from './keys.js';
import { TEST_SIGNER_JWK } from './app.js';
import { AUDIENCE, seedSigningServer, type TestServer } from './signed.js';

afterAll(() => testDb.$disconnect());

async function realRegistry(): Promise<ContractTarget> {
  await resetDb();
  const servers = new Map<string, TestServer>();
  for (const id of ['a', 'b', 'c', 'd']) servers.set(id, await seedSigningServer(id));
  await testDb.server.update({ where: { id: 'a' }, data: { canSuspend: true } });
  await testDb.server.update({ where: { id: 'c' }, data: { claimLimitPerDay: 2 } });
  const signer = publicOf(TEST_SIGNER_JWK);
  const { createSoftwareSigner } = await import('../lib/signer.js');
  const kid = (await createSoftwareSigner(TEST_SIGNER_JWK)).kid;
  await testDb.registryKey.create({ data: { kid, publicJwk: signer as object, state: 'current' } });

  const server = testApp().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The token names the registry by its public address (`aud`); the bytes go to the local port.
  const toLocal: typeof fetch = (input, init) => fetch(String(input).replace(AUDIENCE, origin), init);

  return {
    client(serverId, key) {
      const own = servers.get(serverId);
      if (!own) throw new Error(`no server ${serverId}`);
      return new RegistryClient({
        registryUrl: AUDIENCE, allowInsecureHttp: true, serverId, fetch: toLocal,
        key: key ?? { kid: own.kid, privateJwk: own.privateKey.export({ format: 'jwk' }) },
      });
    },
    async advance(seconds) {
      await testDb.$executeRaw`UPDATE handles SET reservation_expires_at = reservation_expires_at - make_interval(secs => ${seconds})`;
    },
    async registryKeys() {
      const rows = await testDb.registryKey.findMany({ orderBy: { kid: 'asc' } });
      return rows.map((r): RegistryKeyView => ({ kid: r.kid, publicJwk: r.publicJwk as RegistryKeyView['publicJwk'], state: r.state as RegistryKeyView['state'] }));
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

registryContract(realRegistry);
