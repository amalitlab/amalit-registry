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
      [fixture.registryKids.current, 'current'],
      [fixture.registryKids.reissue_only, 'reissue_only'],
      [fixture.registryKids.revoked, 'revoked'],
      [fixture.registryKids.verify_only, 'verify_only'],
    ]);
    for (const k of d.registryKeys) expect(Object.keys(k.publicJwk).sort()).toEqual(['crv', 'kty', 'x', 'y']);
  });

  it('an entry has no pushUrl, note, limit, feed position or timestamp', async () => {
    const a = await fetchDirectory();
    for (const s of directory(a).servers) expect(Object.keys(s).sort()).toEqual(['handlePrefix', 'id', 'keys', 'state', 'url']);
    // The scan is for field names and values the entry must not carry. Random key material (a kid, an x, a y) is cut out first:
    // a base64url string can hold a marker by chance (about 1e-5 per key), and the key-set assertion above covers the keys.
    const d = directory(a);
    let text = a.text;
    for (const k of [...d.servers.flatMap((s) => s.keys), ...d.registryKeys]) {
      // A placeholder, not the empty string: cutting a value out could join two halves into a marker.
      for (const v of [k.kid, k.publicJwk.x, k.publicJwk.y]) if (v) text = text.split(v).join('\u0000');
    }
    for (const marker of ['push', 'note', 'claim', 'limit', 'acked', 'listed', 'region', 'displayName', 'createdAt', 'approvedAt', '"d"']) expect(text).not.toContain(marker);
  });

  it('serves a server key from its public members only (a private member and extras are dropped)', async () => {
    const good = fixture.keys.get('joined-l')![0]!;
    await testDb.serverKey.update({ where: { kid: good.kid }, data: { publicJwk: { kty: 'OKP', crv: 'Ed25519', x: good.x, d: 'SECRET', kid: 'zz', extra: 1 } } });
    const a = await fetchDirectory();
    expect(a.text).not.toContain('SECRET');
    const k = directory(a).servers.find((x) => x.id === 'joined-l')!.keys.find((x) => x.kid === good.kid)!;
    expect(k.publicJwk).toEqual({ kty: 'OKP', crv: 'Ed25519', x: good.x });
  });

  it('a damaged SERVER key row is left out and noted once, with no kid', async () => {
    const bad = fixture.keys.get('joined-l')![1]!;
    await testDb.serverKey.update({ where: { kid: bad.kid }, data: { publicJwk: { kty: 'RSA' } } });
    let a!: Answer;
    const captured = await captureOutput(async () => { a = await fetchDirectory(); });
    expect(directory(a).servers.find((x) => x.id === 'joined-l')!.keys.map((k) => k.kid)).not.toContain(bad.kid);
    expect(captured.logs.split('directory.row_unreadable').length - 1).toBe(1);
    expect(captured.logs).not.toContain(bad.kid);
  });

  it('a damaged REGISTRY key row is left out and noted once, with no kid', async () => {
    await testDb.registryKey.update({ where: { kid: fixture.registryKids.revoked }, data: { publicJwk: { kty: 'EC', crv: 'P-256', x: 'bad', y: 'bad' } } });
    let a!: Answer;
    const captured = await captureOutput(async () => { a = await fetchDirectory(); });
    expect(directory(a).registryKeys.map((k) => k.kid)).not.toContain(fixture.registryKids.revoked!);
    expect(captured.logs.split('directory.row_unreadable').length - 1).toBe(1);
    expect(captured.logs).not.toContain(fixture.registryKids.revoked!);
  });

  // #69 item 1 (SECURITY F1): a registry key row that holds a private member `d` or an extra member is served as kty, crv, x, y only.
  it.each(['verify_only', 'revoked'] as const)('serves a %s registry key from kty, crv, x and y only, whatever else its row holds', async (state) => {
    const kid = fixture.registryKids[state]!;
    const row = await testDb.registryKey.findUniqueOrThrow({ where: { kid } });
    const jwk = row.publicJwk as { kty: string; crv: string; x: string; y: string };
    await testDb.registryKey.update({ where: { kid }, data: { publicJwk: { ...jwk, d: 'REGISTRY-PRIVATE', extraMember: 'EXTRA-MEMBER-VALUE', kid: 'other' } } });
    const a = await fetchDirectory();
    expect(a.text).not.toContain('REGISTRY-PRIVATE');
    expect(a.text).not.toContain('EXTRA-MEMBER-VALUE');
    expect(directory(a).registryKeys.find((k) => k.kid === kid)!.publicJwk).toEqual({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
  });

  // #69 item 7: a server with no key at all (kid is null in the join) is listed with an empty key list.
  it('lists a server that has no key, with keys: []', async () => {
    await testDb.serverKey.deleteMany({ where: { serverId: 'joined-u' } });
    let a!: Answer;
    const captured = await captureOutput(async () => { a = await fetchDirectory(); });
    const s = directory(a).servers.find((x) => x.id === 'joined-u')!;
    expect(s).toMatchObject({ id: 'joined-u', state: 'joined', keys: [] });
    expect(captured.logs).not.toContain('directory.row_unreadable'); // a keyless server is not a damaged row (#82 L1)
  });

  // #69 item 7: a caller that is not joined gets its own code and never the directory (separate codes, not one shared answer).
  it.each([
    ['pending', 'SERVER_NOT_JOINED', 403],
    ['suspended', 'SERVER_SUSPENDED', 403],
    ['revoked', 'SERVER_REVOKED', 403],
  ] as const)('a %s caller gets %s and never the directory', async (state, code, status) => {
    const c = await seedSigningServer(`caller-${state}`, state, state === 'revoked' ? 'revoked' : 'active');
    const r = await call(app, 'GET', PATH, { headers: { authorization: `Amalit-Server ${await tokenFor(c, PATH, '', { method: 'GET' })}` } });
    expect([r.status, codeOf(r)]).toEqual([status, code]);
    expect(r.text).not.toContain('registryKeys');
  });

  // #82 F8: the control. The same request from a joined caller IS the directory, so the 'never the directory' assertions above can fail.
  it('a joined caller gets the directory (the control of the cases above)', async () => {
    const r = await fetchDirectory();
    expect(r.status).toBe(200);
    expect(r.text).toContain('registryKeys');
  });

  // #82 F10: what the client doc promises. Node's fetch turns a hand-set If-None-Match into a request with Cache-Control: no-cache,
  // and Express answers 200 to that; with cache: 'no-cache' (max-age=0) the same request gets the 304.
  it("a client with If-None-Match and cache: 'no-cache' gets a 304; with fetch's default cache mode it gets a 200 (the client doc)", async () => {
    const etag = (await fetchDirectory()).headers.get('etag')!;
    const send = async (cache: 'default' | 'no-cache') => call(app, 'GET', PATH, { cache, headers: { authorization: `Amalit-Server ${await tokenFor(caller, PATH, '', { method: 'GET' })}`, 'if-none-match': etag } });
    expect((await send('no-cache')).status).toBe(304);
    const plain = await send('default');
    expect(plain.status).toBe(200);
    expect(plain.headers.get('etag')).toBe(etag);
  });

  it('a damaged row is logged again after a day, not before: the directory passes the host clock per call (#78, #59 delta)', async () => {
    // One damaged server key and one damaged registry key: the two call sites of the log in `readDirectory`.
    await testDb.serverKey.update({ where: { kid: fixture.keys.get('joined-l')![1]!.kid }, data: { publicJwk: { kty: 'RSA' } } });
    await testDb.registryKey.update({ where: { kid: fixture.registryKids.revoked }, data: { publicJwk: { kty: 'EC', crv: 'P-256', x: 'bad', y: 'bad' } } });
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
    await change('a registry key is rotated', () => testDb.registryKey.update({ where: { kid: fixture.registryKids.current }, data: { state: 'verify_only' } }));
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
