import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../generated/prisma/index.js';
import { RegistryError } from '../lib/errors.js';
import { asyncRoute } from './respond.js';
import { testApp } from '../test/app.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { testDb } from '../test/db.js';
import { call } from '../test/http.js';

const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const INTERNAL = '{"error":{"code":"INTERNAL"}}';
// Nothing listens on port 1: every query fails to connect.
const downDb = new PrismaClient({ datasourceUrl: 'postgresql://u:p@127.0.0.1:1/down' });

afterAll(async () => {
  await testDb.$disconnect();
  await downDb.$disconnect();
});

describe('GET /healthz', () => {
  it('answers 200 when the database answers', async () => {
    const r = await call(testApp(), 'GET', '/healthz');
    expect([r.status, r.text]).toEqual([200, '{"status":"ok"}']);
  });

  it('answers 503 with INTERNAL when it does not', async () => {
    const r = await call(testApp({ db: downDb }), 'GET', '/healthz');
    expect([r.status, r.text]).toEqual([503, INTERNAL]);
  }, 30_000);
});

describe('GET /v1/info', () => {
  it('has exactly the five fields', async () => {
    const r = await call(testApp({ env: { PROMISE_URL: 'https://promise.example/PROMISE.md' } }), 'GET', '/v1/info');
    expect(r.status).toBe(200);
    const body = JSON.parse(r.text) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['apiVersions', 'name', 'prefixLength', 'promise', 'version']);
    expect(body).toEqual({ name: 'amalit-registry', version: VERSION, apiVersions: ['v1'], prefixLength: 0, promise: 'https://promise.example/PROMISE.md' });
  });

  it('serves the default promise address and no secret of the configuration', async () => {
    const r = await call(testApp(), 'GET', '/v1/info');
    expect(JSON.parse(r.text).promise).toBe('https://github.com/amalitlab/amalit-registry/blob/main/docs/PROMISE.md');
    expect(r.text).not.toContain(process.env.DATABASE_URL);
    expect(r.headers.get('x-powered-by')).toBeNull();
  });
});

describe('errors', () => {
  it('an unknown route answers 404 {"error":{"code":"BAD_REQUEST"}} and nothing else', async () => {
    for (const [method, path] of [['GET', '/nope'], ['POST', '/v1/info'], ['GET', '/v1/names/someone?x=1']]) {
      const r = await call(testApp(), method, path);
      expect([method, path, r.status, r.text]).toEqual([method, path, 404, '{"error":{"code":"BAD_REQUEST"}}']);
    }
  });

  it('a thrown error answers INTERNAL and no message', async () => {
    const app = testApp({
      routes: (router) => router.get('/test/throws', () => {
        throw new Error('SECRET-MARKER');
      }),
    });
    const captured = await captureOutput(async () => {
      const r = await call(app, 'GET', '/test/throws');
      expect([r.status, r.text]).toEqual([500, INTERNAL]);
    });
    expect(captured.reports).not.toBe(''); // the error went through reportError
    expectNoMarkers(captured, ['SECRET-MARKER']);
  });

  it('an async route (through asyncRoute) that rejects answers INTERNAL too', async () => {
    const app = testApp({ routes: (router) => router.get('/test/rejects', asyncRoute(async () => Promise.reject(new Error('SECRET-MARKER')))) });
    const captured = await captureOutput(async () => {
      expect((await call(app, 'GET', '/test/rejects')).text).toBe(INTERNAL);
    });
    expectNoMarkers(captured, ['SECRET-MARKER']);
  });

  it('a RegistryError answers its status and code', async () => {
    const app = testApp({ routes: (router) => router.get('/test/taken', () => { throw new RegistryError('NAME_TAKEN'); }) });
    const r = await call(app, 'GET', '/test/taken');
    expect([r.status, r.text]).toEqual([409, '{"error":{"code":"NAME_TAKEN"}}']);
  });

  it('a malformed or oversized JSON body answers BAD_REQUEST and echoes nothing', async () => {
    const app = testApp({ routes: (router) => router.post('/test/echo', (_req, res) => { res.json({}); }) });
    const captured = await captureOutput(async () => {
      const bad = await call(app, 'POST', '/test/echo', { headers: { 'content-type': 'application/json' }, body: '{"name": BODY-MARKER' });
      expect([bad.status, bad.text]).toEqual([400, '{"error":{"code":"BAD_REQUEST"}}']);
      const big = await call(app, 'POST', '/test/echo', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'BODY-MARKER', pad: 'x'.repeat(300 * 1024) }) });
      expect([big.status, big.text]).toEqual([400, '{"error":{"code":"BAD_REQUEST"}}']);
    });
    expectNoMarkers(captured, ['BODY-MARKER']);
  });
});
