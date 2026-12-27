/**
 * The request id and the request line (U4). The id is made here, 16 random bytes as hex: a client's header is never
 * read. The line is written once, when the response closes, with the route's PATTERN (`req.route.path`), or
 * `unmatched` where no route matched: never `req.originalUrl`, which can carry a name or a query string.
 *
 * From R4 the line also names the calling server (`res.locals.server`), but only on a route that matched, and never on
 * a request whose path is under `/v1/names/` or `/v1/receipts/`, in any case (U4, and the promise: the log does not
 * record which server reserved or renamed a name). A request no route matched never names one, whatever refused it.
 * The path is judged as received, not by `req.baseUrl`, which Express restores when an error leaves a mounted router
 * (PR #55, BLIND delta, LOCAL F5); the route field stays the pattern alone, never caller text.
 */
import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AuthenticatedServer } from '../lib/authenticateServer.js';
import { logRequest } from '../lib/log.js';

/**
 * The paths whose lines never name the server, in any case. Not anchored: a mount prefix in front of `/v1` (none
 * today) or any other text before it still matches, which errs toward naming no server (PR #55, BLIND delta 2).
 */
const NAME_PATHS = /\/+v1\/+(names|receipts)(\/|$)/i;

/**
 * The request's path, percent-decoded where it can be: no query string, and the path alone when the request target
 * is in absolute form (`POST http://host/v1/names/x`), which Express routes like the origin form (PR #55, BLIND delta 2).
 */
export function pathOf(originalUrl: string): string {
  let raw: string;
  try {
    raw = new URL(originalUrl, 'http://request.invalid').pathname;
  } catch {
    raw = originalUrl.split('?')[0] ?? '';
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** The server the line may name: a signed caller, on a matched route, outside the name and receipt paths. */
export function serverOfLine(route: string | undefined, originalUrl: string, server: AuthenticatedServer | undefined): string | undefined {
  if (route === undefined || server === undefined) return undefined;
  if (NAME_PATHS.test(route) || NAME_PATHS.test(pathOf(originalUrl))) return undefined;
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
    const route = typeof path === 'string' ? path : undefined;
    const server = serverOfLine(route, req.originalUrl, res.locals.server as AuthenticatedServer | undefined);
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
