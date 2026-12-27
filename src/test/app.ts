/** Test helper: the app as `src/index.ts` builds it, on the test database, with optional test-only routes. */
import type { Express, Router } from 'express';
import { buildApp, type SignedRoutes } from '../app.js';
import { loadConfig, type Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { ClaimCounter } from '../lib/claimCounter.js';
import { IdentityPool } from '../lib/identityPool.js';
import { createSoftwareSigner, type DigestSigner } from '../lib/signer.js';
import type { Clock } from '../lib/dbClock.js';
import { testDb } from './db.js';
import { newP256Jwk } from './keys.js';

/** The software signer's key of the test app; a test that checks the boot puts its public half in the table. */
export const TEST_SIGNER_JWK = newP256Jwk();

/** The registry's receipt signer of the test app, made once. */
const testSigner = createSoftwareSigner(TEST_SIGNER_JWK);

export function testConfig(env: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({
    DATABASE_URL: process.env.DATABASE_URL,
    REGISTRY_PUBLIC_URL: 'http://registry.test',
    NODE_ENV: 'test',
    SIGNER: 'software',
    SOFTWARE_SIGNER_JWK: JSON.stringify(TEST_SIGNER_JWK),
    ...env,
  });
}

export function testApp(
  opts: {
    env?: NodeJS.ProcessEnv;
    db?: PrismaClient;
    clock?: Clock;
    hostNow?: () => number;
    claimCounter?: ClaimCounter;
    signer?: DigestSigner | Promise<DigestSigner>;
    /** Default: a pool of its own on the app's database, as another host would have. */
    identityPool?: Pick<IdentityPool, 'take'>;
    routes?: (router: Router, signed: SignedRoutes) => void;
  } = {},
): Express {
  return buildApp(
    {
      config: testConfig(opts.env),
      db: opts.db ?? testDb,
      claimCounter: opts.claimCounter ?? new ClaimCounter(),
      signer: opts.signer ?? testSigner,
      identityPool: opts.identityPool ?? new IdentityPool(opts.db ?? testDb),
      clock: opts.clock,
      hostNow: opts.hostNow,
    },
    opts.routes,
  );
}
