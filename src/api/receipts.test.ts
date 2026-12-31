/** R14a (amalit-registry#21): `POST /v1/receipts/reissue` over HTTP, with signed requests and the real app. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { signCompactEs256 } from '../lib/signCompact.js';
import { RECEIPT_TYP } from '../lib/receipt.js';
import { createSoftwareSigner, type DigestSigner } from '../lib/signer.js';
import { testApp } from '../test/app.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { forgeReceipt, holderKid, ISSUER, k1, makeReceipt, openRun, seedRegistry } from '../test/reissueFixtures.js';
import { newP256Jwk } from '../test/keys.js';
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
    const run = await openRun();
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
      await forgeReceipt({ name: 'alice', server: 'a', signer: run.k2 }),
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
