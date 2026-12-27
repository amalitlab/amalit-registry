import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ClaimCounter } from '../lib/claimCounter.js';
import { call } from '../test/http.js';
import { verifyReceipt } from '../../packages/registry-client/src/index.js';
import { createSoftwareSigner } from '../lib/signer.js';
import { publicOf } from '../test/keys.js';
import { testApp, TEST_SIGNER_JWK } from '../test/app.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { codeOf, sendSigned, seedSigningServer, tokenFor, type TestServer } from '../test/signed.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const json = (answer: { text: string }) => JSON.parse(answer.text) as Record<string, any>;
async function post(app: ReturnType<typeof testApp>, server: TestServer, path: string, body: unknown, raw = false) {
  const text = raw ? (body as string) : JSON.stringify(body);
  return sendSigned(app, path, text, await tokenFor(server, path, text));
}
const sha = (token: string) => createHash('sha256').update(Buffer.from(token, 'base64url')).digest();

describe('the three routes need a signed request', () => {
  it.each(['/v1/names/check', '/v1/names/reserve', '/v1/names/release'])('%s answers 401 without one', async (path) => {
    const answer = await call(testApp(), 'POST', path, { body: '{}', headers: { 'content-type': 'application/json' } });
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe('UNAUTHENTICATED');
  });

  it('and a suspended server is refused', async () => {
    const server = await seedSigningServer('eu', 'suspended');
    expect(codeOf(await post(testApp(), server, '/v1/names/check', { names: ['a'] }))).toBe('SERVER_SUSPENDED');
  });
});

describe('POST /v1/names/check', () => {
  it('answers each name in the order asked', async () => {
    const server = await seedSigningServer('eu');
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active')`;
    const answer = await post(testApp(), server, '/v1/names/check', { names: ['free-one', 'is-active', 'host', 'Bad'] });
    expect(answer.status).toBe(200);
    expect(json(answer)).toEqual({
      results: [
        { name: 'free-one', state: 'free' },
        { name: 'is-active', state: 'active' },
        { name: 'host', state: 'taken' },
        { name: 'Bad', error: { code: 'NAME_INVALID' } },
      ],
    });
  });

  it('100 names pass and 101 is BAD_REQUEST', async () => {
    const server = await seedSigningServer('eu');
    const names = (n: number) => Array.from({ length: n }, (_, i) => `n${i}`);
    expect((await post(testApp(), server, '/v1/names/check', { names: names(100) })).status).toBe(200);
    const over = await post(testApp(), server, '/v1/names/check', { names: names(101) });
    expect(over.status).toBe(400);
    expect(codeOf(over)).toBe('BAD_REQUEST');
  });

  it.each([
    ['no names', {}],
    ['an empty list', { names: [] }],
    ['a name that is not a string', { names: [1] }],
    ['names that are not a list', { names: 'a' }],
    ['an extra key', { names: ['a'], more: true }],
  ])('%s is BAD_REQUEST', async (_why, body) => {
    const server = await seedSigningServer('eu');
    expect(codeOf(await post(testApp(), server, '/v1/names/check', body))).toBe('BAD_REQUEST');
  });

  it('reads no query string', async () => {
    const server = await seedSigningServer('eu');
    const path = '/v1/names/check';
    const text = JSON.stringify({ names: ['only-this'] });
    const answer = await sendSigned(testApp(), `${path}?names=host`, text, await tokenFor(server, `${path}?names=host`, text));
    expect(json(answer).results).toEqual([{ name: 'only-this', state: 'free' }]);
  });
});

describe('POST /v1/names/reserve', () => {
  it('answers a token, once, and the time it expires', async () => {
    const server = await seedSigningServer('eu');
    const answer = await post(testApp(), server, '/v1/names/reserve', { name: 'juno' });
    expect(answer.status).toBe(200);
    const { reservation, expiresAt } = json(answer);
    expect(Object.keys(json(answer)).sort()).toEqual(['expiresAt', 'reservation']);
    expect(reservation).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Date(expiresAt).toISOString()).toBe(expiresAt);
    expect(Math.abs(new Date(expiresAt).getTime() - Date.now() - 3600_000)).toBeLessThan(15_000);
    const row = await testDb.handle.findUniqueOrThrow({ where: { name: 'juno' } });
    expect(Buffer.from(row.reservationHash!)).toEqual(sha(reservation));
  });

  it('tells every cache to keep no copy of the answer that carries the token', async () => {
    const server = await seedSigningServer('eu');
    const answer = await post(testApp(), server, '/v1/names/reserve', { name: 'juno' });
    expect(answer.headers.get('cache-control')).toBe('no-store');
  });

  it('holds for the setting RESERVATION_TTL_SECONDS', async () => {
    const server = await seedSigningServer('eu');
    const answer = await post(testApp({ env: { RESERVATION_TTL_SECONDS: '120' } }), server, '/v1/names/reserve', { name: 'juno' });
    expect(Math.abs(new Date(json(answer).expiresAt).getTime() - Date.now() - 120_000)).toBeLessThan(15_000);
  });

  it('answers NAME_INVALID for an invalid name', async () => {
    const server = await seedSigningServer('eu');
    const answer = await post(testApp(), server, '/v1/names/reserve', { name: 'Juno' });
    expect(answer.status).toBe(400);
    expect(codeOf(answer)).toBe('NAME_INVALID');
  });

  it('answers NAME_TAKEN alike for a reserved word, a tmp- name, and a retired, active or reserved name', async () => {
    const server = await seedSigningServer('eu');
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('was', 'retired'), ('is', 'active')`;
    await post(testApp(), server, '/v1/names/reserve', { name: 'held' });
    const app = testApp();
    const answers = [];
    for (const name of ['host', 'ama', 'tmp-eu-abc123', 'was', 'is', 'held']) answers.push(await post(app, server, '/v1/names/reserve', { name }));
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([409]));
    expect(new Set(answers.map((a) => a.text))).toEqual(new Set(['{"error":{"code":"NAME_TAKEN"}}']));
  });

  it.each([
    ['no name', {}],
    ['a name that is not a string', { name: 5 }],
    ['an extra key', { name: 'a', more: 1 }],
  ])('%s is BAD_REQUEST', async (_why, body) => {
    const server = await seedSigningServer('eu');
    expect(codeOf(await post(testApp(), server, '/v1/names/reserve', body))).toBe('BAD_REQUEST');
  });

  it("over the server's daily limit answers 429 CLAIM_LIMIT_REACHED, before the name is looked at", async () => {
    const server = await seedSigningServer('eu');
    await testDb.$executeRaw`UPDATE servers SET claim_limit_per_day = 2 WHERE id = 'eu'`;
    const counter = new ClaimCounter();
    counter.add('eu');
    counter.add('eu');
    const app = testApp({ claimCounter: counter });
    const answer = await post(app, server, '/v1/names/reserve', { name: 'juno' });
    expect(answer.status).toBe(429);
    expect(codeOf(answer)).toBe('CLAIM_LIMIT_REACHED');
    expect(await testDb.handle.count({ where: { name: 'juno' } })).toBe(0);
    // An invalid name over the limit is the limit too: it is judged first.
    expect(codeOf(await post(app, server, '/v1/names/reserve', { name: 'Bad' }))).toBe('CLAIM_LIMIT_REACHED');
  });

  // R5b (plan revision 10): the claim counts when the name is RESERVED, so a server cannot hold many reservations and confirm them later.
  it('under the limit it reserves, and each reserve counts as a claim', async () => {
    const server = await seedSigningServer('eu');
    await testDb.$executeRaw`UPDATE servers SET claim_limit_per_day = 5 WHERE id = 'eu'`;
    const counter = new ClaimCounter();
    const app = testApp({ claimCounter: counter });
    for (const name of ['a1', 'a2', 'a3']) expect((await post(app, server, '/v1/names/reserve', { name })).status).toBe(200);
    expect(counter.total('eu')).toBe(3);
  });

  it('a reserve over the per-minute limit answers RATE_LIMITED (the limit set to 3)', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp({ env: { LIMIT_RESERVE_PER_MINUTE: '3' } });
    for (const name of ['r1', 'r2', 'r3']) expect((await post(app, server, '/v1/names/reserve', { name })).status).toBe(200);
    const over = await post(app, server, '/v1/names/reserve', { name: 'r4' });
    expect(over.status).toBe(429);
    expect(codeOf(over)).toBe('RATE_LIMITED');
    expect(over.headers.get('retry-after')).toBe('60');
  });

  it('the check limit is its own', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp({ env: { LIMIT_CHECK_PER_MINUTE: '1' } });
    expect((await post(app, server, '/v1/names/check', { names: ['a'] })).status).toBe(200);
    expect(codeOf(await post(app, server, '/v1/names/check', { names: ['a'] }))).toBe('RATE_LIMITED');
    expect((await post(app, server, '/v1/names/reserve', { name: 'a' })).status).toBe(200);
  });
});

describe('POST /v1/names/release', () => {
  const token = async (app: ReturnType<typeof testApp>, server: TestServer, name = 'juno') =>
    json(await post(app, server, '/v1/names/reserve', { name })).reservation as string;

  it('answers 204 and frees the name at once', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp();
    const reservation = await token(app, server);
    const answer = await post(app, server, '/v1/names/release', { reservation });
    expect(answer.status).toBe(204);
    expect(answer.text).toBe('');
    expect(await testDb.handle.count({ where: { name: 'juno' } })).toBe(0);
  });

  it('answers 204 for a well-formed token that matches no row, and changes nothing', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp();
    await token(app, server);
    const before = await testDb.handle.findMany({ orderBy: { name: 'asc' } });
    expect((await post(app, server, '/v1/names/release', { reservation: 'A'.repeat(43) })).status).toBe(204);
    expect(await testDb.handle.findMany({ orderBy: { name: 'asc' } })).toEqual(before);
  });

  it.each([
    ['too short', 'A'.repeat(42)],
    ['too long', 'A'.repeat(44)],
    ['not base64url', `${'A'.repeat(42)}=`],
    ['a space', `${'A'.repeat(42)} `],
    ['empty', ''],
  ])('a token that is %s is BAD_REQUEST', async (_why, reservation) => {
    const server = await seedSigningServer('eu');
    expect(codeOf(await post(testApp(), server, '/v1/names/release', { reservation }))).toBe('BAD_REQUEST');
  });

  it('a body of another shape is BAD_REQUEST', async () => {
    const server = await seedSigningServer('eu');
    expect(codeOf(await post(testApp(), server, '/v1/names/release', {}))).toBe('BAD_REQUEST');
    expect(codeOf(await post(testApp(), server, '/v1/names/release', { reservation: 'A'.repeat(43), x: 1 }))).toBe('BAD_REQUEST');
  });

  it('is a bearer secret: another joined server that presents the token releases it', async () => {
    const one = await seedSigningServer('eu');
    const two = await seedSigningServer('us');
    const app = testApp();
    const reservation = await token(app, one);
    expect((await post(app, two, '/v1/names/release', { reservation })).status).toBe(204);
    expect(await testDb.handle.count({ where: { name: 'juno' } })).toBe(0);
  });

  it('an active name is not freed by the token that reserved it', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp();
    const reservation = await token(app, server);
    await testDb.$executeRaw`UPDATE handles SET state = 'active' WHERE name = 'juno'`;
    expect((await post(app, server, '/v1/names/release', { reservation })).status).toBe(204);
    expect((await testDb.handle.findUniqueOrThrow({ where: { name: 'juno' } })).state).toBe('active');
  });
});

describe('what the routes take and log', () => {
  it('no route takes a name in its path: a name in the path is no route', async () => {
    const server = await seedSigningServer('eu');
    for (const path of ['/v1/names/juno', '/v1/names/check/juno', '/v1/names/reserve/juno', '/v1/names']) {
      const answer = await post(testApp(), server, path, { name: 'juno' });
      expect(answer.status, path).toBe(404);
    }
  });

  it('only POST answers', async () => {
    for (const path of ['/v1/names/check', '/v1/names/reserve', '/v1/names/release']) {
      expect((await call(testApp(), 'GET', path)).status, path).toBe(404);
    }
  });

  it('a target that starts with two slashes matches no route (Liam\'s case), and a request line names no server', async () => {
    const server = await seedSigningServer('eu');
    const text = JSON.stringify({ name: 'juno' });
    const token = await tokenFor(server, '//v1/names/reserve', text);
    let answer!: Awaited<ReturnType<typeof call>>;
    const out = await captureOutput(async () => {
      answer = await sendSigned(testApp(), '//v1/names/reserve', text, token);
    });
    expect(answer.status).toBe(404);
    expectNoMarkers(out, ['juno', 'eu']);
    expect(await testDb.handle.count({ where: { name: 'juno' } })).toBe(0);
  });

  it.each(['/V1/Names/Reserve', '/v1/names/reserve/', '/V1/NAMES/RESERVE/'])('%s reaches the route, and its request line names no server either', async (path) => {
    const server = await seedSigningServer('canary-server-92');
    const text = JSON.stringify({ name: 'canary-name-5582' });
    const token = await tokenFor(server, path, text);
    let answer!: Awaited<ReturnType<typeof call>>;
    const out = await captureOutput(async () => {
      answer = await sendSigned(testApp(), path, text, token);
    });
    expect(answer.status).toBe(200);
    expectNoMarkers(out, ['canary-server-92', 'canary-name-5582', JSON.parse(answer.text).reservation]);
  });

  it('the log lines of the three routes hold no server id, and no name or token', async () => {
    const server = await seedSigningServer('canary-server-91');
    const name = 'canary-name-4471';
    const app = testApp();
    let reservation = '';
    const out = await captureOutput(async () => {
      await post(app, server, '/v1/names/check', { names: [name, 'host'] });
      const reserved = await post(app, server, '/v1/names/reserve', { name });
      reservation = json(reserved).reservation;
      await post(app, server, '/v1/names/reserve', { name }); // NAME_TAKEN
      await post(app, server, '/v1/names/reserve', { name: 'Not Valid' }); // NAME_INVALID
      await post(app, server, '/v1/names/release', { reservation });
      await post(app, server, '/v1/names/release', { reservation: 'A'.repeat(43) });
    });
    expect(reservation).not.toBe('');
    expect(out.logs).toContain('/v1/names/reserve');
    expectNoMarkers(out, [name, reservation, 'canary-server-91', 'Not Valid', Buffer.from(reservation, 'base64url').toString('hex')]);
  });
});

// These two read source on purpose: the first needs `index.ts` to run (it listens and starts the jobs), the second guards a
// mounting mistake that the behaviour tests above do not name. `claimCounter` is already a required type of `buildApp`, so
// tsc catches a missing counter; the first test pins what tsc cannot, that there is exactly one counter, shared by the
// limits and the flush.
describe('the wiring', () => {
  it('index.ts passes the claim counter it makes to buildApp', () => {
    const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    expect(source).toMatch(/buildApp\(\{[^}]*\bclaimCounter\b[^}]*\}\)/);
    expect(source.match(/new ClaimCounter\(/g)).toHaveLength(1);
  });

  it('the routes are mounted by their full path, never with a router mounted on /v1/names', () => {
    const names = readFileSync(new URL('./names.ts', import.meta.url), 'utf8');
    const app = readFileSync(new URL('../app.ts', import.meta.url), 'utf8');
    expect(names).toMatch(/router\.post\('\/v1\/names\/check'/);
    expect(names).toMatch(/router\.post\('\/v1\/names\/reserve'/);
    expect(names).toMatch(/router\.post\('\/v1\/names\/release'/);
    expect(`${names}\n${app}`).not.toMatch(/\.use\(\s*['"]\/v1\/names/);
  });
});

describe('a rename over the routes (R6)', () => {
  beforeEach(async () => {
    const signer = await createSoftwareSigner(TEST_SIGNER_JWK);
    await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: publicOf(TEST_SIGNER_JWK) as object, state: 'current' } });
  });
  const limit = (id: string, n: number) => testDb.$executeRaw`UPDATE servers SET claim_limit_per_day = ${n} WHERE id = ${id}`;

  /** An `active` name and its receipt, claimed over the routes. */
  async function claim(app: ReturnType<typeof testApp>, server: TestServer, name: string): Promise<{ receipt: string; id: string }> {
    const reservation = json(await post(app, server, '/v1/names/reserve', { name })).reservation as string;
    const id = json(await post(app, server, '/v1/names/confirm', { reservation, kind: 'user' })).id as string;
    return { id, receipt: json(await post(app, server, '/v1/names/commit', { reservation })).receipt as string };
  }

  it('the whole rename: confirm with previousReceipt answers the old id, commit answers a receipt for the new name, the old name is retired', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp();
    const old = await claim(app, server, 'old-name');
    const reservation = json(await post(app, server, '/v1/names/reserve', { name: 'new-name' })).reservation as string;
    const confirmed = await post(app, server, '/v1/names/confirm', { reservation, kind: 'user', previousReceipt: old.receipt });
    expect(confirmed.status).toBe(200);
    expect(confirmed.headers.get('cache-control')).toBe('no-store');
    expect(json(confirmed).id).toBe(old.id);
    const committed = await post(app, server, '/v1/names/commit', { reservation });
    expect(committed.status).toBe(200);
    const signer = await createSoftwareSigner(TEST_SIGNER_JWK);
    const claims = await verifyReceipt(json(committed).receipt, [{ kid: signer.kid, publicJwk: signer.publicJwk as never, state: 'current' }], { issuer: 'http://registry.test' });
    expect(claims).toMatchObject({ name: 'new-name', kind: 'user', sub: old.id, holder: { server: 'eu', kid: server.kid } });
    expect(json(await post(app, server, '/v1/names/check', { names: ['old-name', 'new-name'] })).results).toEqual([
      { name: 'old-name', state: 'taken' },
      { name: 'new-name', state: 'active' },
    ]);
  });

  it('a rename counts as a claim toward the daily limit: its reserve is counted, its confirm and commit add nothing (gate item 4)', async () => {
    const server = await seedSigningServer('eu');
    await limit('eu', 2);
    const counter = new ClaimCounter();
    const app = testApp({ claimCounter: counter });
    const old = await claim(app, server, 'old-name');
    expect(counter.total('eu')).toBe(1);
    const reservation = json(await post(app, server, '/v1/names/reserve', { name: 'new-name' })).reservation as string;
    expect(counter.total('eu')).toBe(2);
    await post(app, server, '/v1/names/confirm', { reservation, kind: 'user', previousReceipt: old.receipt });
    await post(app, server, '/v1/names/commit', { reservation });
    expect(counter.total('eu')).toBe(2);
    const over = await post(app, server, '/v1/names/reserve', { name: 'third-name' });
    expect(over.status).toBe(429);
    expect(codeOf(over)).toBe('CLAIM_LIMIT_REACHED');
  });

  it('the refusals answer their codes with the status of the table: 403 NOT_HOLDER, 409 RECEIPT_STALE, 400 RECEIPT_INVALID', async () => {
    const eu = await seedSigningServer('eu');
    const us = await seedSigningServer('us');
    const app = testApp();
    const old = await claim(app, eu, 'old-name');
    const ask = async (server: TestServer, name: string, previousReceipt: string) => {
      const reservation = json(await post(app, server, '/v1/names/reserve', { name })).reservation as string;
      return { reservation, answer: await post(app, server, '/v1/names/confirm', { reservation, kind: 'user', previousReceipt }) };
    };
    const notHolder = (await ask(us, 'by-us', old.receipt)).answer;
    expect([notHolder.status, codeOf(notHolder)]).toEqual([403, 'NOT_HOLDER']);
    const invalid = (await ask(eu, 'by-nothing', 'not-a-receipt')).answer;
    expect([invalid.status, codeOf(invalid)]).toEqual([400, 'RECEIPT_INVALID']);

    // Two renames from one receipt: the first commit wins; the second's confirm is already stale, and a confirm made before it is stale at commit.
    const first = await ask(eu, 'first-new', old.receipt);
    const second = await ask(eu, 'second-new', old.receipt);
    expect((await post(app, eu, '/v1/names/commit', { reservation: first.reservation })).status).toBe(200);
    const lost = await post(app, eu, '/v1/names/commit', { reservation: second.reservation });
    expect([lost.status, codeOf(lost)]).toEqual([409, 'RECEIPT_STALE']);
    expect(await testDb.handle.count({ where: { name: 'second-new' } })).toBe(0); // freed
    const stale = (await ask(eu, 'third-new', old.receipt)).answer;
    expect([stale.status, codeOf(stale)]).toEqual([409, 'RECEIPT_STALE']);
  });

  it.each([
    ['an empty previousReceipt', { previousReceipt: '' }],
    ['a previousReceipt that is not a string', { previousReceipt: 1 }],
    ['a previousReceipt over 4096 characters', { previousReceipt: 'a'.repeat(4097) }],
  ])('%s is BAD_REQUEST, never a plain claim', async (_why, extra) => {
    const server = await seedSigningServer('eu');
    const app = testApp();
    const reservation = json(await post(app, server, '/v1/names/reserve', { name: 'some-name' })).reservation as string;
    expect(codeOf(await post(app, server, '/v1/names/confirm', { reservation, kind: 'user', ...extra }))).toBe('BAD_REQUEST');
    expect((await testDb.$queryRaw<{ state: string }[]>`SELECT state::text AS state FROM handles WHERE name = 'some-name'`)[0]!.state).toBe('reserved');
  });

  it('the log lines of a rename hold neither name, the id, the receipt nor the server', async () => {
    const server = await seedSigningServer('canary-server-94');
    const app = testApp();
    let oldReceipt = '';
    let newReceipt = '';
    let id = '';
    const reservations: string[] = [];
    const out = await captureOutput(async () => {
      const old = await claim(app, server, 'canary-old-8812');
      oldReceipt = old.receipt;
      id = old.id;
      const reservation = json(await post(app, server, '/v1/names/reserve', { name: 'canary-new-8813' })).reservation as string;
      reservations.push(reservation);
      await post(app, server, '/v1/names/confirm', { reservation, kind: 'user', previousReceipt: oldReceipt });
      await post(app, server, '/v1/names/confirm', { reservation: 'C'.repeat(43), kind: 'user', previousReceipt: oldReceipt }); // RESERVATION_NOT_FOUND
      newReceipt = json(await post(app, server, '/v1/names/commit', { reservation })).receipt;
      const again = json(await post(app, server, '/v1/names/reserve', { name: 'canary-again-8814' })).reservation as string;
      await post(app, server, '/v1/names/confirm', { reservation: again, kind: 'user', previousReceipt: oldReceipt }); // RECEIPT_STALE
      await post(app, server, '/v1/names/confirm', { reservation: again, kind: 'user', previousReceipt: 'garbage' }); // RECEIPT_INVALID
    });
    expect(newReceipt).not.toBe('');
    expect(out.logs).toContain('/v1/names/confirm');
    expectNoMarkers(out, [
      'canary-old-8812',
      'canary-new-8813',
      'canary-again-8814',
      'canary-server-94',
      id,
      oldReceipt,
      oldReceipt.split('.')[1]!,
      newReceipt,
      newReceipt.split('.')[1]!,
      ...reservations,
      ...reservations.map((r) => Buffer.from(r, 'base64url').toString('hex')),
    ]);
  });
});
