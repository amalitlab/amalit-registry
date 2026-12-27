/**
 * R12a round 2 (amalit-registry#118, BLIND P2): the restore gate covers EVERY signed route, found by walking the real route table, so a
 * route added later cannot opt out. A route is signed when an unsigned call answers 401 in the normal state; in the restore state each
 * such route answers 503, except `POST /v1/names/check`, which still answers (401 unsigned).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { testApp } from '../test/app.js';
import { testDb } from '../test/db.js';
import { call } from '../test/http.js';

afterAll(() => testDb.$disconnect());

interface Layer { route?: { path: string; methods: Record<string, boolean> }; name?: string; handle?: { stack?: Layer[] } }
function routesOf(app: unknown): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = [];
  const walk = (stack: Layer[]): void => {
    for (const layer of stack) {
      if (layer.route) for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: layer.route.path.replace(/:[A-Za-z]+/g, 'x') });
      else if (layer.name === 'router' && layer.handle?.stack) walk(layer.handle.stack);
    }
  };
  walk(((app as { _router?: { stack: Layer[] } })._router?.stack) ?? []);
  return out;
}
const unsigned = (app: ReturnType<typeof testApp>, r: { method: string; path: string }) =>
  call(app, r.method, r.path, r.method === 'POST' ? { body: '{}', headers: { 'content-type': 'application/json' } } : {});

describe('the restore gate and the real route table', () => {
  it('the walk sees the routes (a guard on the walker itself)', () => {
    const routes = routesOf(testApp());
    expect(routes.length).toBeGreaterThanOrEqual(15);
    expect(routes).toContainEqual({ method: 'POST', path: '/v1/names/check' });
    expect(routes).toContainEqual({ method: 'GET', path: '/v1/directory' });
  });

  it('every signed route answers 503 in the restore state, except POST /v1/names/check; every other route is not 503', async () => {
    const normal = testApp();
    const restore = testApp({ env: { RESTORE_STATE: 'true' } });
    const signed: string[] = [];
    for (const r of routesOf(normal)) {
      const label = `${r.method} ${r.path}`;
      const before = await unsigned(normal, r);
      expect(before.status, `${label} in the normal state`).not.toBe(404);
      const during = await unsigned(restore, r);
      if (before.status === 401) {
        signed.push(label);
        expect(during.status, label).toBe(label === 'POST /v1/names/check' ? 401 : 503);
      } else {
        expect(during.status, `${label} (not signed)`).toBe(before.status);
      }
    }
    // The signed routes found: the names, identities, directory and server-key routes.
    expect(signed.length).toBeGreaterThanOrEqual(12);
    for (const must of ['POST /v1/names/check', 'POST /v1/names/reserve', 'POST /v1/names/commit', 'POST /v1/identities/suspend', 'GET /v1/directory', 'POST /v1/server/keys']) {
      expect(signed, must).toContain(must);
    }
  });
});
