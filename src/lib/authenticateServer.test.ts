import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { CompactSign } from 'jose';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { testDb, resetDb } from '../test/db.js';
import { call } from '../test/http.js';
import { AUDIENCE, addSigningKey, codeOf, seedSigningServer, sendSigned, signedApp, tokenFor, type TestServer } from '../test/signed.js';
import { authenticateServer } from './authenticateServer.js';
import { liftServerSuspension } from './liftServerSuspension.js';
import { suspendServer } from './suspendServer.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const ECHO = '/v1/test/echo';
const BODY = JSON.stringify({ hello: 'world' });

/** A clock that stands still at `seconds`, as the database's clock seen by `authenticateServer`. */
const fixedClock = (seconds: number) => async () => seconds;

async function dbNow(): Promise<number> {
  const [row] = await testDb.$queryRaw<{ s: number }[]>`SELECT extract(epoch FROM now())::float8 AS s`;
  return Number(row!.s);
}

/** A token over any claims and header, signed by `server` unless another key is given. */
async function craft(
  server: TestServer,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
  key: Parameters<CompactSign['sign']>[0] = server.privateKey,
): Promise<string> {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(claims)))
    .setProtectedHeader({ alg: 'EdDSA', typ: 'amalit-request+jwt', kid: server.kid, ...header } as never)
    .sign(key);
}

async function goodClaims(server: TestServer, over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const iat = Math.floor(await dbNow());
  return {
    v: 1,
    iss: server.serverId,
    aud: AUDIENCE,
    htm: 'POST',
    htu: ECHO,
    bh: createHash('sha256').update(BODY).digest('base64url'),
    iat,
    exp: iat + 60,
    jti: randomBytes(16).toString('base64url'),
    ...over,
  };
}

async function send(token: string, opts: { path?: string; body?: string } = {}): Promise<string | null> {
  return codeOf(await sendSigned(signedApp(), opts.path ?? ECHO, opts.body ?? BODY, token));
}

describe('authenticateServer', () => {
  it('a valid signed request passes', async () => {
    const eu = await seedSigningServer('eu');
    const answer = await sendSigned(signedApp(), ECHO, BODY, await tokenFor(eu, ECHO, BODY));
    expect(answer.status).toBe(204);
  });

  it('a request without a body passes, its bh over zero bytes', async () => {
    const eu = await seedSigningServer('eu');
    const token = await tokenFor(eu, ECHO, '');
    const answer = await call(signedApp(), 'POST', ECHO, { headers: { authorization: `Amalit-Server ${token}` } });
    expect(answer.status).toBe(204);
  });

  describe('REQUEST_SIGNATURE_INVALID', () => {
    it('a changed body', async () => {
      const eu = await seedSigningServer('eu');
      expect(await send(await tokenFor(eu, ECHO, BODY), { body: JSON.stringify({ hello: 'there' }) })).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('the same object written with other bytes', async () => {
      const eu = await seedSigningServer('eu');
      expect(await send(await tokenFor(eu, ECHO, BODY), { body: JSON.stringify({ hello: 'world' }, null, 2) })).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('a wrong path', async () => {
      const eu = await seedSigningServer('eu');
      expect(await send(await tokenFor(eu, '/v1/test/other', BODY))).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('a changed query string', async () => {
      const eu = await seedSigningServer('eu');
      expect(await send(await tokenFor(eu, `${ECHO}?a=1`, BODY), { path: `${ECHO}?a=2` })).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('a wrong method', async () => {
      const eu = await seedSigningServer('eu');
      expect(await send(await tokenFor(eu, ECHO, BODY, { method: 'PUT' }))).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('another aud', async () => {
      const eu = await seedSigningServer('eu');
      expect(await send(await tokenFor(eu, ECHO, BODY, { registryUrl: 'https://registry.example.test' }))).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('a wrong typ (amalit-hop+jwt)', async () => {
      const eu = await seedSigningServer('eu');
      expect(await send(await craft(eu, await goodClaims(eu), { typ: 'amalit-hop+jwt' }))).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('a token signed ES256', async () => {
      const eu = await seedSigningServer('eu');
      const p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
      expect(await send(await craft(eu, await goodClaims(eu), { alg: 'ES256' }, p256))).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('alg none', async () => {
      const eu = await seedSigningServer('eu');
      const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
      const head = b64({ alg: 'none', typ: 'amalit-request+jwt', kid: eu.kid });
      const claims = b64(await goodClaims(eu));
      expect(await send(`${head}.${claims}.`)).toBe('REQUEST_SIGNATURE_INVALID');
      expect(await send(`${head}.${claims}.AAAA`)).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('a kid in no server_keys row, no kid, and not a JWS at all', async () => {
      const eu = await seedSigningServer('eu');
      expect(await send(await craft(eu, await goodClaims(eu), { kid: 'unknown-kid' }))).toBe('REQUEST_SIGNATURE_INVALID');
      expect(await send(await craft(eu, await goodClaims(eu), { kid: undefined }))).toBe('REQUEST_SIGNATURE_INVALID');
      expect(await send('not-a-token')).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('a signature by another key than the kid names', async () => {
      const eu = await seedSigningServer('eu');
      const other = await addSigningKey('eu');
      expect(await send(await craft(eu, await goodClaims(eu), {}, other.privateKey))).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('a key of server A cannot sign as server B', async () => {
      const a = await seedSigningServer('a');
      await seedSigningServer('b');
      expect(await send(await tokenFor(a, ECHO, BODY, { serverId: 'b' }))).toBe('REQUEST_SIGNATURE_INVALID');
    });

    it('malformed claims: no jti, a v other than 1', async () => {
      const eu = await seedSigningServer('eu');
      expect(await send(await craft(eu, await goodClaims(eu, { jti: undefined })))).toBe('REQUEST_SIGNATURE_INVALID');
      expect(await send(await craft(eu, await goodClaims(eu, { v: 2 })))).toBe('REQUEST_SIGNATURE_INVALID');
    });
  });

  describe('REQUEST_EXPIRED', () => {
    it('an expired token', async () => {
      const eu = await seedSigningServer('eu');
      const now = new Date((await dbNow()) * 1000 - 130_000);
      expect(await send(await tokenFor(eu, ECHO, BODY, { now }))).toBe('REQUEST_EXPIRED');
    });

    it('an exp 120 seconds after iat', async () => {
      const eu = await seedSigningServer('eu');
      const claims = await goodClaims(eu);
      expect(await send(await craft(eu, { ...claims, exp: (claims.iat as number) + 120 }))).toBe('REQUEST_EXPIRED');
    });

    it('a clock 59 seconds off passes; 61 seconds off fails', async () => {
      const eu = await seedSigningServer('eu');
      const N = Math.floor(await dbNow());
      const app = signedApp({ clock: fixedClock(N) });
      const at = (offset: number) => tokenFor(eu, ECHO, BODY, { now: new Date((N + offset) * 1000) });
      const code = async (offset: number) => codeOf(await sendSigned(app, ECHO, BODY, await at(offset)));
      // Ahead: iat up to 60 seconds after the database's clock.
      expect(await code(59)).toBeNull();
      expect(await code(61)).toBe('REQUEST_EXPIRED');
      // Behind: exp (iat + 60) up to 60 seconds before it.
      expect(await code(-119)).toBeNull();
      expect(await code(-121)).toBe('REQUEST_EXPIRED');
    });
  });

  describe('the server and its key', () => {
    it('a retired key and a revoked key: KEY_NOT_ACTIVE', async () => {
      await seedSigningServer('eu');
      const retired = await addSigningKey('eu', 'retired');
      const revoked = await addSigningKey('eu', 'revoked');
      expect(await send(await tokenFor(retired, ECHO, BODY))).toBe('KEY_NOT_ACTIVE');
      expect(await send(await tokenFor(revoked, ECHO, BODY))).toBe('KEY_NOT_ACTIVE');
    });

    it('a pending server: SERVER_NOT_JOINED', async () => {
      const s = await seedSigningServer('eu', 'pending');
      expect(await send(await tokenFor(s, ECHO, BODY))).toBe('SERVER_NOT_JOINED');
    });

    it('a suspended server: SERVER_SUSPENDED', async () => {
      const s = await seedSigningServer('eu', 'suspended');
      expect(await send(await tokenFor(s, ECHO, BODY))).toBe('SERVER_SUSPENDED');
    });

    it('a revoked server, whose key is revoked too: SERVER_REVOKED', async () => {
      const s = await seedSigningServer('eu', 'revoked', 'revoked');
      expect(await send(await tokenFor(s, ECHO, BODY))).toBe('SERVER_REVOKED');
    });

    it('a lifted server passes again', async () => {
      const eu = await seedSigningServer('eu');
      await testDb.$transaction((t) => suspendServer(t, 'eu'));
      expect(await send(await tokenFor(eu, ECHO, BODY))).toBe('SERVER_SUSPENDED');
      await testDb.$transaction((t) => liftServerSuspension(t, 'eu'));
      expect(await send(await tokenFor(eu, ECHO, BODY))).toBeNull();
    });
  });

  it('no header: UNAUTHENTICATED, and another scheme too', async () => {
    const eu = await seedSigningServer('eu');
    const token = await tokenFor(eu, ECHO, BODY);
    const noHeader = await call(signedApp(), 'POST', ECHO, { body: BODY, headers: { 'content-type': 'application/json' } });
    expect(codeOf(noHeader)).toBe('UNAUTHENTICATED');
    const bearer = await call(signedApp(), 'POST', ECHO, { body: BODY, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
    expect(codeOf(bearer)).toBe('UNAUTHENTICATED');
  });

  it('a body the JSON parser does not read is BAD_REQUEST, not taken for an empty one (condition 3)', async () => {
    const eu = await seedSigningServer('eu');
    // Signed as if it had no body: before the check, this passed.
    const token = await tokenFor(eu, ECHO, '');
    const answer = await call(signedApp(), 'POST', ECHO, { body: 'plain text', headers: { 'content-type': 'text/plain', authorization: `Amalit-Server ${token}` } });
    expect(codeOf(answer)).toBe('BAD_REQUEST');
    expect(await testDb.requestId.count()).toBe(0);
  });

  it('a refusal says nothing but its code (U5)', async () => {
    const eu = await seedSigningServer('eu');
    const answer = await sendSigned(signedApp(), ECHO, BODY, await tokenFor(eu, ECHO, BODY, { method: 'PUT' }));
    expect(answer.status).toBe(401);
    expect(JSON.parse(answer.text)).toEqual({ error: { code: 'REQUEST_SIGNATURE_INVALID' } });
  });

  it('a refused request leaves no request id behind', async () => {
    const eu = await seedSigningServer('eu', 'suspended');
    await send(await tokenFor(eu, ECHO, BODY));
    await send(await tokenFor(eu, ECHO, BODY, { method: 'PUT' }));
    expect(await testDb.requestId.count()).toBe(0);
  });

  it('no token, signature or jti reaches a log line, an error report or the console', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp();
    const good = await tokenFor(eu, ECHO, BODY);
    const bad = await tokenFor(eu, ECHO, BODY, { method: 'PUT' });
    const captured = await captureOutput(async () => {
      await sendSigned(app, ECHO, BODY, good);
      await sendSigned(app, ECHO, BODY, good);
      await sendSigned(app, ECHO, BODY, bad);
      await sendSigned(app, '/v1/names/test-echo', BODY, await tokenFor(eu, '/v1/names/test-echo', BODY));
    });
    const parts = (t: string) => t.split('.');
    const jtiOf = (t: string) => (JSON.parse(Buffer.from(parts(t)[1]!, 'base64url').toString()) as { jti: string }).jti;
    expectNoMarkers(captured, [good, bad, parts(good)[2]!, parts(bad)[2]!, jtiOf(good), jtiOf(bad), eu.kid]);
  });

  it('returns the server, its key, can_suspend and its claim limit (PR #55 BLIND)', async () => {
    const eu = await seedSigningServer('eu');
    await testDb.server.update({ where: { id: 'eu' }, data: { canSuspend: true, claimLimitPerDay: 77 } });
    const body = Buffer.from(BODY);
    const header = `Amalit-Server ${await tokenFor(eu, ECHO, BODY)}`;
    expect(await authenticateServer(testDb, { publicUrl: AUDIENCE }, { header, method: 'POST', originalUrl: ECHO, rawBody: body })).toEqual({
      serverId: 'eu',
      kid: eu.kid,
      canSuspend: true,
      canClaimPlatformRoots: false,
      claimLimitPerDay: 77,
    });
  });

  it('the window at its edges: iat exactly 60 ahead and exp exactly 60 behind pass; a lifetime of 61 fails', async () => {
    const eu = await seedSigningServer('eu');
    const N = Math.floor(await dbNow());
    const app = signedApp({ clock: fixedClock(N) });
    const at = async (offset: number) => codeOf(await sendSigned(app, ECHO, BODY, await tokenFor(eu, ECHO, BODY, { now: new Date((N + offset) * 1000) })));
    expect(await at(60)).toBeNull();
    expect(await at(-120)).toBeNull();
    const claims = await goodClaims(eu);
    expect(codeOf(await sendSigned(app, ECHO, BODY, await craft(eu, { ...claims, iat: N, exp: N + 61 })))).toBe('REQUEST_EXPIRED');
  });

  it('the steps in order: claims before the window, the window before the server, the key before the replay', async () => {
    const eu = await seedSigningServer('eu');
    const old = new Date((await dbNow()) * 1000 - 300_000);
    // 4 before 5: an expired token for another method.
    expect(await send(await tokenFor(eu, ECHO, BODY, { now: old, method: 'PUT' }))).toBe('REQUEST_SIGNATURE_INVALID');
    // 5 before 6: an expired token of a suspended server.
    await testDb.$transaction((t) => suspendServer(t, 'eu'));
    expect(await send(await tokenFor(eu, ECHO, BODY, { now: old }))).toBe('REQUEST_EXPIRED');
    await testDb.$transaction((t) => liftServerSuspension(t, 'eu'));
    // 7 before 8: a retired key's token whose jti is already spent.
    const retired = await addSigningKey('eu', 'retired');
    const token = await tokenFor(retired, ECHO, BODY);
    const jti = (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { jti: string }).jti;
    await testDb.$executeRaw`INSERT INTO request_ids (jti, expires_at) VALUES (${jti}, now() + interval '5 minutes')`;
    expect(await send(token)).toBe('KEY_NOT_ACTIVE');
  });
});
