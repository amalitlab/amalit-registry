import { afterAll, describe, expect, it } from 'vitest';
import { logRequest } from '../lib/log.js';
import { testApp } from '../test/app.js';
import { asyncRoute } from './respond.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { testDb } from '../test/db.js';
import { call } from '../test/http.js';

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
