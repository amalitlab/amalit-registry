/**
 * The request id and the request line (U4). The id is made here, 16 random bytes as hex: a client's header is never
 * read. The line is written once, when the response closes, with the route's PATTERN (`req.route.path`), or
 * `unmatched` where no route matched: never `req.originalUrl`, which can carry a name or a query string.
 *
 * From R4 the line also names the calling server (`res.locals.server`), but only on a route that matched and is not a
 * name or receipt route (U4, and the promise: the log does not record which server reserved or renamed a name). A
 * request no route matched never names one, whatever refused it.
 */
import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AuthenticatedServer } from '../lib/authenticateServer.js';
import { logRequest } from '../lib/log.js';

/** The routes whose lines never name the server. */
const NAME_ROUTES = /^\/v1\/(names|receipts)(\/|$)/;

/** The server the line may name: a signed caller, on a matched route outside the name and receipt routes. */
export function serverOfLine(route: string | undefined, server: AuthenticatedServer | undefined): string | undefined {
  if (route === undefined || server === undefined || NAME_ROUTES.test(route)) return undefined;
  return server.serverId;
}

export function requestId(_req: Request, res: Response, next: NextFunction): void {
  res.locals.requestId = randomBytes(16).toString('hex');
  next();
}

/**
 * The line's code: the error code answered; `ABORTED` when the response never finished (the client went away first,
 * #26), a log-only code that no caller is ever answered; else `OK` or, for an unlabelled failure, `INTERNAL`.
 */
function resultCode(res: Response): string {
  if (typeof res.locals.code === 'string') return res.locals.code;
  if (!res.writableFinished) return 'ABORTED';
  return res.statusCode < 400 ? 'OK' : 'INTERNAL';
}

export function requestLog(req: Request, res: Response, next: NextFunction): void {
  const start = process.hrtime.bigint();
  res.once('close', () => {
    const path: unknown = (req.route as { path?: unknown } | undefined)?.path;
    // With the router's mount point, so a route under `app.use('/v1/names', router)` is judged by its whole pattern.
    const route = typeof path === 'string' ? `${req.baseUrl}${path}` : undefined;
    const server = serverOfLine(route, res.locals.server as AuthenticatedServer | undefined);
    logRequest({
      requestId: res.locals.requestId as string,
      route: route ?? 'unmatched',
      status: res.statusCode,
      code: resultCode(res),
      ms: Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10,
      ...(server !== undefined ? { server } : {}),
    });
  });
  next();
}
