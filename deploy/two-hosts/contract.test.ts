/**
 * The contract suite (R9b) against the registry behind the load balancer of the two-host test (R12, amalit-registry#20): the same cases
 * as `src/test/contract.test.ts`, over HTTP to `REGISTRY_URL` (the load balancer), with the servers seeded by SQL into the one database
 * (`CONTRACT_DATABASE_URL`). The cases move the reservation windows by SQL too, so both hosts see the same moved deadlines.
 */
import { afterAll } from 'vitest';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import { RegistryClient, generateServerKeyPair, type RegistryKeyView } from '../../packages/registry-client/src/index.js';
import { registryContract, type ContractTarget } from '../../packages/registry-client/src/contract/suite.js';

const registryUrl = process.env.REGISTRY_URL;
const databaseUrl = process.env.CONTRACT_DATABASE_URL;
if (!registryUrl || !databaseUrl) throw new Error('REGISTRY_URL and CONTRACT_DATABASE_URL are required (deploy/two-hosts/run.sh sets them)');
const db = new PrismaClient({ datasourceUrl: databaseUrl });
afterAll(() => db.$disconnect());

async function throughTheLoadBalancer(): Promise<ContractTarget> {
  const servers = new Map<string, { serverId: string; kid: string; privateJwk: Record<string, unknown> }>();
  // Four servers of this run: `a` may suspend, `c` has a claim limit of 2 a day (the suite's cases name them a, b, c, d).
  for (const id of ['a', 'b', 'c', 'd']) {
    const pair = await generateServerKeyPair();
    // The suite's cases name the servers a, b, c and d (the directory case expects a and b), so the ids are those letters.
    const server = id;
    await db.server.create({
      data: {
        id: server, displayName: `Contract ${id}`, baseUrl: `https://contract-${id}.example.test`, region: 'us', state: 'joined', listed: false,
        handlePrefix: `tmp-${id}x-`, pushUrl: `https://contract-${id}.example.test/push`, approvedAt: new Date(),
        canSuspend: id === 'a', ...(id === 'c' ? { claimLimitPerDay: 2 } : {}),
      },
    });
    await db.serverKey.create({ data: { kid: pair.kid, serverId: server, publicJwk: pair.publicJwk as object, state: 'active' } });
    servers.set(id, { serverId: server, kid: pair.kid, privateJwk: pair.privateJwk as Record<string, unknown> });
  }

  return {
    client(serverId, key) {
      const own = servers.get(serverId);
      if (!own) throw new Error(`no server ${serverId}`);
      return new RegistryClient({
        registryUrl: registryUrl!, allowInsecureHttp: true, serverId: own.serverId,
        key: key ?? { kid: own.kid, privateJwk: own.privateJwk as never },
      });
    },
    async advance(seconds) {
      await db.$executeRaw`UPDATE handles SET reservation_expires_at = reservation_expires_at - make_interval(secs => ${seconds})`;
    },
    async registryKeys() {
      const rows = await db.registryKey.findMany({ orderBy: { kid: 'asc' } });
      return rows.map((r): RegistryKeyView => ({ kid: r.kid, publicJwk: r.publicJwk as RegistryKeyView['publicJwk'], state: r.state as RegistryKeyView['state'] }));
    },
    async close() {
      // Nothing to stop: the registry is the compose stack's.
    },
  };
}

registryContract(throughTheLoadBalancer);
