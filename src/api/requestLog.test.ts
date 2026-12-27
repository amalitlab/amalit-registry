import { afterAll, describe, expect, it } from 'vitest';
import { testApp } from '../test/app.js';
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

  it('a failed request carries its error code', async () => {
    const app = testApp({ routes: (router) => router.get('/test/throws', () => { throw new Error('x'); }) });
    const captured = await captureOutput(async () => {
      await call(app, 'GET', '/test/throws');
    });
    expect(requestLines(captured.logs)).toEqual([expect.objectContaining({ route: '/test/throws', status: 500, code: 'INTERNAL' })]);
  });
});
