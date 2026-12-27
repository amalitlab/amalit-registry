/**
 * `requireServer` (amalit-registry#7): the middleware in front of every signed route. In order: the failed-signature
 * limit (by client address), `authenticateServer`, the per-server limit on every signed call, then the route's own
 * limit if it has one. The caller is left in `res.locals.server` for the route and for the request line.
 *
 * Mount it on the route itself (`router.post(path, requireServer(), handler)`), never with `router.use`: the request
 * line names the calling server only when a route matched (src/api/requestLog.ts).
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { authenticateServer } from '../lib/authenticateServer.js';
import type { Clock } from '../lib/dbClock.js';
import { RegistryError } from '../lib/errors.js';
import type { RateLimits } from '../lib/rateLimits.js';

declare module 'http' {
  interface IncomingMessage {
    /** The body's bytes as the JSON parser read them (after any `Content-Encoding` was undone); unset when it read none. */
    rawBody?: Buffer;
  }
}

export type RequireServer = (routeLimit?: RequestHandler) => RequestHandler;

const NO_BODY = Buffer.alloc(0);

/** True when the request says it carries a body: a non-zero length, or a chunked one. */
function declaresBody(req: Request): boolean {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const length = req.headers['content-length'];
  return length !== undefined && length !== '0';
}

export function makeRequireServer(deps: { config: Config; db: PrismaClient; limits: RateLimits; clock?: Clock }): RequireServer {
  const authenticate = (req: Request, res: Response, next: NextFunction): void => {
    // A body the JSON parser did not read (another content type) cannot be checked against `bh`: refused, not taken
    // for an empty one (condition 3). It is no failed signature.
    if (req.rawBody === undefined && declaresBody(req)) return next(new RegistryError('BAD_REQUEST'));
    authenticateServer(
      deps.db,
      deps.config,
      { header: req.headers.authorization, method: req.method, originalUrl: req.originalUrl, rawBody: req.rawBody ?? NO_BODY },
      deps.clock,
    ).then(
      (server) => {
        res.locals.server = server;
        next();
      },
      async (err: unknown) => {
        // Only a refusal counts against the address: an internal failure (the database, say) is not the caller's
        // (condition 4).
        if (err instanceof RegistryError) await deps.limits.badSignature.count(req).catch(() => undefined);
        next(err);
      },
    );
  };
  return (routeLimit) => chain([deps.limits.badSignature.gate, authenticate, deps.limits.signed, ...(routeLimit ? [routeLimit] : [])]);
}

/** Runs `handlers` in turn as one middleware: the first that answers, or passes an error, ends it. */
function chain(handlers: RequestHandler[]): RequestHandler {
  return (req, res, next) => {
    let i = 0;
    const step = (err?: unknown): void => {
      if (err !== undefined) return next(err);
      const handler = handlers[i++];
      if (!handler) return next();
      try {
        handler(req, res, step);
      } catch (thrown) {
        next(thrown);
      }
    };
    step();
  };
}
