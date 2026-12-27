/**
 * The name routes (R5a), all behind `requireServer` and mounted at the root by their FULL path, never on a router mounted at
 * `/v1/names`: the request line names no calling server under that path (src/api/requestLog.ts), and a target such as
 * `//v1/names/x` must match no route at all.
 *
 *  - `POST /v1/names/check`   `{ names: [1..100] }`        → 200 `{ results }`, in the order asked.
 *  - `POST /v1/names/reserve` `{ name }`                   → 200 `{ reservation, expiresAt }`; `NAME_INVALID`, `NAME_TAKEN`, `CLAIM_LIMIT_REACHED`.
 *  - `POST /v1/names/release` `{ reservation }`            → 204, also for a token that matches no row.
 *
 * B2: no route takes a name, an id or a prefix in its path or its query string; names travel in POST bodies. U4: no log line holds a
 * name, a token or a hash of either. U5: an error carries a code, never a value. A body of another shape is `BAD_REQUEST`.
 */
import { Router } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { assertClaimAllowed, type ClaimCounter } from '../lib/claimCounter.js';
import { checkNames } from '../lib/checkNames.js';
import { RegistryError } from '../lib/errors.js';
import { releaseReservation, RESERVATION_TOKEN } from '../lib/releaseReservation.js';
import { reserveName } from '../lib/reserveName.js';
import type { AuthenticatedServer } from '../lib/authenticateServer.js';
import type { RateLimits } from '../lib/rateLimits.js';
import type { RequireServer } from './signed.js';
import { asyncRoute } from './respond.js';

const checkBody = z.object({ names: z.array(z.string()).min(1).max(100) }).strict();
const reserveBody = z.object({ name: z.string() }).strict();
const releaseBody = z.object({ reservation: z.string().regex(RESERVATION_TOKEN) }).strict();

/** The parsed body, or `BAD_REQUEST`: the issue's zod failure carries no value out, only this code. */
function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new RegistryError('BAD_REQUEST');
  return result.data;
}

export function nameRoutes(deps: {
  config: Config;
  db: PrismaClient;
  limits: RateLimits;
  claimCounter: ClaimCounter;
  requireServer: RequireServer;
}): Router {
  const router = Router();

  router.post('/v1/names/check', deps.requireServer(deps.limits.check), asyncRoute(async (req, res) => {
    const { names } = parse(checkBody, req.body);
    res.json({ results: await checkNames(deps.db, names) });
  }));

  router.post('/v1/names/reserve', deps.requireServer(deps.limits.reserve), asyncRoute(async (req, res) => {
    const { name } = parse(reserveBody, req.body);
    // The day's claim limit first (R4): a server over it is told so before any name is looked at.
    assertClaimAllowed(deps.claimCounter, res.locals.server as AuthenticatedServer);
    const { reservation, expiresAt } = await reserveName(deps.db, name, deps.config.reservationTtlSeconds);
    // The token is a secret that is shown once: nothing may keep a copy of this answer.
    res.set('Cache-Control', 'no-store').json({ reservation, expiresAt: expiresAt.toISOString() });
  }));

  router.post('/v1/names/release', deps.requireServer(), asyncRoute(async (req, res) => {
    const { reservation } = parse(releaseBody, req.body);
    await releaseReservation(deps.db, reservation);
    res.status(204).end();
  }));

  return router;
}
