import type { Express } from 'express';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Directory } from '@amalit/registry-client';
import { createHash } from 'node:crypto';
import { retireServerKey } from '../lib/retireServerKey.js';
import { suspendServer } from '../lib/suspendServer.js';
import { testApp } from '../test/app.js';
import { captureOutput } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { seedDirectoryFixture, type Fixture } from '../test/directoryFixtures.js';
import { call, type Answer } from '../test/http.js';
import { newP256Jwk, publicOf } from '../test/keys.js';
import { addSigningKey, codeOf, seedSigningServer, tokenFor, type TestServer } from '../test/signed.js';

afterAll(() => testDb.$disconnect());

const PATH = '/v1/directory';
let fixture: Fixture;
let caller: TestServer;
let app: Express;

beforeEach(async () => {
  await resetDb();
  fixture = await seedDirectoryFixture();
  caller = await seedSigningServer('caller', 'joined');
  app = testApp();
});

const fetchDirectory = async (headers: Record<string, string> = {}): Promise<Answer> =>
  call(app, 'GET', PATH, { headers: { authorization: `Amalit-Server ${await tokenFor(caller, PATH, '', { method: 'GET' })}`, ...headers } });
const directory = (a: Answer): Directory => JSON.parse(a.text) as Directory;

describe('GET /v1/directory', () => {
  it('needs a signed request: without a header 401 UNAUTHENTICATED', async () => {
    const r = await call(app, 'GET', PATH);
    expect([r.status, codeOf(r)]).toEqual([401, 'UNAUTHENTICATED']);
  });

  it('includes unlisted, suspended and revoked servers with all keys and states, and the caller', async () => {
    const d = directory(await fetchDirectory());
    expect(d.servers.map((s) => s.id)).toEqual(['caller', 'extra', 'joined-l', 'joined-u', 'revoked-l', 'revoked-u', 'suspended-l', 'suspended-u']);
    for (const s of d.servers.filter((x) => x.id !== 'caller')) {
      const written = fixture.keys.get(s.id)!;
      expect(s.keys.map((k) => [k.kid, k.state]), s.id).toEqual([...written].sort((a, b) => (a.kid < b.kid ? -1 : 1)).map((k) => [k.kid, k.state]));
      for (const k of s.keys) expect(k.publicJwk).toEqual({ kty: 'OKP', crv: 'Ed25519', x: written.find((w) => w.kid === k.kid)!.x });
    }
    expect(d.servers.find((s) => s.id === 'extra')).toMatchObject({ state: 'joined', keys: [{ state: 'revoked' }] });
    expect(d.servers.find((s) => s.id === 'revoked-u')).toMatchObject({ state: 'revoked', url: 'https://revoked-u.example.test' });
  });

  it('holds no pending server', async () => {
    const d = directory(await fetchDirectory());
    expect(d.servers.map((s) => s.state)).not.toContain('pending');
    expect(d.servers.map((s) => s.id)).not.toContain('pending-l');
    expect(d.servers.map((s) => s.id)).not.toContain('pending-u');
  });

  it("gives each server its handlePrefix", async () => {
    const d = directory(await fetchDirectory());
    const rows = await testDb.server.findMany({ where: { state: { not: 'pending' } } });
    for (const s of d.servers) expect(s.handlePrefix).toBe(rows.find((r) => r.id === s.id)!.handlePrefix);
  });

  it("includes the registry's keys with their states, a revoked one too, and the public members only", async () => {
    const d = directory(await fetchDirectory());
    expect(d.registryKeys.map((k) => [k.kid, k.state])).toEqual([
      ['rk-current', 'current'],
      ['rk-reissue_only', 'reissue_only'],
      ['rk-revoked', 'revoked'],
      ['rk-verify_only', 'verify_only'],
    ]);
    for (const k of d.registryKeys) expect(Object.keys(k.publicJwk).sort()).toEqual(['crv', 'kty', 'x', 'y']);
  });

  it('an entry has no pushUrl, note, limit, feed position or timestamp', async () => {
    const a = await fetchDirectory();
    for (const s of directory(a).servers) expect(Object.keys(s).sort()).toEqual(['handlePrefix', 'id', 'keys', 'state', 'url']);
    for (const marker of ['push', 'note', 'claim', 'limit', 'acked', 'listed', 'region', 'displayName', 'createdAt', 'approvedAt', '"d"']) expect(a.text).not.toContain(marker);
  });

  it('serves a key from its public members only, and leaves a damaged row out', async () => {
    const good = fixture.keys.get('joined-l')![0]!;
    await testDb.serverKey.update({ where: { kid: good.kid }, data: { publicJwk: { kty: 'OKP', crv: 'Ed25519', x: good.x, d: 'SECRET', kid: 'zz', extra: 1 } } });
    const bad = fixture.keys.get('joined-l')![1]!;
    await testDb.serverKey.update({ where: { kid: bad.kid }, data: { publicJwk: { kty: 'RSA' } } });
    await testDb.registryKey.update({ where: { kid: 'rk-revoked' }, data: { publicJwk: { kty: 'EC', crv: 'P-256', x: 'bad', y: 'bad' } } });
    let a!: Answer;
    const captured = await captureOutput(async () => { a = await fetchDirectory(); });
    expect(a.text).not.toContain('SECRET');
    const s = directory(a).servers.find((x) => x.id === 'joined-l')!;
    expect(s.keys.map((k) => k.kid)).toEqual([good.kid]);
    expect(s.keys[0]!.publicJwk).toEqual({ kty: 'OKP', crv: 'Ed25519', x: good.x });
    expect(directory(a).registryKeys.map((k) => k.kid)).not.toContain('rk-revoked');
    expect(captured.logs).toContain('directory.row_unreadable');
    expect(captured.logs).not.toContain(bad.kid);
    expect(captured.logs).not.toContain('rk-revoked');
  });

  it('a damaged row is logged again after a day, not before: the directory passes the host clock per call (#78, #59 delta)', async () => {
    // One damaged server key and one damaged registry key: the two call sites of the log in `readDirectory`.
    await testDb.serverKey.update({ where: { kid: fixture.keys.get('joined-l')![1]!.kid }, data: { publicJwk: { kty: 'RSA' } } });
    await testDb.registryKey.update({ where: { kid: 'rk-revoked' }, data: { publicJwk: { kty: 'EC', crv: 'P-256', x: 'bad', y: 'bad' } } });
    const headers = async () => ({ authorization: `Amalit-Server ${await tokenFor(caller, PATH, '', { method: 'GET' })}` });
    const [h1, h2, h3] = [await headers(), await headers(), await headers()];
    const clock = vi.spyOn(Date, 'now');
    const written = async (h: Record<string, string>, at: number): Promise<number> => {
      clock.mockReturnValue(at);
      const captured = await captureOutput(async () => { await call(app, 'GET', PATH, { headers: h }); });
      return captured.logs.split('\n').filter((l) => l.includes('directory.row_unreadable') && !l.includes('cap_reached')).length;
    };
    try {
      const t0 = Date.now() + 10 * 24 * 60 * 60 * 1000;
      expect(await written(h1, t0)).toBe(2);
      expect(await written(h2, t0 + 60 * 60 * 1000)).toBe(0);
      expect(await written(h3, t0 + 25 * 60 * 60 * 1000)).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('has a strong ETag of the body bytes and Cache-Control: private, no-cache', async () => {
    const a = await fetchDirectory();
    expect(a.headers.get('etag')).toBe(`"${createHash('sha256').update(a.text).digest('base64url')}"`);
    expect(a.headers.get('cache-control')).toBe('private, no-cache');
    expect(a.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers 304 to a matching ETag, and a new ETag after a key is retired, a server is suspended or a registry key is rotated', async () => {
    let etag = (await fetchDirectory()).headers.get('etag')!;
    expect((await fetchDirectory({ 'if-none-match': etag })).status).toBe(304);
    expect((await fetchDirectory({ 'if-none-match': `W/${etag}` })).status).toBe(304);

    const change = async (what: string, run: () => Promise<unknown>) => {
      await run();
      const r = await fetchDirectory({ 'if-none-match': etag });
      expect([what, r.status]).toEqual([what, 200]);
      expect(r.headers.get('etag')).not.toBe(etag);
      etag = r.headers.get('etag')!;
      expect([what, (await fetchDirectory({ 'if-none-match': etag })).status]).toEqual([what, 304]);
    };
    const active = fixture.keys.get('joined-l')!.find((k) => k.state === 'active')!;
    await addSigningKey('joined-l', 'active'); // retireServerKey wants another active key
    await change('a key is retired', () => testDb.$transaction((t) => retireServerKey(t, { serverId: 'joined-l', kid: active.kid })));
    await change('a server is suspended', () => testDb.$transaction((t) => suspendServer(t, 'joined-l')));
    await change('a registry key is rotated', () => testDb.registryKey.update({ where: { kid: 'rk-current' }, data: { state: 'verify_only' } }));
    await change('a registry key is added', () => testDb.registryKey.create({ data: { kid: 'rk-new', publicJwk: publicOf(newP256Jwk()) as object, state: 'verify_only' } }));
  });

  it('gives the same bytes for the same data', async () => {
    const [a, b] = [await fetchDirectory(), await fetchDirectory()];
    expect(b.text).toBe(a.text);
  });

  it('its log line holds the calling server and no body', async () => {
    const captured = await captureOutput(async () => { await fetchDirectory(); });
    const line = captured.logs.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.route === PATH);
    expect(line).toMatchObject({ route: PATH, status: 200, code: 'OK', server: 'caller' });
    expect(captured.logs).not.toContain('handlePrefix');
    expect(captured.logs).not.toContain('publicJwk');
  });

  it('is read-only: the same rows after the call', async () => {
    const snapshot = async () => JSON.stringify([await testDb.server.findMany({ orderBy: { id: 'asc' } }), await testDb.serverKey.findMany({ orderBy: { kid: 'asc' } }), await testDb.registryKey.findMany({ orderBy: { kid: 'asc' } })], (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    const before = await snapshot();
    await fetchDirectory();
    expect(await snapshot()).toBe(before);
  });
});
