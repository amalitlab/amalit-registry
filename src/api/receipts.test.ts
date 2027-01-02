/** R14a (amalit-registry#21): `POST /v1/receipts/reissue` over HTTP, with signed requests and the real app. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { signCompactEs256 } from '../lib/signCompact.js';
import { RECEIPT_TYP } from '../lib/receipt.js';
import { createSoftwareSigner, type DigestSigner } from '../lib/signer.js';
import { testApp } from '../test/app.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { forgeReceipt, holderKid, ISSUER, judge, k1, lastRunSigner, makeReceipt, openRun, present as presentLib, seedRegistry } from '../test/reissueFixtures.js';
import { newP256Jwk } from '../test/keys.js';
import { hopOf, openRun as openRehomeRun, revoke } from '../test/rehomeFixtures.js';
import { codeOf, sendSigned, seedSigningServer, tokenFor, type TestServer } from '../test/signed.js';

afterAll(() => testDb.$disconnect());
beforeEach(async () => {
  await resetDb();
  await seedRegistry([]);
});

const PATH = '/v1/receipts/reissue';
const json = (a: { text: string }) => JSON.parse(a.text) as Record<string, any>;
async function post(server: TestServer, body: unknown) {
  const text = JSON.stringify(body);
  return sendSigned(testApp(), PATH, text, await tokenFor(server, PATH, text));
}

describe(`POST ${PATH}`, () => {
  it('needs a signed request', async () => {
    const answer = await call(testApp(), 'POST', PATH, { body: '{}', headers: { 'content-type': 'application/json' } });
    expect([answer.status, codeOf(answer)]).toEqual([401, 'UNAUTHENTICATED']);
  });

  it('a suspended server cannot present (SERVER_SUSPENDED)', async () => {
    const server = await seedSigningServer('a', 'suspended');
    await openRun();
    expect(codeOf(await post(server, { done: true }))).toBe('SERVER_SUSPENDED');
  });

  it('outside a reissue answers REISSUE_CLOSED (409)', async () => {
    const server = await seedSigningServer('a');
    const answer = await post(server, { held: [], done: true });
    expect([answer.status, json(answer)]).toEqual([409, { error: { code: 'REISSUE_CLOSED' } }]);
  });

  it('notes a held receipt and answers noted, with no receipt in the answer and no caching', async () => {
    const server = await seedSigningServer('a');
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    const answer = await post(server, { held: [receipt], gone: [], done: true });
    expect(answer.status).toBe(200);
    expect(json(answer)).toEqual({ held: [{ status: 'noted' }], done: true });
    expect(answer.text).not.toContain(receipt.split('.')[2]);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(await testDb.reissueNote.count()).toBe(1);
  });

  it.each([
    ['a body with linked while presenting', { linked: [] }],
    ['an unknown member', { held: [], extra: 1 }],
    ['a list that is not a list', { held: 'x' }],
    ['a name that is not text', { gone: [1] }],
    ['done as text', { done: 'yes' }],
    ['101 entries in held', { held: Array.from({ length: 101 }, () => 'x') }],
    ['101 entries in gone', { gone: Array.from({ length: 101 }, (_v, i) => `n${i}`) }],
    ['101 entries in orphaned', { orphaned: Array.from({ length: 101 }, (_v, i) => `n${i}`) }],
  ])('%s is BAD_REQUEST', async (_label, body) => {
    const server = await seedSigningServer('a');
    await openRun();
    expect(codeOf(await post(server, body))).toBe('BAD_REQUEST');
    expect(await testDb.reissueNote.count()).toBe(0);
  });

  it('a body that is not an object is BAD_REQUEST', async () => {
    const server = await seedSigningServer('a');
    await openRun();
    expect(codeOf(await post(server, []))).toBe('BAD_REQUEST');
    expect(codeOf(await post(server, 'text'))).toBe('BAD_REQUEST');
  });

  it('the route\'s log lines hold no server id, name, digest or receipt', async () => {
    const server = await seedSigningServer('canary-eu');
    const { receipt, id } = await makeReceipt('canary-name', 'canary-eu');
    await openRun();
    const captured = await captureOutput(async () => {
      await post(server, { held: [receipt, 'x'.repeat(50)], gone: ['canary-name'] });
      await post(server, { gone: ['CANARY INVALID'] });
      await post(server, { done: true });
      await post(server, { done: true, held: [receipt] });
    });
    expect(captured.logs).toContain('/v1/receipts/reissue');
    expectNoMarkers(captured, ['canary-eu', 'canary-name', receipt, id!, 'CANARY INVALID']);
    for (const line of captured.logs.trim().split('\n')) expect(JSON.parse(line)).not.toHaveProperty('server');
  });

  it('every bad receipt of the shared verifier is RECEIPT_INVALID through the route (one verifier, no hand-written second one)', async () => {
    const server = await seedSigningServer('a');
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    const signer = await k1;
    const claims = (over: object = {}) => ({ v: 1, iss: ISSUER, name: 'alice', kind: 'user', sub: 'c'.repeat(32), holder: { server: 'a', kid: holderKid('a') }, ...over });
    const crafted = async (header: { typ: string; kid: string }, payload: object, s: DigestSigner = signer) => signCompactEs256(header, payload, s);
    // High S: the same signature in its other form.
    const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const highS: DigestSigner = {
      kid: signer.kid,
      publicJwk: signer.publicJwk,
      async signDigest(d) {
        const raw = Buffer.from(await signer.signDigest(d));
        raw.set(Buffer.from((N - BigInt(`0x${raw.subarray(32).toString('hex')}`)).toString(16).padStart(64, '0'), 'hex'), 32);
        return raw;
      },
    };
    const [h, p] = receipt.split('.') as [string, string];
    const eddsaHeader = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: RECEIPT_TYP, kid: signer.kid })).toString('base64url');
    const critHeader = Buffer.from(JSON.stringify({ alg: 'ES256', typ: RECEIPT_TYP, kid: signer.kid, crit: ['x'], x: 1 })).toString('base64url');
    const bad: string[] = [
      await crafted({ typ: RECEIPT_TYP, kid: signer.kid }, claims(), highS),
      await crafted({ typ: RECEIPT_TYP, kid: signer.kid }, claims({ extra: 1 })),
      await crafted({ typ: RECEIPT_TYP, kid: signer.kid }, claims({ iat: 1 })),
      await crafted({ typ: 'amalit-change+jwt', kid: signer.kid }, claims()),
      await crafted({ typ: RECEIPT_TYP, kid: signer.kid }, claims({ v: 2 })),
      await crafted({ typ: RECEIPT_TYP, kid: signer.kid }, claims({ kind: 'org' })),
      `${eddsaHeader}.${p}.${receipt.split('.')[2]}`,
      `${critHeader}.${p}.${receipt.split('.')[2]}`,
      `${h}.${p}`,
      `${h}.${p}.`,
      await forgeReceipt({ name: 'alice', server: 'a', issuer: 'https://another-registry.example' }),
      await forgeReceipt({ name: 'alice', server: 'a', signer: await createSoftwareSigner(newP256Jwk()) }),
    ];
    const answer = await post(server, { held: bad });
    expect(answer.status).toBe(200);
    expect(json(answer).held).toEqual(bad.map(() => ({ status: 'refused', code: 'RECEIPT_INVALID' })));
    expect(await testDb.reissueNote.count()).toBe(0);
    // and the one good receipt is noted
    expect(json(await post(server, { held: [receipt] })).held).toEqual([{ status: 'noted' }]);
  });
});

describe(`POST ${PATH} in the judged phase (R14b, amalit-registry#22)`, () => {
  async function judgedApp(env: NodeJS.ProcessEnv = {}) {
    const a = await seedSigningServer('a');
    const b = await seedSigningServer('b');
    const { receipt } = await makeReceipt('alice', 'a');
    await openRun();
    await presentLib('a', { held: [receipt], done: true });
    await presentLib('b', { done: true });
    await judge();
    // A restarted host: its signer is the run's new key.
    const app = testApp({ signer: lastRunSigner(), env });
    const send = async (who: TestServer, body: unknown) => {
      const text = JSON.stringify(body);
      return sendSigned(app, PATH, text, await tokenFor(who, PATH, text));
    };
    return { a, b, receipt, send };
  }

  it('answers a clean held receipt with a new one, not cached, and a linked receipt with `matches`', async () => {
    const { a, b, receipt, send } = await judgedApp();
    const answer = await send(a, { held: [receipt] });
    expect(answer.status).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    const body = json(answer);
    expect(body).toMatchObject({ held: [{ status: 'issued', receipt: expect.any(String) }], done: true, linkedDone: false });
    expect(body.held[0].receipt).not.toBe(receipt);
    expect(json(await send(b, { linked: [receipt], linkedDone: true }))).toEqual({ linked: [{ status: 'matches' }], done: true, linkedDone: true });
  });

  it.each([
    ['101 entries in linked', { linked: Array.from({ length: 101 }, () => 'x') }],
    ['linkedDone as text', { linkedDone: 'yes' }],
    ['gone', { gone: ['alice'] }],
    ['done', { done: true }],
  ])('%s is BAD_REQUEST', async (_label, body) => {
    const { b, send } = await judgedApp();
    expect(codeOf(await send(b, body))).toBe('BAD_REQUEST');
  });

  it('each receipt counts toward the caller\'s signed limit, not each call (Ruth L3, Riana P3-5)', async () => {
    const { b, receipt, send } = await judgedApp({ LIMIT_SIGNED_PER_MINUTE: '10' });
    expect((await send(b, { linked: Array.from({ length: 6 }, () => receipt) })).status).toBe(200);
    const over = await send(b, { linked: Array.from({ length: 5 }, () => receipt) });
    expect([over.status, codeOf(over), over.headers.get('retry-after')]).toEqual([429, 'RATE_LIMITED', '60']);
    // A call of one receipt is one, as any signed call: the limit is spent for this minute.
    expect((await send(b, { linked: [receipt] })).status).toBe(429);
  });

  it('the linked cap is the configured REISSUE_MAX_NOTES_PER_SERVER, through the route (#146 item 6, Coco F1)', async () => {
    const { b, send } = await judgedApp({ REISSUE_MAX_NOTES_PER_SERVER: '1' });
    for (const name of ['l-1', 'l-2']) await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES (${name}, 'active')`;
    const [l1, l2] = await Promise.all(['l-1', 'l-2'].map((name) => forgeReceipt({ name, server: 'a' })));
    expect(json(await send(b, { linked: [l1] })).linked).toEqual([{ status: 'review' }]);
    const over = await send(b, { linked: [l2] });
    expect([over.status, codeOf(over)]).toEqual([409, 'REISSUE_NOTE_LIMIT']);
    expect(await testDb.reissueNote.count({ where: { kind: 'linked' } })).toBe(1);
  });
});

// R15 (amalit-registry#23): POST /v1/receipts/rehome over HTTP.
describe('POST /v1/receipts/rehome', () => {
  const REHOME = '/v1/receipts/rehome';
  async function postRehome(server: TestServer, body: unknown) {
    const text = JSON.stringify(body);
    return sendSigned(testApp(), REHOME, text, await tokenFor(server, REHOME, text));
  }
  async function scene(prefix = '') {
    const x = await seedSigningServer(`${prefix}x`);
    const b = await seedSigningServer(`${prefix}b`);
    const { receipt, id } = await makeReceipt(`${prefix}alice`, `${prefix}x`);
    const hop = await hopOf({ servers: { [`${prefix}x`]: x, [`${prefix}b`]: b } }, { from: `${prefix}x`, to: `${prefix}b`, sub: id!, receipt });
    return { x, b, receipt, id: id!, hop };
  }

  it('outside a rehome answers REHOME_CLOSED (409)', async () => {
    const { b, receipt, hop } = await scene();
    const answer = await postRehome(b, { receipt, hops: [hop], storedAt: new Date().toISOString() });
    expect([answer.status, json(answer)]).toEqual([409, { error: { code: 'REHOME_CLOSED' } }]);
  });

  it('a good receipt during another server\'s run is answered as no run is open: the same in every field, no note, no server named (#180)', async () => {
    const { b, receipt, hop } = await scene();
    const body = { receipt, hops: [hop], storedAt: new Date(Date.now() - 1000).toISOString() };
    const whole = (a: Awaited<ReturnType<typeof postRehome>>) => ({
      status: a.status,
      text: a.text,
      headers: [...a.headers.entries()].filter(([k]) => k !== 'date' && k !== 'etag').sort(([p], [q]) => p.localeCompare(q)),
    });
    const noRun = whole(await postRehome(b, body));
    expect([noRun.status, noRun.text]).toEqual([409, JSON.stringify({ error: { code: 'REHOME_CLOSED' } })]);
    await seedSigningServer('y');
    await revoke('y');
    await openRehomeRun('y');
    const otherRun = whole(await postRehome(b, body));
    expect(otherRun).toEqual(noRun);
    expect(await testDb.rehomeNote.count()).toBe(0);
    // A receipt that does not verify during a run is RECEIPT_INVALID, and with no run open the run check, which is first, answers REHOME_CLOSED.
    const bad = await postRehome(b, { ...body, receipt: `${receipt.slice(0, -4)}AAAA` });
    expect([bad.status, codeOf(bad)]).toEqual([400, 'RECEIPT_INVALID']);
    await testDb.$executeRaw`DELETE FROM rehome_runs`;
    const badNoRun = await postRehome(b, { ...body, receipt: `${receipt.slice(0, -4)}AAAA` });
    expect([badNoRun.status, codeOf(badNoRun)]).toEqual([409, 'REHOME_CLOSED']);
  });

  it('notes, then issues after the operator approved; the answer is not cached', async () => {
    const { b, receipt, hop } = await scene();
    await revoke('x');
    await openRehomeRun();
    const body = { receipt, hops: [hop], storedAt: new Date(Date.now() - 1000).toISOString() };
    const first = await postRehome(b, body);
    expect([first.status, json(first)]).toEqual([200, { status: 'noted' }]);
    await testDb.rehomeNote.updateMany({ data: { verdict: 'approved' } });
    const second = await postRehome(b, body);
    expect(second.status).toBe(200);
    expect(json(second).status).toBe('issued');
    expect(second.headers.get('cache-control')).toBe('no-store');
  });

  it.each([
    ['no hops', { hops: [] }],
    ['nine hops', { hops: Array.from({ length: 9 }, () => 'a.b.c') }],
    ['an unknown member', { extra: 1 }],
    ['no storedAt', { storedAt: undefined }],
  ])('%s is BAD_REQUEST', async (_label, over) => {
    const { b, receipt, hop } = await scene();
    await revoke('x');
    await openRehomeRun();
    expect(codeOf(await postRehome(b, { receipt, hops: [hop], storedAt: new Date(Date.now() - 1000).toISOString(), ...over }))).toBe('BAD_REQUEST');
  });

  it('the route\'s log lines hold no server, name or receipt', async () => {
    const { b, receipt, id, hop } = await scene('canary-');
    await revoke('canary-x');
    await openRehomeRun('canary-x');
    const captured = await captureOutput(async () => {
      await postRehome(b, { receipt, hops: [hop], storedAt: new Date(Date.now() - 1000).toISOString() });
      await postRehome(b, { receipt, hops: ['x.y.z'], storedAt: new Date().toISOString() });
    });
    expect(captured.logs).toContain(REHOME);
    expectNoMarkers(captured, ['canary-x', 'canary-b', 'canary-alice', receipt, id, hop]);
    for (const line of captured.logs.trim().split('\n')) expect(JSON.parse(line)).not.toHaveProperty('server');
  });
});
