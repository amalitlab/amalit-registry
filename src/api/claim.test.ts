import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { verifyReceipt } from '../../packages/registry-client/src/index.js';
import { ClaimCounter } from '../lib/claimCounter.js';
import { createSoftwareSigner } from '../lib/signer.js';
import { testApp, TEST_SIGNER_JWK } from '../test/app.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { codeOf, sendSigned, seedSigningServer, tokenFor, type TestServer } from '../test/signed.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const json = (answer: { text: string }) => JSON.parse(answer.text) as Record<string, any>;
async function post(app: ReturnType<typeof testApp>, server: TestServer, path: string, body: unknown) {
  const text = JSON.stringify(body);
  return sendSigned(app, path, text, await tokenFor(server, path, text));
}
const sha = (token: string) => createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
const TOKEN = 'A'.repeat(43);

describe('confirm and commit need a signed request (R5b)', () => {
  it.each(['/v1/names/confirm', '/v1/names/commit'])('%s answers 401 without one', async (path) => {
    const answer = await call(testApp(), 'POST', path, { body: '{}', headers: { 'content-type': 'application/json' } });
    expect(answer.status).toBe(401);
    expect(codeOf(answer)).toBe('UNAUTHENTICATED');
  });

  it('a suspended server is refused on both', async () => {
    const server = await seedSigningServer('eu', 'suspended');
    expect(codeOf(await post(testApp(), server, '/v1/names/confirm', { reservation: TOKEN, kind: 'user' }))).toBe('SERVER_SUSPENDED');
    expect(codeOf(await post(testApp(), server, '/v1/names/commit', { reservation: TOKEN }))).toBe('SERVER_SUSPENDED');
  });

  it('only POST answers', async () => {
    for (const path of ['/v1/names/confirm', '/v1/names/commit']) expect((await call(testApp(), 'GET', path)).status, path).toBe(404);
  });
});

describe('the whole claim: reserve, confirm, commit', () => {
  it('a user claim: confirm answers the id and the time to commit by and no receipt; commit answers the receipt', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp();
    const reserved = json(await post(app, server, '/v1/names/reserve', { name: 'holger' }));
    const confirmed = await post(app, server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' });
    expect(confirmed.status).toBe(200);
    expect(confirmed.headers.get('cache-control')).toBe('no-store');
    const body = json(confirmed);
    expect(Object.keys(body).sort()).toEqual(['commitBy', 'id']);
    expect(body.id).toMatch(/^[0-9a-f]{32}$/);
    expect(new Date(body.commitBy).toISOString()).toBe(body.commitBy);
    expect(confirmed.text).not.toMatch(/receipt/i);

    const committed = await post(app, server, '/v1/names/commit', { reservation: reserved.reservation });
    expect(committed.status).toBe(200);
    expect(committed.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(json(committed))).toEqual(['receipt']);
    const signer = await createSoftwareSigner(TEST_SIGNER_JWK);
    const claims = await verifyReceipt(json(committed).receipt, [{ kid: signer.kid, publicJwk: signer.publicJwk as never, state: 'current' }], { issuer: 'http://registry.test' });
    expect(claims).toMatchObject({ name: 'holger', kind: 'user', sub: body.id, holder: { server: 'eu', kid: server.kid } });
  });

  it('an org claim: no id in the answer, none in the receipt', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp();
    const reserved = json(await post(app, server, '/v1/names/reserve', { name: 'acme' }));
    const confirmed = json(await post(app, server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'org' }));
    expect(Object.keys(confirmed)).toEqual(['commitBy']);
    const receipt = json(await post(app, server, '/v1/names/commit', { reservation: reserved.reservation })).receipt;
    expect(JSON.parse(Buffer.from(receipt.split('.')[1], 'base64url').toString())).not.toHaveProperty('sub');
  });

  it('a lost answer: both steps repeat, through another app instance, and answer as the first time', async () => {
    const server = await seedSigningServer('eu');
    const one = testApp();
    const two = testApp(); // another host: its own identity pool
    const reserved = json(await post(one, server, '/v1/names/reserve', { name: 'holger' }));
    const a = json(await post(one, server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' }));
    const b = json(await post(two, server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' }));
    expect(b).toEqual(a);
    const r1 = json(await post(one, server, '/v1/names/commit', { reservation: reserved.reservation })).receipt;
    const r2 = json(await post(two, server, '/v1/names/commit', { reservation: reserved.reservation })).receipt;
    expect(r2).toBe(r1);
  });

  it('the token is a bearer secret: another joined server that presents it may confirm, and the holder is the first confirming server', async () => {
    const eu = await seedSigningServer('eu');
    const us = await seedSigningServer('us');
    const app = testApp();
    const reserved = json(await post(app, eu, '/v1/names/reserve', { name: 'holger' }));
    await post(app, eu, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' });
    expect((await post(app, us, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' })).status).toBe(200);
    const receipt = json(await post(app, us, '/v1/names/commit', { reservation: reserved.reservation })).receipt;
    expect(JSON.parse(Buffer.from(receipt.split('.')[1], 'base64url').toString()).holder).toEqual({ server: 'eu', kid: eu.kid });
  });
});

describe('what the routes refuse', () => {
  it.each([
    ['no kind', { reservation: TOKEN }],
    ['a kind that is neither', { reservation: TOKEN, kind: 'person' }],
    ['a kind of the wrong case', { reservation: TOKEN, kind: 'User' }],
    ['no reservation', { kind: 'user' }],
    ['a reservation of 42 characters', { reservation: 'A'.repeat(42), kind: 'user' }],
    ['a reservation of 44 characters', { reservation: 'A'.repeat(44), kind: 'user' }],
    ['a reservation with a character outside base64url', { reservation: `${'A'.repeat(42)}+`, kind: 'user' }],
    ['a reservation that is not a string', { reservation: 1, kind: 'user' }],
    ['an extra key', { reservation: TOKEN, kind: 'user', more: true }],
    ['a name', { reservation: TOKEN, kind: 'user', name: 'holger' }],
  ])('confirm with %s is BAD_REQUEST', async (_why, body) => {
    const server = await seedSigningServer('eu');
    const answer = await post(testApp(), server, '/v1/names/confirm', body);
    expect(answer.status).toBe(400);
    expect(codeOf(answer)).toBe('BAD_REQUEST');
  });

  it.each([
    ['no reservation', {}],
    ['a reservation of 42 characters', { reservation: 'A'.repeat(42) }],
    ['a reservation of 44 characters', { reservation: 'A'.repeat(44) }],
    ['an extra key', { reservation: TOKEN, kind: 'user' }],
  ])('commit with %s is BAD_REQUEST', async (_why, body) => {
    const server = await seedSigningServer('eu');
    expect(codeOf(await post(testApp(), server, '/v1/names/commit', body))).toBe('BAD_REQUEST');
  });

  it('an unknown token is RESERVATION_NOT_FOUND (404) on both', async () => {
    const server = await seedSigningServer('eu');
    const confirm = await post(testApp(), server, '/v1/names/confirm', { reservation: TOKEN, kind: 'user' });
    expect(confirm.status).toBe(404);
    expect(codeOf(confirm)).toBe('RESERVATION_NOT_FOUND');
    expect(codeOf(await post(testApp(), server, '/v1/names/commit', { reservation: TOKEN }))).toBe('RESERVATION_NOT_FOUND');
  });

  it('a repeated confirm with the other kind is BAD_REQUEST (the gate\'s third condition)', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp();
    const reserved = json(await post(app, server, '/v1/names/reserve', { name: 'holger' }));
    await post(app, server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' });
    const repeat = await post(app, server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'org' });
    expect(repeat.status).toBe(400);
    expect(codeOf(repeat)).toBe('BAD_REQUEST');
  });

  it('a damaged seal answers INTERNAL with a code and nothing else, and the name stays pending', async () => {
    const server = await seedSigningServer('eu');
    const app = testApp();
    const reserved = json(await post(app, server, '/v1/names/reserve', { name: 'holger' }));
    await post(app, server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' });
    await testDb.$executeRaw`UPDATE handles SET confirm_seal = ${Buffer.alloc(60, 7)} WHERE name = 'holger'`;
    const answer = await post(app, server, '/v1/names/commit', { reservation: reserved.reservation });
    expect(answer.status).toBe(500);
    expect(codeOf(answer)).toBe('INTERNAL');
    expect(Object.keys(json(answer))).toEqual(['error']);
    expect((await testDb.handle.findUniqueOrThrow({ where: { name: 'holger' } })).state).toBe('pending');
  });

  it('reads no query string and takes nothing in its path', async () => {
    const server = await seedSigningServer('eu');
    const reserved = json(await post(testApp(), server, '/v1/names/reserve', { name: 'holger' }));
    const path = `/v1/names/commit?reservation=${reserved.reservation}`;
    const text = JSON.stringify({ reservation: reserved.reservation });
    expect((await sendSigned(testApp(), path, text, await tokenFor(server, path, text))).status).not.toBe(200);
  });
});

describe('the daily claim limit counts when the reservation is made (D-009 as amended, plan revision 10)', () => {
  const limit = (n: number) => testDb.$executeRaw`UPDATE servers SET claim_limit_per_day = ${n} WHERE id = 'eu'`;

  it('reserves up to the limit are counted before any confirm: the next reserve is CLAIM_LIMIT_REACHED', async () => {
    const server = await seedSigningServer('eu');
    await limit(3);
    const counter = new ClaimCounter();
    const app = testApp({ claimCounter: counter });
    for (const name of ['one', 'two', 'three']) {
      expect((await post(app, server, '/v1/names/reserve', { name })).status, name).toBe(200);
    }
    expect(counter.total('eu')).toBe(3);
    const over = await post(app, server, '/v1/names/reserve', { name: 'four' });
    expect(over.status).toBe(429);
    expect(codeOf(over)).toBe('CLAIM_LIMIT_REACHED');
    expect(await testDb.handle.count({ where: { name: 'four' } })).toBe(0); // and nothing was reserved
  });

  it('a refused reserve (a name taken, an invalid one) does not count', async () => {
    const server = await seedSigningServer('eu');
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active')`;
    const counter = new ClaimCounter();
    const app = testApp({ claimCounter: counter });
    await post(app, server, '/v1/names/reserve', { name: 'is-active' });
    await post(app, server, '/v1/names/reserve', { name: 'Not Valid' });
    await post(app, server, '/v1/names/reserve', { name: 'host' });
    expect(counter.total('eu')).toBe(0);
    await post(app, server, '/v1/names/reserve', { name: 'fine' });
    expect(counter.total('eu')).toBe(1);
  });

  it('a confirm, a repeated confirm and a commit add nothing: the count of a claim is its reserve', async () => {
    const server = await seedSigningServer('eu');
    const counter = new ClaimCounter();
    const app = testApp({ claimCounter: counter });
    const reserved = json(await post(app, server, '/v1/names/reserve', { name: 'holger' }));
    expect(counter.total('eu')).toBe(1);
    await post(app, server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' });
    await post(app, server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' });
    await post(app, server, '/v1/names/commit', { reservation: reserved.reservation });
    expect(counter.total('eu')).toBe(1);
  });

  it('a reservation that is released or lapses stays counted for the day (the registry keeps no server beside a reservation, U13)', async () => {
    const server = await seedSigningServer('eu');
    const counter = new ClaimCounter();
    const app = testApp({ claimCounter: counter });
    const reserved = json(await post(app, server, '/v1/names/reserve', { name: 'holger' }));
    await post(app, server, '/v1/names/release', { reservation: reserved.reservation });
    expect(counter.total('eu')).toBe(1);
  });

  // A reserve's slot becomes a claim: it reaches the stored count at the flush, and the total does not count it twice (a hold that was never
  // turned into a claim would count for ever in `total()` and never be flushed).
  it('a reserve is flushed to the stored count as one claim, and the total after the flush is still one', async () => {
    const server = await seedSigningServer('eu');
    const counter = new ClaimCounter();
    const app = testApp({ claimCounter: counter });
    expect((await post(app, server, '/v1/names/reserve', { name: 'holger' })).status).toBe(200);
    expect(counter.total('eu')).toBe(1);
    await counter.flush(testDb);
    const stored = await testDb.$queryRaw<{ count: bigint }[]>`SELECT count FROM server_counters WHERE server_id = 'eu' AND class = 'claim'`;
    expect(stored.map((r) => Number(r.count))).toEqual([1]);
    expect(counter.total('eu')).toBe(1);
    // Nothing was left held: a second reserve is one more claim, not two.
    expect((await post(app, server, '/v1/names/reserve', { name: 'second' })).status).toBe(200);
    await counter.flush(testDb);
    expect(counter.total('eu')).toBe(2);
    expect((await testDb.$queryRaw<{ count: bigint }[]>`SELECT count FROM server_counters WHERE server_id = 'eu' AND class = 'claim'`).map((r) => Number(r.count))).toEqual([2]);
  });

  // The check and the count were two steps with an await between them: a burst passed the check together and overshot the limit.
  it('a burst of reserves at once cannot pass the limit: exactly the limit is reserved, the rest are CLAIM_LIMIT_REACHED', async () => {
    const server = await seedSigningServer('eu');
    await limit(5);
    const counter = new ClaimCounter();
    const app = testApp({ claimCounter: counter });
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => post(app, server, '/v1/names/reserve', { name: `burst-${i}` })));
    expect(answers.filter((a) => a.status === 200)).toHaveLength(5);
    expect(answers.filter((a) => a.status === 429).map(codeOf)).toEqual(Array(15).fill('CLAIM_LIMIT_REACHED'));
    expect(counter.total('eu')).toBe(5);
    expect(await testDb.handle.count({ where: { name: { startsWith: 'burst-' } } })).toBe(5);
  });

  it('a slot held by a reserve that is then refused is given back: a taken name leaves the count and the limit as they were', async () => {
    const server = await seedSigningServer('eu');
    await limit(2);
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active')`;
    const counter = new ClaimCounter();
    const app = testApp({ claimCounter: counter });
    await Promise.all(Array.from({ length: 6 }, () => post(app, server, '/v1/names/reserve', { name: 'is-active' })));
    expect(counter.total('eu')).toBe(0);
    expect((await post(app, server, '/v1/names/reserve', { name: 'one' })).status).toBe(200);
    expect((await post(app, server, '/v1/names/reserve', { name: 'two' })).status).toBe(200);
    expect(codeOf(await post(app, server, '/v1/names/reserve', { name: 'three' }))).toBe('CLAIM_LIMIT_REACHED');
  });

  it('holding many reservations and confirming later cannot pass the limit', async () => {
    const server = await seedSigningServer('eu');
    await limit(2);
    const app = testApp({ claimCounter: new ClaimCounter() });
    const tokens: string[] = [];
    for (const name of ['a1', 'a2', 'a3', 'a4']) {
      const answer = await post(app, server, '/v1/names/reserve', { name });
      if (answer.status === 200) tokens.push(json(answer).reservation);
    }
    expect(tokens).toHaveLength(2);
  });
});

describe('the log (U4, U5)', () => {
  it('the log lines of confirm and commit hold no server id, name, id, token or receipt', async () => {
    const server = await seedSigningServer('canary-server-93');
    const name = 'canary-name-7731';
    const app = testApp();
    let reservation = '';
    let id = '';
    let receipt = '';
    const out = await captureOutput(async () => {
      reservation = json(await post(app, server, '/v1/names/reserve', { name })).reservation;
      id = json(await post(app, server, '/v1/names/confirm', { reservation, kind: 'user' })).id;
      await post(app, server, '/v1/names/confirm', { reservation, kind: 'org' }); // BAD_REQUEST
      receipt = json(await post(app, server, '/v1/names/commit', { reservation })).receipt;
      await post(app, server, '/v1/names/commit', { reservation: 'B'.repeat(43) }); // RESERVATION_NOT_FOUND
      await testDb.$executeRaw`UPDATE handles SET confirm_seal = ${Buffer.alloc(60, 9)} WHERE name = ${name}`;
      await post(app, server, '/v1/names/commit', { reservation }); // INTERNAL: an unreadable seal
    });
    expect(reservation).not.toBe('');
    expect(id).not.toBe('');
    expect(receipt).not.toBe('');
    expect(out.logs).toContain('/v1/names/confirm');
    expect(out.logs).toContain('/v1/names/commit');
    expectNoMarkers(out, [name, reservation, id, receipt, receipt.split('.')[1]!, 'canary-server-93', Buffer.from(reservation, 'base64url').toString('hex'), sha(reservation).toString('hex')]);
  });

  it('an unreadable seal is reported by its code and says nothing more', async () => {
    const server = await seedSigningServer('canary-server-94');
    const app = testApp();
    const reservation = json(await post(app, server, '/v1/names/reserve', { name: 'canary-name-7732' })).reservation;
    await post(app, server, '/v1/names/confirm', { reservation, kind: 'user' });
    await testDb.$executeRaw`UPDATE handles SET confirm_seal = ${Buffer.alloc(60, 3)} WHERE name = 'canary-name-7732'`;
    const out = await captureOutput(async () => {
      await post(app, server, '/v1/names/commit', { reservation });
    });
    expectNoMarkers(out, ['canary-name-7732', reservation, 'canary-server-94']);
  });
});

