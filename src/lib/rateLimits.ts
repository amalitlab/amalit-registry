/**
 * The rate limits (plan A10, D-2026-12-25-009 as amended), built on `express-rate-limit` and counted in memory on each
 * host: a ceiling is its number times the hosts. There is no shared store, on purpose.
 *
 * Each limit answers 429 `RATE_LIMITED` with a fixed `Retry-After`: `60` for a per-minute limit, `3600` for the
 * hourly one. `buildApp` makes one set per app (one per host); this slice applies `public`, `badSignature` and
 * `signed`, and the route slices pass the others to `requireServer`.
 *
 * The library's own checks are off (`validate: false`): they write to the console, which the registry never writes
 * to (src/lib/log.ts). The address is the library's `ipKeyGenerator` of `req.ip` (an IPv6 client is one /56), and
 * `req.ip` follows `TRUST_PROXY_HOPS`.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ipKeyGenerator, MemoryStore, rateLimit, type Options } from 'express-rate-limit';
import type { Limits } from '../config.js';
import { RegistryError } from './errors.js';
import type { AuthenticatedServer } from './authenticateServer.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;

/** The client address a limit counts by: the library's helper, so an IPv6 client cannot spread over its /64. */
export function clientAddress(req: Request): string {
  return ipKeyGenerator(req.ip ?? '');
}

/** The server a signed request comes from, set by `requireServer` before any per-server limit runs. */
function callingServer(_req: Request, res: Response): string {
  return (res.locals.server as AuthenticatedServer).serverId;
}

/** The refusal: the header here, the answer by the error handler, as for any other code. */
function answer(retryAfter: '60' | '3600') {
  return (_req: Request, res: Response, next: NextFunction) => {
    res.set('Retry-After', retryAfter);
    next(new RegistryError('RATE_LIMITED'));
  };
}

function limiter(windowMs: number, limit: number, keyGenerator: Options['keyGenerator']): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator,
    standardHeaders: false,
    legacyHeaders: false,
    validate: false,
    handler: answer(windowMs === HOUR ? '3600' : '60'),
  });
}

/**
 * The failed-signature limit, by client address. Unlike the others it counts only what the check reports through
 * {@link FailedSignatureLimit.begin}'s `end`: a refusal by `authenticateServer`, never a request that passes, nor an
 * internal failure (amalit-registry#7, condition 4).
 *
 * An address is refused before its check when its refusals this minute PLUS its checks still running reach the limit.
 * Counting the checks in flight bounds a parallel burst: without them every request sent at once passed the gate,
 * because a refusal is counted only when its check ends (PR #55, LOCAL F1, SECURITY P3-1). Only the check is in flight
 * (from `begin` to `end`, a few milliseconds), not the whole request, so a busy server's requests occupy the count
 * only while they are being checked; a server that runs more checks at once than the limit from one address is told
 * to retry (`RATE_LIMITED`, `Retry-After: 60`).
 *
 * The library's `skipSuccessfulRequests`, by contrast, counts every request for its whole life and takes the good ones
 * back when they finish.
 */
export interface FailedSignatureLimit {
  /** Admits one check from the address and returns its `end`, called once with whether it was refused; or `null`: over the limit. */
  begin(req: Request): Promise<((refused: boolean) => Promise<void>) | null>;
}

function failedSignatureLimit(limit: number): FailedSignatureLimit {
  const store = new MemoryStore();
  store.init({ windowMs: MINUTE } as Options);
  const inFlight = new Map<string, number>();
  return {
    async begin(req: Request) {
      const address = clientAddress(req);
      const refusals = (await store.get(address))?.totalHits ?? 0;
      const running = inFlight.get(address) ?? 0;
      if (refusals + running >= limit) return null;
      inFlight.set(address, running + 1);
      let ended = false;
      return async (refused: boolean) => {
        if (ended) return;
        ended = true;
        const left = (inFlight.get(address) ?? 1) - 1;
        if (left > 0) inFlight.set(address, left);
        else inFlight.delete(address);
        if (refused) await store.increment(address);
      };
    },
  };
}

/** The answer of a limit that refuses outside `express-rate-limit`'s own middleware. */
export function refuseRateLimited(res: Response): RegistryError {
  res.set('Retry-After', '60');
  return new RegistryError('RATE_LIMITED');
}

export interface RateLimits {
  /** `/healthz`, `/v1/info`, `/.well-known/jwks.json`, later `/v1/servers`: by client address. */
  public: RequestHandler;
  /** Failed request signatures: by client address. */
  badSignature: FailedSignatureLimit;
  /** Every signed call: by server. */
  signed: RequestHandler;
  /** The route limits, by server, for the route slices (R5a, R8a). */
  reserve: RequestHandler;
  check: RequestHandler;
  suspend: RequestHandler;
  suspended: RequestHandler;
  changes: RequestHandler;
}

export function createRateLimits(limits: Limits): RateLimits {
  return {
    public: limiter(MINUTE, limits.publicPerMinute, clientAddress),
    badSignature: failedSignatureLimit(limits.badSignaturePerMinute),
    signed: limiter(MINUTE, limits.signedPerMinute, callingServer),
    reserve: limiter(MINUTE, limits.reservePerMinute, callingServer),
    check: limiter(MINUTE, limits.checkPerMinute, callingServer),
    suspend: limiter(HOUR, limits.suspendPerHour, callingServer),
    suspended: limiter(MINUTE, limits.suspendedPerMinute, callingServer),
    changes: limiter(MINUTE, limits.changesPerMinute, callingServer),
  };
}
