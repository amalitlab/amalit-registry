/**
 * The routes that need no credential: `GET /healthz`, `GET /v1/info` and `GET /.well-known/jwks.json`, each under the
 * public rate limit (by client address).
 */
import { readFileSync } from 'node:fs';
import { Router } from 'express';
import type { Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { log } from '../lib/log.js';
import type { RateLimits } from '../lib/rateLimits.js';
import { publicP256Of } from '../lib/p256Jwk.js';
import { asyncRoute, sendError } from './respond.js';

const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** The kids of the damaged rows already logged (memory only, never written out), and the most it holds. */
const unreadableLogged = new Set<string>();
const MAX_UNREADABLE_LOGGED = 1000;

export function publicRoutes(deps: { config: Config; db: PrismaClient; limits: RateLimits }): Router {
  const router = Router();
  // Each route's first handler, so a refusal is logged with the route's pattern.
  const limited = deps.limits.public;

  // A probe: a database that does not answer is its 503 and its request line, not an error report on every probe.
  router.get('/healthz', limited, asyncRoute(async (_req, res) => {
    try {
      await deps.db.$queryRaw`SELECT 1`;
    } catch {
      return sendError(res, 'INTERNAL', 503);
    }
    res.json({ status: 'ok' });
  }));

  router.get('/v1/info', limited, (_req, res) => {
    res.json({
      name: 'amalit-registry',
      version: VERSION,
      apiVersions: ['v1'],
      // R8a reads it from the database.
      prefixLength: 0,
      promise: deps.config.promiseUrl,
    });
  });

  // The registry's public keys (#4), WITHOUT their states: servers take keys and states from the directory (R7).
  // Only `current` and `verify_only` keys (settled at the gate of #4): a `reissue_only` key is treated as exposed, and
  // a route without states cannot say so; a `revoked` one is out too. Each key is rebuilt from its four public members,
  // so nothing else a row might hold is ever served.
  router.get('/.well-known/jwks.json', limited, asyncRoute(async (_req, res) => {
    const rows = await deps.db.registryKey.findMany({
      where: { state: { in: ['current', 'verify_only'] } },
      orderBy: [{ createdAt: 'asc' }, { kid: 'asc' }],
    });
    const keys = rows.flatMap((row) => {
      const jwk = publicP256Of(row.publicJwk);
      if (!jwk) {
        // A damaged row is left out, and seen: one line with no kid and no key (U4, U5), once per row per process, so a
        // public route cannot fill the log. The kid is kept in memory only. The boot check refuses one that is `current`.
        if (!unreadableLogged.has(row.kid) && unreadableLogged.size < MAX_UNREADABLE_LOGGED) {
          unreadableLogged.add(row.kid);
          log.warn('jwks.row_unreadable');
        }
        return [];
      }
      return [{ ...jwk, kid: row.kid, alg: 'ES256', use: 'sig' }];
    });
    res.set('Cache-Control', 'public, max-age=300').json({ keys });
  }));

  return router;
}
