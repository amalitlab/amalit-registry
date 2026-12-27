import { createPrivateKey } from 'node:crypto';
import type { Express } from 'express';
import { beforeEach, afterAll, describe, expect, it } from 'vitest';
import {
  buildHop,
  buildLink,
  generateServerKeyPair,
  receiptHash,
  verifyChain,
  verifyLink,
  type Directory,
} from '../../packages/registry-client/src/index.js';
import { replaceServerKeys } from '../lib/replaceServerKeys.js';
import { testApp } from '../test/app.js';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { codeOf, sampleRoutes, seedSigningServer, sendSigned, tokenFor, type TestServer } from '../test/signed.js';

afterAll(() => testDb.$disconnect());

const KEYS = '/v1/server/keys';
const RETIRE = '/v1/server/keys/retire';
const ECHO = '/v1/test/echo';
const SUB = '0123456789abcdef0123456789abcdef';

let k1: TestServer;
let app: Express;

beforeEach(async () => {
  await resetDb();
  k1 = await seedSigningServer('eu');
  app = testApp({ routes: sampleRoutes });
});

/** A fresh key pair as a signer of server `serverId` (not stored: the route adds it). */
async function newKey(serverId = 'eu'): Promise<{ server: TestServer; publicJwk: Record<string, unknown> }> {
  const pair = await generateServerKeyPair();
  return { server: { serverId, kid: pair.kid, privateKey: createPrivateKey({ key: pair.privateJwk, format: 'jwk' }) }, publicJwk: pair.publicJwk as Record<string, unknown> };
}

async function post(path: string, body: unknown, signer: TestServer = k1, theApp: Express = app) {
  const text = JSON.stringify(body);
  return sendSigned(theApp, path, text, await tokenFor(signer, path, text));
}

const add = (publicJwk: unknown, signer?: TestServer, theApp?: Express) => post(KEYS, { publicJwk }, signer, theApp);
const retire = (kid: string, signer?: TestServer, theApp?: Express) => post(RETIRE, { kid }, signer, theApp);
const echo = async (signer: TestServer) => codeOf(await sendSigned(app, ECHO, '{}', await tokenFor(signer, ECHO, '{}')));
const statesOf = async (serverId = 'eu') =>
  Object.fromEntries((await testDb.serverKey.findMany({ where: { serverId } })).map((k) => [k.kid, k.state]));

async function directoryOf(signer: TestServer): Promise<Directory> {
  const token = await tokenFor(signer, '/v1/directory', '', { method: 'GET' });
  const answer = await call(app, 'GET', '/v1/directory', { headers: { authorization: `Amalit-Server ${token}` } });
  expect(answer.status).toBe(200);
  return JSON.parse(answer.text) as Directory;
}

describe('POST /v1/server/keys and /v1/server/keys/retire (R13)', () => {
  it('a server adds a second key, signs with it, retires the first', async () => {
    const k2 = await newKey();
    const added = await add(k2.publicJwk);
    expect(added.status).toBe(200);
    expect(JSON.parse(added.text)).toEqual({ kid: k2.server.kid });
    expect(await echo(k2.server)).toBeNull();
    const retired = await retire(k1.kid, k2.server);
    expect(retired.status).toBe(204);
    expect(await echo(k1)).toBe('KEY_NOT_ACTIVE');
    expect(await echo(k2.server)).toBeNull();
  });

  it('the directory shows K1 as retired and K2 as active', async () => {
    const k2 = await newKey();
    await add(k2.publicJwk);
    await retire(k1.kid, k2.server);
    const eu = (await directoryOf(k2.server)).servers.find((s) => s.id === 'eu')!;
    expect(Object.fromEntries(eu.keys.map((k) => [k.kid, k.state]))).toEqual({ [k1.kid]: 'retired', [k2.server.kid]: 'active' });
  });

  it('old hops signed with the retired key still verify; a link signed with it is refused at check 1', async () => {
    const claims = { v: 1, iss: 'http://registry.test', name: 'holger', kind: 'user', sub: SUB, holder: { server: 'eu', kid: k1.kid } };
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    // A receipt in form only: `verifyChain` and `buildLink` read it, they do not verify it (check 3 is not reached below).
    const receipt = `${b64({ alg: 'ES256', typ: 'amalit-receipt+jwt', kid: 'x' })}.${b64(claims)}.${'A'.repeat(86)}`;
    const hop = await buildHop({ issuer: 'eu', kid: k1.kid, privateKey: k1.privateKey, audience: 'us', sub: SUB, receipt });
    const link = await buildLink({ issuer: 'eu', kid: k1.kid, privateKey: k1.privateKey, audience: 'us', receipt, earlierHops: [], proof: { m: 'google', value: 'account-1' } });
    const k2 = await newKey();
    await add(k2.publicJwk);
    await retire(k1.kid, k2.server);
    const directory = await directoryOf(k2.server);
    await expect(
      verifyChain({ receipt, claims: { ...claims, sub: SUB } as never, hops: [hop], directory, lastIssuer: 'eu', lastAudience: 'us' }),
    ).resolves.toBeUndefined();
    expect(receiptHash(receipt)).toBeTruthy();
    const refused = await verifyLink(link.token, {
      self: 'us',
      registry: 'http://registry.test',
      directory,
      directoryFetchedAt: new Date(),
      now: new Date(),
      claimJti: async () => true,
      fetchBlocked: async () => [],
      accepts: { google: true, github: true, email: true },
    }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'LINK_INVALID', check: 1 });
  });

  it('retiring the last active key is refused, and the key stays active', async () => {
    const answer = await retire(k1.kid);
    expect(codeOf(answer)).toBe('LAST_ACTIVE_KEY');
    expect(await statesOf()).toEqual({ [k1.kid]: 'active' });
  });

  it('a third active key is refused', async () => {
    await add((await newKey()).publicJwk);
    const answer = await add((await newKey()).publicJwk);
    expect(codeOf(answer)).toBe('KEY_LIMIT_REACHED');
    expect(Object.keys(await statesOf())).toHaveLength(2);
  });

  it("a server cannot retire another server's key", async () => {
    const us = await seedSigningServer('us');
    await add((await newKey()).publicJwk);
    const answer = await retire(us.kid);
    expect(codeOf(answer)).toBe('BAD_REQUEST');
    expect(await statesOf('us')).toEqual({ [us.kid]: 'active' });
  });

  it('a private key, a P-256 key and any other member in the body are BAD_REQUEST, and nothing is stored', async () => {
    const good = (await newKey()).publicJwk;
    const bodies: unknown[] = [
      { ...good, d: 'AAAA' },
      { kty: 'EC', crv: 'P-256', x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU', y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0' },
      { ...good, crv: 'Ed448' },
      { ...good, extra: 1 },
      { ...good, key_ops: ['verify'] },
      { kty: 'OKP', crv: 'Ed25519' },
      { ...good, x: 'not-a-key' },
    ];
    for (const publicJwk of bodies) expect(codeOf(await add(publicJwk)), JSON.stringify(publicJwk)).toBe('BAD_REQUEST');
    expect(codeOf(await post(KEYS, { publicJwk: good, serverId: 'us' }))).toBe('BAD_REQUEST');
    expect(codeOf(await post(KEYS, {}))).toBe('BAD_REQUEST');
    expect(Object.keys(await statesOf())).toEqual([k1.kid]);
  });

  it('an optional kid, alg and use in the JWK are ignored: the kid is the registry\'s own thumbprint', async () => {
    const k2 = await newKey();
    const answer = await add({ ...k2.publicJwk, kid: 'mine', alg: 'EdDSA', use: 'sig' });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ kid: k2.server.kid });
  });

  it('a retire body holds a kid and nothing else', async () => {
    const k2 = await newKey();
    await add(k2.publicJwk);
    for (const body of [{}, { kid: 5 }, { kid: k1.kid, serverId: 'us' }, { kid: 'short' }]) {
      expect(codeOf(await post(RETIRE, body, k2.server)), JSON.stringify(body)).toBe('BAD_REQUEST');
    }
    expect(await statesOf()).toEqual({ [k1.kid]: 'active', [k2.server.kid]: 'active' });
  });

  it('a server may retire the key it signs with, when another is active', async () => {
    const k2 = await newKey();
    await add(k2.publicJwk);
    expect((await retire(k1.kid, k1)).status).toBe(204);
    expect(await statesOf()).toEqual({ [k1.kid]: 'retired', [k2.server.kid]: 'active' });
  });

  it('the same kid cannot be added twice, nor a kid that another server holds', async () => {
    const k2 = await newKey();
    expect((await add(k2.publicJwk)).status).toBe(200);
    // One active key left, so the key limit is not what answers.
    expect((await retire(k1.kid, k2.server)).status).toBe(204);
    expect(codeOf(await add(k2.publicJwk, k2.server))).toBe('BAD_REQUEST');
    const us = await seedSigningServer('us');
    const other = await newKey('us');
    expect((await add(other.publicJwk, us)).status).toBe(200);
    expect(codeOf(await add(other.publicJwk, k2.server))).toBe('BAD_REQUEST');
    expect(Object.keys(await statesOf('us'))).toHaveLength(2);
  });

  it('stolen key, over HTTP: the operator\'s replacement leaves the real server in and the thief out', async () => {
    // The server holds K1 and a partner P; the thief, holding K1, retires P and adds its own key T.
    const partner = await newKey();
    expect((await add(partner.publicJwk)).status).toBe(200);
    const t = await newKey();
    expect((await retire(partner.server.kid, k1)).status).toBe(204);
    expect((await add(t.publicJwk, k1)).status).toBe(200);
    expect(await echo(t.server)).toBeNull();
    // The operator adds K2 and revokes T and K1.
    const k2 = await newKey();
    await testDb.$transaction((tx) => replaceServerKeys(tx, { serverId: 'eu', newPublicJwk: k2.publicJwk, revoke: [t.server.kid, k1.kid], retire: [], keep: [partner.server.kid] }));
    expect(await echo(k2.server)).toBeNull();
    expect(await echo(t.server)).toBe('KEY_NOT_ACTIVE');
    expect(await echo(k1)).toBe('KEY_NOT_ACTIVE');
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).state).toBe('joined');
    expect(codeOf(await retire(k2.server.kid, t.server))).toBe('KEY_NOT_ACTIVE');
    expect((await statesOf())[k2.server.kid]).toBe('active');
  });

  it('a suspended server cannot add or retire a key', async () => {
    await resetDb();
    const eu = await seedSigningServer('eu', 'suspended');
    const k2 = await newKey();
    expect(codeOf(await add(k2.publicJwk, eu))).toBe('SERVER_SUSPENDED');
    expect(codeOf(await retire(eu.kid, eu))).toBe('SERVER_SUSPENDED');
    expect(await statesOf()).toEqual({ [eu.kid]: 'active' });
  });

  /**
   * The operator revokes `kid` between the request's signature check and the route's transaction: the first `$transaction` of the
   * proxy revokes it by SQL, then runs. Only `callerKid` (taken from the signed request) closes that gap.
   */
  const revokedBeforeTransaction = (kid: string): Express => {
    let armed = true;
    const db = new Proxy(testDb, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
        return async (...args: unknown[]) => {
          if (armed) {
            armed = false;
            await target.serverKey.update({ where: { kid }, data: { state: 'revoked' } });
          }
          return (target.$transaction as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
    return testApp({ db, routes: sampleRoutes });
  };

  it('a key revoked between the signature check and the transaction can neither add nor retire (callerKid, over HTTP)', async () => {
    const racing = revokedBeforeTransaction(k1.kid);
    const k2 = await newKey();
    expect(codeOf(await add(k2.publicJwk, k1, racing))).toBe('KEY_NOT_ACTIVE');
    expect(await statesOf()).toEqual({ [k1.kid]: 'revoked' });

    await resetDb();
    k1 = await seedSigningServer('eu');
    const partner = await newKey();
    expect((await add(partner.publicJwk)).status).toBe(200);
    const racingRetire = revokedBeforeTransaction(k1.kid);
    expect(codeOf(await retire(partner.server.kid, k1, racingRetire))).toBe('KEY_NOT_ACTIVE');
    expect((await statesOf())[partner.server.kid]).toBe('active');
  });

  it('no operator event is written by these routes', async () => {
    const k2 = await newKey();
    await add(k2.publicJwk);
    await retire(k1.kid, k2.server);
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('the log lines hold the server id and no key material', async () => {
    const k2 = await newKey();
    const bad = { kty: 'OKP', crv: 'Ed25519', x: 'CANARY-NOT-A-KEY-9f3a' };
    const captured = await captureOutput(async () => {
      await add(k2.publicJwk);
      await add(bad);
      await retire(k1.kid, k2.server);
    });
    const lines = captured.logs.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const routeLines = lines.filter((l) => l.route === KEYS || l.route === RETIRE);
    expect(routeLines.length).toBe(3);
    for (const l of routeLines) expect(l.server).toBe('eu');
    expectNoMarkers(captured, [String(k2.publicJwk.x), 'CANARY-NOT-A-KEY-9f3a', k2.server.kid, k1.kid]);
  });

  const olderThanADay = (...kids: string[]) =>
    testDb.$executeRaw`UPDATE server_keys SET created_at = now() - interval '25 hours' WHERE kid = ANY(${kids})`;

  it('a daily limit on the keys created for a server: a call over it answers RATE_LIMITED with Retry-After 86400', async () => {
    await olderThanADay(k1.kid); // the seeded key is not today's
    const limited = testApp({ env: { LIMIT_KEYS_PER_DAY: '2' }, routes: sampleRoutes });
    const k2 = await newKey();
    expect((await add(k2.publicJwk, k1, limited)).status).toBe(200);
    expect((await retire(k1.kid, k2.server, limited)).status).toBe(204);
    const k3 = await newKey();
    expect((await add(k3.publicJwk, k2.server, limited)).status).toBe(200);
    expect((await retire(k2.server.kid, k3.server, limited)).status).toBe(204);
    const k4 = await newKey();
    const over = await add(k4.publicJwk, k3.server, limited);
    expect(codeOf(over)).toBe('RATE_LIMITED');
    expect(over.headers.get('retry-after')).toBe('86400');
    expect((await statesOf())[k4.server.kid]).toBeUndefined();
    // The limit is on adding: a retire and any other signed call still work.
    expect(await echo(k3.server)).toBeNull();
    // A restart (a new app, a new host) does not clear it: it is counted from the stored keys.
    const restarted = testApp({ env: { LIMIT_KEYS_PER_DAY: '2' }, routes: sampleRoutes });
    expect(codeOf(await add(k4.publicJwk, k3.server, restarted))).toBe('RATE_LIMITED');
    // 23 hours old still counts; the day moves on only once they are older than 24 hours.
    await testDb.$executeRaw`UPDATE server_keys SET created_at = now() - interval '23 hours' WHERE kid = ANY(${[k2.server.kid, k3.server.kid]})`;
    expect(codeOf(await add(k4.publicJwk, k3.server, restarted))).toBe('RATE_LIMITED');
    // The day moves on: once those keys are older than 24 hours the server may add again.
    await olderThanADay(k2.server.kid, k3.server.kid);
    expect((await add(k4.publicJwk, k3.server, restarted)).status).toBe(200);
  });

  it('the limit is per server: one server over it does not stop another', async () => {
    await olderThanADay(k1.kid);
    const us = await seedSigningServer('us');
    await olderThanADay(us.kid);
    const limited = testApp({ env: { LIMIT_KEYS_PER_DAY: '1' }, routes: sampleRoutes });
    const ka = await newKey();
    expect((await add(ka.publicJwk, k1, limited)).status).toBe(200);
    expect((await retire(k1.kid, ka.server, limited)).status).toBe(204);
    expect(codeOf(await add((await newKey()).publicJwk, ka.server, limited))).toBe('RATE_LIMITED');
    expect((await add((await newKey('us')).publicJwk, us, limited)).status).toBe(200);
  });

  it('a refused call uses no place: a bad body and KEY_LIMIT_REACHED leave the day as it was', async () => {
    await olderThanADay(k1.kid);
    const limited = testApp({ env: { LIMIT_KEYS_PER_DAY: '2' }, routes: sampleRoutes });
    expect(codeOf(await add({ kty: 'EC' }, k1, limited))).toBe('BAD_REQUEST');
    const k2 = await newKey();
    expect((await add(k2.publicJwk, k1, limited)).status).toBe(200);
    // Two keys are active: the key limit answers, not the day's.
    expect(codeOf(await add((await newKey()).publicJwk, k1, limited))).toBe('KEY_LIMIT_REACHED');
    expect((await retire(k1.kid, k2.server, limited)).status).toBe(204);
    const k3 = await newKey();
    expect((await add(k3.publicJwk, k2.server, limited)).status).toBe(200);
    expect(await retire(k2.server.kid, k3.server, limited).then((a) => a.status)).toBe(204);
    expect(codeOf(await add((await newKey()).publicJwk, k3.server, limited))).toBe('RATE_LIMITED');
  });

  it('an x of another length is refused by the route before any transaction opens (the route\'s own check, not addServerKey\'s)', async () => {
    let opened = 0;
    const counting = new Proxy(testDb, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
        return (...args: unknown[]) => {
          opened++;
          return (target.$transaction as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
    const counted = testApp({ db: counting, routes: sampleRoutes });
    expect(codeOf(await add({ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(44) }, k1, counted))).toBe('BAD_REQUEST');
    expect(codeOf(await add({ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(42) }, k1, counted))).toBe('BAD_REQUEST');
    expect(codeOf(await add({ kty: 'OKP', crv: 'Ed25519', x: 'A'.repeat(100_000) }, k1, counted))).toBe('BAD_REQUEST');
    expect(opened).toBe(0);
    // The control: a well-formed key does open one, so the counter is wired to the route's transaction.
    expect((await add((await newKey()).publicJwk, k1, counted)).status).toBe(200);
    expect(opened).toBe(1);
  });
});
