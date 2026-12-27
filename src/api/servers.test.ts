import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { testApp } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { seedDirectoryFixture } from '../test/directoryFixtures.js';
import { call, type Answer } from '../test/http.js';
import { setServer } from '../lib/setServer.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const get = (headers: Record<string, string> = {}, app = testApp()): Promise<Answer> => call(app, 'GET', '/v1/servers', { headers });
type Entry = { id: string; name: string; url: string; region: string; state: string };
const servers = (a: Answer): Entry[] => (JSON.parse(a.text) as { servers: Entry[] }).servers;

describe('GET /v1/servers', () => {
  beforeEach(async () => void (await seedDirectoryFixture()));

  it('shows every listed server with its state: the four listed ones, pending, joined, suspended and revoked', async () => {
    const list = servers(await get());
    expect(list.map((s) => [s.id, s.state]).sort()).toEqual([
      ['joined-l', 'joined'],
      ['pending-l', 'pending'],
      ['revoked-l', 'revoked'],
      ['suspended-l', 'suspended'],
    ]);
  });

  it('hides an unlisted server in each state', async () => {
    const ids = servers(await get()).map((s) => s.id);
    for (const state of ['pending', 'joined', 'suspended', 'revoked']) expect(ids).not.toContain(`${state}-u`);
    expect(ids).not.toContain('extra');
  });

  it('each entry has exactly id, name, url, region and state (no key, push_url, note, prefix or limit)', async () => {
    const a = await get();
    for (const s of servers(a)) {
      expect(Object.keys(s).sort()).toEqual(['id', 'name', 'region', 'state', 'url']);
      expect(s.url).toBe(`https://${s.id}.example.test`);
      expect(s.name).toMatch(/^B /);
      expect(s.region).toBe('eu');
    }
    for (const marker of ['push', 'note of', 'tmp-', 'publicJwk', 'kid', 'claim']) expect(a.text).not.toContain(marker);
  });

  it('is ordered by display name, then by id', async () => {
    await testDb.server.update({ where: { id: 'joined-l' }, data: { displayName: 'A first' } });
    await testDb.server.update({ where: { id: 'pending-l' }, data: { displayName: 'A first' } });
    expect(servers(await get()).map((s) => s.id)).toEqual(['joined-l', 'pending-l', 'revoked-l', 'suspended-l']);
    await testDb.server.update({ where: { id: 'revoked-l' }, data: { displayName: 'A a' } });
    // 'A a' < 'A first' < 'B suspended', bytewise; the two 'A first' servers by id.
    expect(servers(await get()).map((s) => s.id)).toEqual(['revoked-l', 'joined-l', 'pending-l', 'suspended-l']);
  });

  it('is for simple cross-origin GETs: the GET carries Access-Control-Allow-Origin: *, an OPTIONS preflight is not answered with a CORS header (the contract, #69)', async () => {
    expect((await get()).headers.get('access-control-allow-origin')).toBe('*');
    const r = await call(testApp(), 'OPTIONS', '/v1/servers');
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
    expect(r.headers.get('access-control-allow-methods')).toBeNull();
  });

  it('needs no credential', async () => {
    expect((await get()).status).toBe(200);
  });

  it('is cached 5 minutes by a shared cache, and readable from any origin', async () => {
    const a = await get();
    expect(a.headers.get('cache-control')).toBe('public, max-age=300');
    expect(a.headers.get('access-control-allow-origin')).toBe('*');
    expect(a.headers.get('content-type')).toContain('application/json');
  });

  it('has a strong ETag of the exact body bytes: the quoted base64url SHA-256', async () => {
    const { createHash } = await import('node:crypto');
    const a = await get();
    expect(a.headers.get('etag')).toBe(`"${createHash('sha256').update(a.text).digest('base64url')}"`);
    expect(a.headers.get('etag')).not.toMatch(/^W\//);
  });

  it('answers 304 with no body to a matching ETag (a list and the W/ form too), still readable from any origin', async () => {
    const etag = (await get()).headers.get('etag')!;
    for (const header of [etag, `"other", ${etag}`, `W/${etag}`]) {
      const r = await get({ 'if-none-match': header });
      expect([header, r.status, r.text]).toEqual([header, 304, '']);
      expect(r.headers.get('access-control-allow-origin')).toBe('*');
    }
    expect((await get({ 'if-none-match': '"nope"' })).status).toBe(200);
  });

  it('answers 200 with a new ETag after server-set --listed changes the list', async () => {
    const before = (await get()).headers.get('etag')!;
    await testDb.$transaction((t) => setServer(t, 'joined-u', { listed: true }));
    const after = await get({ 'if-none-match': before });
    expect(after.status).toBe(200);
    expect(after.headers.get('etag')).not.toBe(before);
    expect(servers(after).map((s) => s.id)).toContain('joined-u');
  });

  it('gives the same bytes and the same ETag for the same data', async () => {
    const [a, b] = [await get(), await get()];
    expect([b.text, b.headers.get('etag')]).toEqual([a.text, a.headers.get('etag')]);
  });

  it('answers 429 over the public limit, readable from any origin', async () => {
    const app = testApp({ env: { LIMIT_PUBLIC_PER_MINUTE: '2' } });
    expect((await get({}, app)).status).toBe(200);
    expect((await get({}, app)).status).toBe(200);
    const over = await get({}, app);
    expect([over.status, over.text]).toEqual([429, '{"error":{"code":"RATE_LIMITED"}}']);
    expect(over.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('takes no name, id or prefix in its path or query string: a query is ignored', async () => {
    const a = await call(testApp(), 'GET', '/v1/servers?name=holger&id=1');
    expect(a.status).toBe(200);
    expect(a.text).toBe((await get()).text);
  });
});

describe('GET /v1/servers with nothing listed', () => {
  it('answers an empty list', async () => {
    const a = await get();
    expect([a.status, a.text]).toEqual([200, '{"servers":[]}']);
  });
});

