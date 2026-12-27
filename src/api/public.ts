/**
 * The routes that need no credential: `GET /healthz`, `GET /v1/info`, `GET /v1/servers` and `GET /.well-known/jwks.json`, each under the
 * public rate limit (by client address).
 */
import { readFileSync } from 'node:fs';
import { Router } from 'express';
import type { Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { createDamagedRowLog } from '../lib/damagedRowLog.js';
import { listServers } from '../lib/listServers.js';
import { log } from '../lib/log.js';
import type { RateLimits } from '../lib/rateLimits.js';
import { publicP256Of } from '../lib/p256Jwk.js';
import { sendWithEtag } from './etag.js';
import { asyncRoute, sendError } from './respond.js';

const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/**
 * The damaged-row line is at most once a day per kid, far under the 14 days a log is kept (U4): a longer wait could let a
 * dropped `verify_only` key go unseen. 1,000 kids are remembered, and none is evicted (`damagedRowLog.ts`). Memory only.
 */
export const UNREADABLE_LOG_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UNREADABLE_LOG_CAP = 1000;
const noteUnreadable = createDamagedRowLog({ cap: UNREADABLE_LOG_CAP, intervalMs: UNREADABLE_LOG_INTERVAL_MS, emit: (line) => log.warn(line) });

/** @param deps.hostNow the host clock of the damaged-row log, injected by tests so they cover the interval that is really wired; `Date.now` by default. */
/** How long this process keeps the `prefix_length` it read for `GET /v1/info`. */
const PREFIX_LENGTH_CACHE_MS = 60_000;

export function publicRoutes(deps: { config: Config; db: PrismaClient; limits: RateLimits; hostNow?: () => number }): Router {
  const router = Router();
  const now = deps.hostNow ?? Date.now;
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

  // `prefix_length` (R8a): read from `feed_state`, kept in the process for up to 60 seconds. It only grows (the daily job), and a server
  // that holds an older value still asks a valid, shorter prefix.
  let prefixLength: { value: number; at: number } | null = null;
  router.get('/v1/info', limited, asyncRoute(async (_req, res) => {
    const at = now();
    if (prefixLength === null || at - prefixLength.at >= PREFIX_LENGTH_CACHE_MS || at < prefixLength.at) {
      const [row] = await deps.db.$queryRaw<{ prefix_length: number }[]>`SELECT prefix_length FROM feed_state WHERE id = 1`;
      prefixLength = { value: row?.prefix_length ?? 0, at };
    }
    res.json({
      name: 'amalit-registry',
      version: VERSION,
      apiVersions: ['v1'],
      prefixLength: prefixLength.value,
      promise: deps.config.promiseUrl,
    });
  }));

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
        // A damaged row is left out, and seen: a line with no kid and no key (U4, U5), bounded so that a public route
        // cannot fill the log. The boot check refuses one that is `current`.
        noteUnreadable(row.kid, now());
        return [];
      }
      return [{ ...jwk, kid: row.kid, alg: 'ES256', use: 'sig' }];
    });
    res.set('Cache-Control', 'public, max-age=300').json({ keys });
  }));

  // The public server list the apps' picker reads (R7). Readable from any origin: the header is set BEFORE the limiter, so the
  // 429 carries it too, and Express keeps it on the 304. Proxies may cache it 5 minutes (U8). A strong ETag, 304 on a match.
  router.get(
    '/v1/servers',
    (_req, res, next) => {
      res.set('Access-Control-Allow-Origin', '*');
      next();
    },
    limited,
    asyncRoute(async (_req, res) => {
      res.set('Cache-Control', 'public, max-age=300');
      sendWithEtag(res, await listServers(deps.db));
    }),
  );

  return router;
}
