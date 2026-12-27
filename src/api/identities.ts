/**
 * The identity routes (R8a, amalit-registry#13), all behind `requireServer`, each with its limit:
 *
 *  - `POST /v1/identities/suspend`   `{ id }`     → 200 `{ state }`; `NOT_PERMITTED`, `IDENTITY_UNKNOWN`  (60 an hour per server)
 *  - `POST /v1/identities/unsuspend` `{ id }`     → 200 `{ state }`; `IDENTITY_UNKNOWN`                   (the general signed limit)
 *  - `GET  /v1/identities/changes?since=<n>`      → 200 `{ changes?, last }`; `BAD_REQUEST`                (60 a minute per server)
 *  - `POST /v1/identities/suspended` `{ prefix }` → 200 `{ ids }`; `PREFIX_TOO_LONG`, `BAD_REQUEST`      (120 a minute per server)
 *
 * Every rule lives in the lib files; this file parses, opens the transaction and hands over the calling server from `res.locals`
 * (never a server id from a body). B2: ids and prefixes travel in `POST` bodies; `since` is the only query parameter in the API,
 * a feed position, parsed strictly. U4, U5: no id, no prefix and no query string in any log line (the request line holds the route
 * pattern); a refusal carries its code only.
 */
import { Router } from 'express';
import { z } from 'zod';
import type { SignedRoutes } from '../app.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import type { AuthenticatedServer } from '../lib/authenticateServer.js';
import { changesSince } from '../lib/changesSince.js';
import { RegistryError } from '../lib/errors.js';
import { liftSuspension } from '../lib/liftSuspension.js';
import { suspendedByPrefix } from '../lib/suspendedByPrefix.js';
import { suspendIdentity } from '../lib/suspendIdentity.js';
import { asyncRoute } from './respond.js';

const idBody = z.object({ id: z.string().regex(/^[0-9a-f]{32}$/) }).strict();
const prefixBody = z.object({ prefix: z.string() }).strict();
const SINCE = /^(0|[1-9][0-9]{0,14})$/;

/** The parsed body, or `BAD_REQUEST`: a zod failure carries no value out, only this code. */
function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new RegistryError('BAD_REQUEST');
  return result.data;
}

export function identityRoutes(deps: { db: PrismaClient }, signed: SignedRoutes): Router {
  const router = Router();
  const serverOf = (res: { locals: Record<string, unknown> }) => (res.locals.server as AuthenticatedServer).serverId;

  router.post('/v1/identities/suspend', signed.requireServer(signed.limits.suspend), asyncRoute(async (req, res) => {
    const { id } = parse(idBody, req.body);
    res.json(await deps.db.$transaction((tx) => suspendIdentity(tx, { identityId: id, serverId: serverOf(res) })));
  }));

  router.post('/v1/identities/unsuspend', signed.requireServer(), asyncRoute(async (req, res) => {
    const { id } = parse(idBody, req.body);
    res.json(await deps.db.$transaction((tx) => liftSuspension(tx, { identityId: id, serverId: serverOf(res) })));
  }));

  router.get('/v1/identities/changes', signed.requireServer(signed.limits.changes), asyncRoute(async (req, res) => {
    const keys = Object.keys(req.query);
    if (keys.some((k) => k !== 'since')) throw new RegistryError('BAD_REQUEST');
    const raw = req.query.since;
    if (keys.length > 0 && (typeof raw !== 'string' || !SINCE.test(raw))) throw new RegistryError('BAD_REQUEST');
    const since = typeof raw === 'string' ? Number(raw) : undefined;
    res.json(await deps.db.$transaction((tx) => changesSince(tx, { serverId: serverOf(res), ...(since === undefined ? {} : { since }) })));
  }));

  router.post('/v1/identities/suspended', signed.requireServer(signed.limits.suspended), asyncRoute(async (req, res) => {
    const { prefix } = parse(prefixBody, req.body);
    res.json(await suspendedByPrefix(deps.db, prefix));
  }));

  return router;
}
