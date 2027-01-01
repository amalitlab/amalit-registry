import { Router } from 'express';
import { afterAll, describe, expect, it } from 'vitest';
import type { SignedRoutes } from '../app.js';
import { logRequest } from '../lib/log.js';
import { testApp } from '../test/app.js';
import { pathOf, serverOfLine } from './requestLog.js';
import { asyncRoute } from './respond.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { resetDb } from '../test/db.js';
import { sampleRoutes, seedSigningServer, sendSigned, tokenFor, type TestServer } from '../test/signed.js';

afterAll(() => testDb.$disconnect());

/** The request lines among the captured log lines. */
function requestLines(logs: string): Record<string, unknown>[] {
  return logs.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => 'route' in l);
}

describe('the request log', () => {
  it('one line per request with only the allowed fields', async () => {
    const captured = await captureOutput(async () => {
      await call(testApp(), 'GET', '/v1/info?x=QUERYMARKER');
    });
    const lines = requestLines(captured.logs);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(Object.keys(line!).sort()).toEqual(['code', 'level', 'ms', 'requestId', 'route', 'service', 'status', 'time']);
    expect(line).toMatchObject({ route: '/v1/info', status: 200, code: 'OK', service: 'amalit-registry', level: 'info' });
    expect(line!.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(typeof line!.ms).toBe('number');
    expectNoMarkers(captured, ['QUERYMARKER']);
  });

  it("a client's request id header is ignored", async () => {
    const headers = { 'x-request-id': 'CLIENTIDMARKER', 'request-id': 'CLIENTIDMARKER', 'x-correlation-id': 'CLIENTIDMARKER' };
    const captured = await captureOutput(async () => {
      await call(testApp(), 'GET', '/v1/info', { headers });
      await call(testApp(), 'GET', '/v1/info', { headers });
    });
    const ids = requestLines(captured.logs).map((l) => l.requestId);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(ids[0]).not.toBe(ids[1]);
    expectNoMarkers(captured, ['CLIENTIDMARKER']);
  });

  it('an unmatched route is logged as "unmatched", never by its URL', async () => {
    const captured = await captureOutput(async () => {
      await call(testApp(), 'GET', '/v1/names/PATHMARKER?q=QUERYMARKER');
    });
    expect(requestLines(captured.logs)).toEqual([expect.objectContaining({ route: 'unmatched', status: 404, code: 'BAD_REQUEST' })]);
    expectNoMarkers(captured, ['PATHMARKER', 'QUERYMARKER']);
  });

  it('logRequest writes only the listed fields, even when handed more (BLIND F2)', async () => {
    const fields = { requestId: 'r', route: '/x', status: 200, code: 'OK', ms: 1, server: 's', body: 'BODYMARKER', url: '/x?q=BODYMARKER' };
    const captured = await captureOutput(() => logRequest(fields as Parameters<typeof logRequest>[0]));
    const [line] = requestLines(captured.logs);
    expect(Object.keys(line!).sort()).toEqual(['code', 'level', 'ms', 'requestId', 'route', 'server', 'service', 'status', 'time']);
    expectNoMarkers(captured, ['BODYMARKER']);
  });

  it('an error after the response started is not logged as OK (BLIND F4)', async () => {
    const app = testApp({ routes: (router) => router.get('/test/late', (_req, res) => {
      res.status(200).write('partial');
      throw new Error('late');
    }) });
    const captured = await captureOutput(async () => {
      await call(app, 'GET', '/test/late').catch(() => undefined); // the server ends the connection mid-answer
    });
    expect(requestLines(captured.logs)).toEqual([expect.objectContaining({ route: '/test/late', code: 'INTERNAL' })]);
    expect(captured.reports).not.toBe('');
  });

  it('a request the client aborts before the answer is logged ABORTED, not OK (#26 item 4, LOCAL F3)', async () => {
    const abort = new AbortController();
    let closed!: () => void;
    const responseClosed = new Promise<void>((resolve) => { closed = resolve; });
    const app = testApp({
      routes: (router) => router.get('/test/slow', asyncRoute(async (_req, res) => {
        res.once('close', () => setImmediate(closed)); // after the request line's own close handler
        abort.abort(); // the client goes away while the route works
        await responseClosed;
      })),
    });
    const captured = await captureOutput(async () => {
      await call(app, 'GET', '/test/slow', { signal: abort.signal }).catch(() => undefined);
      await responseClosed; // the line is written when the response closes, which can come after fetch gave up
    });
    expect(requestLines(captured.logs)).toEqual([expect.objectContaining({ route: '/test/slow', code: 'ABORTED' })]);
  });

  it('a failed request carries its error code', async () => {
    const app = testApp({ routes: (router) => router.get('/test/throws', () => { throw new Error('x'); }) });
    const captured = await captureOutput(async () => {
      await call(app, 'GET', '/test/throws');
    });
    expect(requestLines(captured.logs)).toEqual([expect.objectContaining({ route: '/test/throws', status: 500, code: 'INTERNAL' })]);
  });
});

describe('the request line names the calling server (R4, U4)', () => {
  const BODY = '{}';
  /** The sample routes, a name route and a receipt route under a route limit, and a server set where no route matched. */
  const routes = (router: Router, signed: SignedRoutes) => {
    sampleRoutes(router, signed);
    router.post('/v1/names/test-limited', signed.requireServer(signed.limits.reserve), (_req, res) => void res.status(204).end());
    router.post('/v1/receipts/test-echo', signed.requireServer(), (_req, res) => void res.status(204).end());
    // A signed check mounted the wrong way, with `router.use`: it runs, and no route matches after it.
    router.use('/v1/names/test-use', signed.requireServer());
  };
  const send = async (app: ReturnType<typeof testApp>, server: TestServer, path: string, over: { method?: string } = {}) =>
    sendSigned(app, path, BODY, await tokenFor(server, path, BODY, over));
  const linesOf = async (fn: () => Promise<unknown>) => {
    const captured = await captureOutput(async () => {
      await fn();
    });
    return requestLines(captured.logs);
  };

  it('the line of /v1/test/echo holds the server id; the line of /v1/names/test-echo does not', async () => {
    await resetDb();
    const eu = await seedSigningServer('eu');
    const app = testApp({ routes });
    const lines = await linesOf(async () => {
      await send(app, eu, '/v1/test/echo');
      await send(app, eu, '/v1/names/test-echo');
      await send(app, eu, '/v1/receipts/test-echo');
    });
    expect(lines).toEqual([
      expect.objectContaining({ route: '/v1/test/echo', code: 'OK', server: 'eu' }),
      expect.objectContaining({ route: '/v1/names/test-echo', code: 'OK' }),
      expect.objectContaining({ route: '/v1/receipts/test-echo', code: 'OK' }),
    ]);
    expect(lines[1]).not.toHaveProperty('server');
    expect(lines[2]).not.toHaveProperty('server');
  });

  it('a refusal by each limit on a name route names no server (condition 2)', async () => {
    await resetDb();
    const eu = await seedSigningServer('eu');
    const signedLimit = testApp({ routes, env: { LIMIT_SIGNED_PER_MINUTE: '1' } });
    const routeLimit = testApp({ routes, env: { LIMIT_RESERVE_PER_MINUTE: '1' } });
    const badSignature = testApp({ routes, env: { LIMIT_BAD_SIGNATURE_PER_MINUTE: '1' } });
    const lines = await linesOf(async () => {
      await send(signedLimit, eu, '/v1/names/test-echo');
      await send(signedLimit, eu, '/v1/names/test-echo');
      await send(routeLimit, eu, '/v1/names/test-limited');
      await send(routeLimit, eu, '/v1/names/test-limited');
      await send(badSignature, eu, '/v1/names/test-echo', { method: 'PUT' });
      await send(badSignature, eu, '/v1/names/test-echo');
    });
    expect(lines.map((l) => [l.route, l.code])).toEqual([
      ['/v1/names/test-echo', 'OK'],
      ['/v1/names/test-echo', 'RATE_LIMITED'],
      ['/v1/names/test-limited', 'OK'],
      ['/v1/names/test-limited', 'RATE_LIMITED'],
      ['/v1/names/test-echo', 'REQUEST_SIGNATURE_INVALID'],
      ['/v1/names/test-echo', 'RATE_LIMITED'],
    ]);
    for (const line of lines) expect(line).not.toHaveProperty('server');
  });

  it('the name paths are found in an absolute-form target, after a prefix, in any case (PR #55 BLIND delta 2)', () => {
    const eu = { serverId: 'eu', kid: 'k', canSuspend: false, canClaimPlatformRoots: false, claimLimitPerDay: 1 };
    for (const url of [
      'http://registry.test/v1/names/test-echo',
      'https://registry.test//v1//Names/x?y=1',
      '/api/v1/names/x',
      '/v1/%6Eames/x',
      '/v1/receipts',
    ]) {
      expect(serverOfLine('/x', url, eu)).toBeUndefined();
    }
    expect(serverOfLine('/v1/test/echo', 'http://registry.test/v1/test/echo', eu)).toBe('eu');
    expect(pathOf('http://registry.test/v1/names/a?b=c')).toBe('/v1/names/a');
  });

  it('a request no route matched names no server, even one a signed check let through (condition 2)', async () => {
    await resetDb();
    const eu = await seedSigningServer('eu');
    const app = testApp({ routes });
    const lines = await linesOf(async () => {
      await send(app, eu, '/v1/names/test-use');
      await send(app, eu, '/v1/names/nothing-here');
    });
    expect(lines.map((l) => [l.route, l.status])).toEqual([
      ['unmatched', 404],
      ['unmatched', 404],
    ]);
    for (const line of lines) expect(line).not.toHaveProperty('server');
  });

  it('a refusal by the signed limit on another route names the server', async () => {
    await resetDb();
    const eu = await seedSigningServer('eu');
    const app = testApp({ routes, env: { LIMIT_SIGNED_PER_MINUTE: '1' } });
    const lines = await linesOf(async () => {
      await send(app, eu, '/v1/test/echo');
      await send(app, eu, '/v1/test/echo');
    });
    expect(lines[1]).toEqual(expect.objectContaining({ route: '/v1/test/echo', code: 'RATE_LIMITED', server: 'eu' }));
  });

  it('a route on a router mounted under /v1/names names no server: passed, refused, or in another case (PR #55 LOCAL F3/F5, BLIND delta)', async () => {
    await resetDb();
    const eu = await seedSigningServer('eu');
    const mounted = (env: NodeJS.ProcessEnv = {}) =>
      testApp({
        env,
        routes: (router, signed) => {
          const names = Router();
          names.post('/test-sub', signed.requireServer(), (_req, res) => void res.status(204).end());
          router.use('/v1/names', names);
          router.use('/V1/Receipts', names);
        },
      });
    const limited = mounted({ LIMIT_SIGNED_PER_MINUTE: '1' });
    const lines = await linesOf(async () => {
      await send(mounted(), eu, '/v1/names/test-sub');
      await send(mounted(), eu, '/V1/NAMES/test-sub');
      await send(mounted(), eu, '/v1/receipts/test-sub');
      // Refused inside the mounted router: the error leaves it, and Express restores req.baseUrl.
      await send(limited, eu, '/v1/names/test-sub');
      await send(limited, eu, '/v1/names/test-sub');
    });
    expect(lines.map((l) => [l.route, l.code])).toEqual([
      ['/test-sub', 'OK'],
      ['/test-sub', 'OK'],
      ['/test-sub', 'OK'],
      ['/test-sub', 'OK'],
      ['/test-sub', 'RATE_LIMITED'],
    ]);
    for (const line of lines) expect(line).not.toHaveProperty('server');
  });
});
