/** The routes that need no credential: `GET /healthz` and `GET /v1/info`. */
import { readFileSync } from 'node:fs';
import { Router } from 'express';
import type { Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { asyncRoute, sendError } from './respond.js';

const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export function publicRoutes(deps: { config: Config; db: PrismaClient }): Router {
  const router = Router();

  // A probe: a database that does not answer is its 503 and its request line, not an error report on every probe.
  router.get('/healthz', asyncRoute(async (_req, res) => {
    try {
      await deps.db.$queryRaw`SELECT 1`;
    } catch {
      return sendError(res, 'INTERNAL', 503);
    }
    res.json({ status: 'ok' });
  }));

  router.get('/v1/info', (_req, res) => {
    res.json({
      name: 'amalit-registry',
      version: VERSION,
      apiVersions: ['v1'],
      // R8a reads it from the database.
      prefixLength: 0,
      promise: deps.config.promiseUrl,
    });
  });

  return router;
}
