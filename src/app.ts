/**
 * The registry's HTTP app. Middleware in this order: the request id, the request line, the JSON body parser (which
 * keeps the bytes it read as `req.rawBody`, for the signed requests' `bh`), the routes, the 404 handler, the error
 * handler (last, so nothing reaches Express's default handler).
 *
 * Each app has its own rate limits, counted in memory: one app is one host (plan A10).
 */
import express, { Router, type Express } from 'express';
import { identityRoutes } from './api/identities.js';
import { serverKeyRoutes } from './api/serverKeys.js';
import { directoryRoutes } from './api/directory.js';
import { errorHandler, notFound } from './api/errorHandler.js';
import { nameRoutes } from './api/names.js';
import { receiptRoutes } from './api/receipts.js';
import { publicRoutes } from './api/public.js';
import { requestId, requestLog } from './api/requestLog.js';
import { makeRequireServer, type RequireServer } from './api/signed.js';
import type { Config } from './config.js';
import type { PrismaClient } from './generated/prisma/index.js';
import type { ClaimCounter } from './lib/claimCounter.js';
import type { Clock } from './lib/dbClock.js';
import type { DigestKeyVault } from './lib/digestKey.js';
import type { IdentityPool } from './lib/identityPool.js';
import { createRateLimits, type RateLimits } from './lib/rateLimits.js';
import type { DigestSigner } from './lib/signer.js';

/** What a route module needs to mount signed routes. */
export interface SignedRoutes {
  requireServer: RequireServer;
  limits: RateLimits;
}

/**
 * @param deps.claimCounter this host's claim counter: the one `src/index.ts` makes and flushes, which the reserve route reads for the
 *   day's claim limit. It is required, so that a second counter cannot be made by mistake.
 * @param deps.signer the registry's receipt signer (R5b): the confirm signs with it. A promise is accepted, for tests that make it once.
 * @param deps.identityPool this host's pool of identity ids (R5b), made at boot (`startIdentities`).
 * @param deps.vault the digest key's vault (R14a): the reissue route decrypts the run's data key with it, per request.
 * @param deps.clock for tests only: the database clock `authenticateServer` reads (default: the cached `now()`).
 * @param deps.hostNow for tests only: the host clock the damaged-row log of `jwks.json` reads (default: `Date.now`; a log interval is not a window, B12).
 * @param testRoutes for tests only: routes mounted after the registry's own and before the 404 handler, so they run
 *   through the same request line and error handler; given the app's `requireServer` for signed test routes.
 */
export function buildApp(
  deps: {
    config: Config;
    db: PrismaClient;
    claimCounter: ClaimCounter;
    signer: DigestSigner | Promise<DigestSigner>;
    identityPool: Pick<IdentityPool, 'take'>;
    /** The vault of the reissue notes' digest key (R14a). */
    vault: DigestKeyVault;
    clock?: Clock;
    hostNow?: () => number;
  },
  testRoutes?: (router: Router, signed: SignedRoutes) => void,
): Express {
  const app = express();
  app.disable('x-powered-by');
  // `req.ip` is the address that many proxies in front of this one saw (R12 sets it behind a proxy).
  app.set('trust proxy', deps.config.trustProxyHops);
  const limits = createRateLimits(deps.config.limits);
  const signed: SignedRoutes = { requireServer: makeRequireServer({ ...deps, limits }), limits };
  app.use(requestId);
  app.use(requestLog);
  app.use(
    express.json({
      limit: '256kb',
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  // Mounted at the root, so `req.route.path` is the whole pattern (`/v1/info`).
  app.use(publicRoutes({ ...deps, limits }));
  // The name routes, each mounted by its full path (src/api/names.ts).
  app.use(nameRoutes({ ...deps, limits, requireServer: signed.requireServer }));
  app.use(receiptRoutes({ ...deps, limits, requireServer: signed.requireServer }));
  app.use(directoryRoutes(deps, signed));
  app.use(serverKeyRoutes(deps, signed));
  app.use(identityRoutes(deps, signed));
  if (testRoutes) {
    const router = Router();
    testRoutes(router, signed);
    app.use(router);
  }
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
