/**
 * The request id and the request line (U4). The id is made here, 16 random bytes as hex: a client's header is never
 * read. The line is written once, when the response closes, with the route's PATTERN (`req.route.path`), or
 * `unmatched` where no route matched: never `req.originalUrl`, which can carry a name or a query string.
 */
import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { logRequest } from '../lib/log.js';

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
    logRequest({
      requestId: res.locals.requestId as string,
      route: typeof path === 'string' ? path : 'unmatched',
      status: res.statusCode,
      code: resultCode(res),
      ms: Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10,
    });
  });
  next();
}
