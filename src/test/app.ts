/** Test helper: the app as `src/index.ts` builds it, on the test database, with optional test-only routes. */
import type { Express, Router } from 'express';
import { buildApp } from '../app.js';
import { loadConfig, type Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { testDb } from './db.js';

export function testConfig(env: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ DATABASE_URL: process.env.DATABASE_URL, REGISTRY_PUBLIC_URL: 'http://registry.test', ...env });
}

export function testApp(
  opts: { env?: NodeJS.ProcessEnv; db?: PrismaClient; routes?: (router: Router) => void } = {},
): Express {
  return buildApp({ config: testConfig(opts.env), db: opts.db ?? testDb }, opts.routes);
}
