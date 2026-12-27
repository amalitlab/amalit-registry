import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../generated/prisma/index.js';
import { RegistryError } from '../lib/errors.js';
import { redirectLogOutput } from '../lib/log.js';
import { asyncRoute } from './respond.js';
import { UNREADABLE_LOG_CAP, UNREADABLE_LOG_INTERVAL_MS } from './public.js';
import { testApp } from '../test/app.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { newP256Jwk, publicOf } from '../test/keys.js';
import { createSoftwareSigner } from '../lib/signer.js';
import { resetDb } from '../test/db.js';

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

describe('GET /.well-known/jwks.json', () => {
  async function seed() {
    await resetDb();
    const rows = [];
    for (const state of ['current', 'verify_only', 'reissue_only', 'revoked'] as const) {
      const jwk = newP256Jwk();
      const signer = await createSoftwareSigner(jwk);
      // The current row also holds a private member: the route must never serve it.
      await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: state === 'current' ? jwk : publicOf(jwk), state } });
      rows.push({ state, kid: signer.kid, jwk });
    }
    return rows;
  }

  it('lists public keys without a state and without the private member d', async () => {
    const rows = await seed();
    const r = await call(testApp(), 'GET', '/.well-known/jwks.json');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=300');
    const body = JSON.parse(r.text) as { keys: Record<string, unknown>[] };
    expect(Object.keys(body)).toEqual(['keys']);
    const pick = (state: string) => rows.find((x) => x.state === state)!;
    expect(body.keys).toEqual(
      ['current', 'verify_only'].map((state) => ({ ...publicOf(pick(state).jwk), kid: pick(state).kid, alg: 'ES256', use: 'sig' })),
    );
    for (const key of body.keys) expect(Object.keys(key).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']);
    expect(r.text).not.toMatch(/"d"|state|current|verify_only|reissue_only|revoked/);
    for (const row of rows) expect(r.text).not.toContain(row.jwk.d);
  });

  it('a revoked key is left out, and so is a reissue_only key (settled at the gate of #4)', async () => {
    const rows = await seed();
    const r = await call(testApp(), 'GET', '/.well-known/jwks.json');
    for (const state of ['revoked', 'reissue_only']) expect(r.text).not.toContain(rows.find((x) => x.state === state)!.kid);
  });

  it('answers an empty list when there is no key', async () => {
    await resetDb();
    const r = await call(testApp(), 'GET', '/.well-known/jwks.json');
    expect([r.status, r.text]).toEqual([200, '{"keys":[]}']);
  });

  it('an unreadable row is left out and logged as one line, jwks.row_unreadable, with no key material and no kid (#36 item 3)', async () => {
    const rows = await seed();
    const broken = newP256Jwk();
    const brokenSigner = await createSoftwareSigner(broken);
    await testDb.registryKey.create({ data: { kid: brokenSigner.kid, publicJwk: { kty: 'EC', crv: 'P-256', x: broken.x, y: 'AAAA' }, state: 'verify_only' } });
    const lines: string[] = [];
    const undo = redirectLogOutput({ write: (line) => void lines.push(line) }, 'info');
    let r;
    try {
      r = await call(testApp(), 'GET', '/.well-known/jwks.json');
    } finally {
      undo();
    }
    expect(r.status).toBe(200);
    expect((JSON.parse(r.text) as { keys: unknown[] }).keys).toHaveLength(2);
    const unreadable = lines.filter((l) => l.includes('jwks.row_unreadable'));
    expect(unreadable).toHaveLength(1);
    const line = JSON.parse(unreadable[0]!) as Record<string, unknown>;
    expect(line).toMatchObject({ msg: 'jwks.row_unreadable', level: 'warn', service: 'amalit-registry' });
    for (const secret of [brokenSigner.kid, broken.x!, broken.d!, ...rows.map((x) => x.kid)]) expect(unreadable[0]).not.toContain(secret);
    // A table of readable rows logs nothing of the kind.
    await resetDb();
    await seed();
    const quiet: string[] = [];
    const undo2 = redirectLogOutput({ write: (line) => void quiet.push(line) }, 'info');
    try {
      await call(testApp(), 'GET', '/.well-known/jwks.json');
    } finally {
      undo2();
    }
    expect(quiet.filter((l) => l.includes('jwks.row_unreadable'))).toEqual([]);
  });

  it('a damaged row is logged once a day per row, not once per request, and another damaged row is logged again (#42 item 4)', async () => {
    await seed();
    const damage = async () => {
      const jwk = newP256Jwk();
      const signer = await createSoftwareSigner(jwk);
      await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: 'AAAA' }, state: 'verify_only' } });
    };
    const lines: string[] = [];
    const undo = redirectLogOutput({ write: (line) => void lines.push(line) }, 'info');
    const seen = () => lines.filter((l) => l.includes('jwks.row_unreadable')).length;
    try {
      await damage();
      for (let i = 0; i < 5; i++) await call(testApp(), 'GET', '/.well-known/jwks.json');
      expect(seen()).toBe(1);
      await damage();
      for (let i = 0; i < 3; i++) await call(testApp(), 'GET', '/.well-known/jwks.json');
      expect(seen()).toBe(2);
    } finally {
      undo();
    }
  });

  it('the wired interval is one day, well under the 14 days a log is kept, and the route\'s clock decides it (#58 item 1)', async () => {
    expect(UNREADABLE_LOG_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
    expect(UNREADABLE_LOG_CAP).toBe(1000);
    await seed();
    const jwk = newP256Jwk();
    const signer = await createSoftwareSigner(jwk);
    await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: 'AAAA' }, state: 'verify_only' } });
    let now = 5_000_000_000_000;
    const lines: string[] = [];
    const undo = redirectLogOutput({ write: (line) => void lines.push(line) }, 'info');
    const seen = () => lines.filter((l) => l.includes('jwks.row_unreadable')).length;
    try {
      const get = () => call(testApp({ hostNow: () => now }), 'GET', '/.well-known/jwks.json');
      await get();
      now += UNREADABLE_LOG_INTERVAL_MS - 1;
      await get();
      expect(seen()).toBe(1);
      now += 1;
      await get();
      expect(seen()).toBe(2);
    } finally {
      undo();
    }
  });

  it('with no injected clock the route reads the host clock: a damaged row is logged again after a day, not before (#78 item 1)', async () => {
    await seed();
    const jwk = newP256Jwk();
    const signer = await createSoftwareSigner(jwk);
    await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: 'AAAA' }, state: 'verify_only' } });
    const lines: string[] = [];
    const undo = redirectLogOutput({ write: (line) => void lines.push(line) }, 'info');
    const seen = () => lines.filter((l) => l.includes('jwks.row_unreadable')).length;
    const clock = vi.spyOn(Date, 'now');
    try {
      const t0 = Date.now() + 10 * 24 * 60 * 60 * 1000; // a day this module's log has not seen
      const get = (at: number) => {
        clock.mockReturnValue(at);
        return call(testApp(), 'GET', '/.well-known/jwks.json');
      };
      await get(t0);
      await get(t0 + UNREADABLE_LOG_INTERVAL_MS - 1);
      expect(seen()).toBe(1);
      await get(t0 + UNREADABLE_LOG_INTERVAL_MS);
      expect(seen()).toBe(2);
    } finally {
      clock.mockRestore();
      undo();
    }
  });

  it('the route uses the cap it names: past it a new kid is silent and one line says so (#78 item 2)', async () => {
    await seed();
    const rows = Array.from({ length: UNREADABLE_LOG_CAP + 1 }, (_, i) => ({ kid: `cap-probe-${i}`, publicJwk: { kty: 'EC', crv: 'P-256', x: 'bad', y: 'bad' }, state: 'verify_only' as const }));
    await testDb.registryKey.createMany({ data: rows });
    const lines: string[] = [];
    const undo = redirectLogOutput({ write: (line) => void lines.push(line) }, 'info');
    try {
      await call(testApp(), 'GET', '/.well-known/jwks.json');
      const unreadable = lines.filter((l) => l.includes('"jwks.row_unreadable"')).length;
      expect(lines.filter((l) => l.includes('jwks.row_unreadable.cap_reached'))).toHaveLength(1);
      // Earlier tests of this file hold a few kids already, so the lines written are the cap less those, never more.
      expect(unreadable).toBeLessThanOrEqual(UNREADABLE_LOG_CAP);
      expect(unreadable).toBeGreaterThan(UNREADABLE_LOG_CAP - 20);
    } finally {
      undo();
    }
  });

  it('GET /v1/info holds no key material', async () => {
    const rows = await seed();
    const r = await call(testApp(), 'GET', '/v1/info');
    expect(r.status).toBe(200);
    for (const row of rows) for (const v of [row.kid, row.jwk.x!, row.jwk.y!, row.jwk.d!]) expect(r.text).not.toContain(v);
    expect(r.text).not.toMatch(/"(d|x|y|kid|keys)"/);
  });
});
