/**
 * The routes a joined server uses to change its own signing key (R13), both behind `requireServer` and mounted by their full path:
 *
 *  - `POST /v1/server/keys`        `{ publicJwk: { kty: "OKP", crv: "Ed25519", x } }` → 200 `{ kid }`; `KEY_LIMIT_REACHED`, `BAD_REQUEST`.
 *  - `POST /v1/server/keys/retire` `{ kid }`                                          → 204; `LAST_ACTIVE_KEY`, `BAD_REQUEST`.
 *
 * Every rule lives in `addServerKey` and `retireServerKey` (R3b), under the server row's lock: the count of active keys, the last-key
 * rule and the re-check that the key which signed this request is still `active`. This file only parses, opens the transaction, hands
 * over `serverId` and `callerKid` from `res.locals.server` (never from the body: there is no server id in a body) and maps the result.
 * A server can touch only its own keys. No route here revokes a key: only the operator revokes. These are the server's own acts, so no
 * operator event is written.
 *
 * The JWK is strict: a member besides `kty`, `crv` and `x` is `BAD_REQUEST`, a private member `d` too; an optional `kid`, `alg` and
 * `use` are accepted and ignored (the `kid` is the registry's own RFC 7638 thumbprint). Adding is limited per server per day
 * (`LIMIT_KEYS_PER_DAY`): `addServerKey` counts the keys created for the server in the last 24 hours from the stored rows, under the
 * server's lock, so a restart or a second host does not clear it and a refused call uses no place. A retired key stays in the
 * directory for good and every server downloads it, so a server cannot be allowed to make the directory grow without bound.
 *
 * **Rotating, for a server (S1):** add the new key; fetch the directory until it shows the new key; switch the signer to it; wait
 * 5 minutes, the life of a link, before retiring the old key (a link signed with the old key just before the switch is otherwise
 * refused at check 1, because a retired key signs nothing new); then retire the old key. Retiring a key never removes it from the
 * directory: a retired key still verifies what it signed, so old hops and receipts stay valid.
 *
 * U4, U5: no log line holds a key, and a refusal carries its code only. A body of another shape is `BAD_REQUEST`.
 */
import { Router } from 'express';
import { z } from 'zod';
import type { SignedRoutes } from '../app.js';
import type { Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import type { AuthenticatedServer } from '../lib/authenticateServer.js';
import { addServerKey } from '../lib/addServerKey.js';
import { RegistryError } from '../lib/errors.js';
import { retireServerKey } from '../lib/retireServerKey.js';
import { asyncRoute } from './respond.js';

const addBody = z
  .object({
    publicJwk: z
      .object({
        kty: z.literal('OKP'),
        crv: z.literal('Ed25519'),
        // 32 bytes in base64url: the one length an Ed25519 key has, so the body-size cap is not the only bound.
        x: z.string().length(43),
        kid: z.string().optional(),
        alg: z.string().optional(),
        use: z.string().optional(),
      })
      .strict(),
  })
  .strict();
const retireBody = z.object({ kid: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();

/** The parsed body, or `BAD_REQUEST`: a zod failure carries no value out, only this code. */
function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new RegistryError('BAD_REQUEST');
  return result.data;
}

export function serverKeyRoutes(deps: { config: Config; db: PrismaClient }, signed: SignedRoutes): Router {
  const router = Router();

  router.post('/v1/server/keys', signed.requireServer(), asyncRoute(async (req, res) => {
    const { publicJwk } = parse(addBody, req.body);
    const server = res.locals.server as AuthenticatedServer;
    try {
      const { kid } = await deps.db.$transaction((tx) =>
        addServerKey(tx, {
          serverId: server.serverId,
          publicJwk: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x },
          callerKid: server.kid,
          maxPerDay: deps.config.limits.keysPerDay,
        }),
      );
      res.json({ kid });
    } catch (err) {
      if (err instanceof RegistryError && err.code === 'RATE_LIMITED') res.set('Retry-After', '86400');
      throw err;
    }
  }));

  router.post('/v1/server/keys/retire', signed.requireServer(), asyncRoute(async (req, res) => {
    const { kid } = parse(retireBody, req.body);
    const server = res.locals.server as AuthenticatedServer;
    await deps.db.$transaction((tx) => retireServerKey(tx, { serverId: server.serverId, kid, callerKid: server.kid }));
    res.status(204).end();
  }));

  return router;
}
