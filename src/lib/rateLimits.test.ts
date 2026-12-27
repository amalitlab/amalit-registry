import type { Router } from 'express';
import type { Request } from 'express';
import { CompactSign } from 'jose';
import { failedSignatureLimit, IN_FLIGHT_FACTOR } from './rateLimits.js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { SignedRoutes } from '../app.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { testApp } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { codeOf, sampleRoutes, seedSigningServer, sendSigned, signedApp, tokenFor, type TestServer } from '../test/signed.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const ECHO = '/v1/test/echo';
const BODY = JSON.stringify({ n: 1 });

/** Behind one proxy, so a test can choose the client address with `X-Forwarded-For`. */
const fromProxy = (env: NodeJS.ProcessEnv) => ({ TRUST_PROXY_HOPS: '1', ...env });
const from = (address: string) => ({ 'x-forwarded-for': address });

async function good(app: ReturnType<typeof signedApp>, server: TestServer, address = '203.0.113.1') {
  return sendSigned(app, ECHO, BODY, await tokenFor(server, ECHO, BODY), from(address));
}
async function bad(app: ReturnType<typeof signedApp>, server: TestServer, address = '203.0.113.1') {
  return sendSigned(app, ECHO, BODY, await tokenFor(server, ECHO, BODY, { method: 'PUT' }), from(address));
}

describe('the rate limits', () => {
  it('a per-minute limit holds on each host', async () => {
    const eu = await seedSigningServer('eu');
    const env = { LIMIT_SIGNED_PER_MINUTE: '3' };
    const first = signedApp({ env });
    for (let i = 0; i < 3; i++) expect((await good(first, eu)).status).toBe(204);
    const over = await good(first, eu);
    expect(over.status).toBe(429);
    expect(codeOf(over)).toBe('RATE_LIMITED');
    expect(over.headers.get('retry-after')).toBe('60');
    const second = signedApp({ env });
    for (let i = 0; i < 3; i++) expect((await good(second, eu)).status).toBe(204);
  });

  it('the signed limit counts by server, not by address', async () => {
    const a = await seedSigningServer('a');
    const b = await seedSigningServer('b');
    const app = signedApp({ env: { LIMIT_SIGNED_PER_MINUTE: '1' } });
    expect((await good(app, a)).status).toBe(204);
    expect((await good(app, b)).status).toBe(204);
    expect(codeOf(await good(app, a))).toBe('RATE_LIMITED');
  });

  it('a failed signature is counted against the client address', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp({ env: fromProxy({ LIMIT_BAD_SIGNATURE_PER_MINUTE: '2' }) });
    expect(codeOf(await bad(app, eu))).toBe('REQUEST_SIGNATURE_INVALID');
    expect(codeOf(await bad(app, eu))).toBe('REQUEST_SIGNATURE_INVALID');
    const third = await good(app, eu);
    expect(third.status).toBe(429);
    expect(codeOf(third)).toBe('RATE_LIMITED');
    expect(third.headers.get('retry-after')).toBe('60');
    expect((await good(app, eu, '203.0.113.2')).status).toBe(204);
  });

  it('requests that pass are not counted as failed signatures', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp({ env: fromProxy({ LIMIT_BAD_SIGNATURE_PER_MINUTE: '1' }) });
    for (let i = 0; i < 5; i++) expect((await good(app, eu)).status).toBe(204);
    expect(codeOf(await bad(app, eu))).toBe('REQUEST_SIGNATURE_INVALID');
    expect(codeOf(await good(app, eu))).toBe('RATE_LIMITED');
  });

  it('an internal failure is not counted as a failed signature (condition 4)', async () => {
    const eu = await seedSigningServer('eu');
    let broken = true;
    // The database fails the key lookup while `broken`; every other call goes through.
    const db = new Proxy(testDb, {
      get(target, prop, receiver) {
        if (prop !== 'serverKey') return Reflect.get(target, prop, receiver);
        return new Proxy(target.serverKey, {
          get(keys, name, r) {
            if (name === 'findUnique' && broken) return () => Promise.reject(new Error('database unavailable'));
            return Reflect.get(keys, name, r);
          },
        });
      },
    }) as PrismaClient;
    const app = signedApp({ env: fromProxy({ LIMIT_BAD_SIGNATURE_PER_MINUTE: '1' }), db });
    expect(codeOf(await good(app, eu))).toBe('INTERNAL');
    expect(codeOf(await good(app, eu))).toBe('INTERNAL');
    broken = false;
    expect((await good(app, eu)).status).toBe(204);
  });

  it('an IPv6 client is one /56, not as many addresses as it likes (condition 6)', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp({ env: fromProxy({ LIMIT_BAD_SIGNATURE_PER_MINUTE: '1' }) });
    expect(codeOf(await bad(app, eu, '2001:db8:0:1::1'))).toBe('REQUEST_SIGNATURE_INVALID');
    // Another address of the same /56.
    expect(codeOf(await good(app, eu, '2001:db8:0:2::7'))).toBe('RATE_LIMITED');
    // Another /56.
    expect((await good(app, eu, '2001:db8:1::1')).status).toBe(204);
  });

  it('public routes are limited per address', async () => {
    const app = testApp({ env: fromProxy({ LIMIT_PUBLIC_PER_MINUTE: '2' }) });
    for (const path of ['/v1/info', '/healthz']) expect((await call(app, 'GET', path, { headers: from('203.0.113.1') })).status).toBe(200);
    const over = await call(app, 'GET', '/.well-known/jwks.json', { headers: from('203.0.113.1') });
    expect(over.status).toBe(429);
    expect(codeOf(over)).toBe('RATE_LIMITED');
    expect(over.headers.get('retry-after')).toBe('60');
    expect((await call(app, 'GET', '/v1/info', { headers: from('203.0.113.2') })).status).toBe(200);
  });

  it("a route's own limit runs after the signed one, and the hourly one answers Retry-After 3600", async () => {
    const eu = await seedSigningServer('eu');
    const routes = (router: Router, signed: SignedRoutes) => {
      sampleRoutes(router, signed);
      router.post('/v1/test/suspend', signed.requireServer(signed.limits.suspend), (_req, res) => void res.status(204).end());
    };
    const app = testApp({ env: { LIMIT_SUSPEND_PER_HOUR: '1' }, routes });
    const send = async () => sendSigned(app, '/v1/test/suspend', BODY, await tokenFor(eu, '/v1/test/suspend', BODY));
    expect((await send()).status).toBe(204);
    const over = await send();
    expect(codeOf(over)).toBe('RATE_LIMITED');
    expect(over.headers.get('retry-after')).toBe('3600');
    // The other signed routes are not under that limit.
    expect((await good(app, eu)).status).toBe(204);
  });

  it('a parallel burst of failed signatures is bounded (PR #55 LOCAL F1, SECURITY P3-1)', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp({ env: fromProxy({ LIMIT_BAD_SIGNATURE_PER_MINUTE: '5' }) });
    const tokens = await Promise.all(Array.from({ length: 60 }, () => tokenFor(eu, ECHO, BODY, { method: 'PUT' })));
    const codes = await Promise.all(tokens.map(async (t) => codeOf(await sendSigned(app, ECHO, BODY, t, from('203.0.113.1')))));
    // Four times the limit of 5, written out: a test that read the constant would pass with any value of it.
    expect(codes.filter((c) => c === 'REQUEST_SIGNATURE_INVALID').length).toBeLessThanOrEqual(20);
    expect(codes.filter((c) => c === 'RATE_LIMITED').length).toBeGreaterThanOrEqual(40);
    // The minute is used up: the next one is refused before its check.
    expect(codeOf(await good(app, eu))).toBe('RATE_LIMITED');
  });

  it('31 good requests checked at once from one address all pass at the default limit (PR #55 LOCAL F4)', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp({ env: fromProxy({}) });
    const tokens = await Promise.all(Array.from({ length: 31 }, () => tokenFor(eu, ECHO, BODY)));
    const answers = await Promise.all(tokens.map((t) => sendSigned(app, ECHO, BODY, t, from('203.0.113.1'))));
    expect(answers.map((a) => a.status)).toEqual(Array(31).fill(204));
  });

  it('the gate, step by step: checks in flight up to four times the limit, refusals up to the limit', async () => {
    const limit = failedSignatureLimit(3);
    const req = { ip: '203.0.113.9' } as Request;
    const ends: ((refused: boolean) => Promise<void>)[] = [];
    expect(IN_FLIGHT_FACTOR).toBe(4);
    for (let i = 0; i < 12; i++) ends.push((await limit.begin(req))!);
    expect(await limit.begin(req)).toBeNull();
    for (const end of ends.splice(0)) await end(false);
    // Passed checks leave nothing counted.
    const again = await limit.begin(req);
    expect(again).not.toBeNull();
    await again!(true);
    await again!(true); // a second end is ignored
    for (let i = 0; i < 2; i++) await (await limit.begin(req))!(true);
    expect(await limit.begin(req)).toBeNull();
    expect(await limit.begin({ ip: '203.0.113.10' } as Request)).not.toBeNull();
  });

  it('every refusal counts, not only a bad signature: the issue choice (#7, condition 4)', async () => {
    const eu = await seedSigningServer('eu', 'suspended');
    const app = signedApp({ env: fromProxy({ LIMIT_BAD_SIGNATURE_PER_MINUTE: '1' }) });
    expect(codeOf(await good(app, eu))).toBe('SERVER_SUSPENDED');
    expect(codeOf(await good(app, eu))).toBe('RATE_LIMITED');
  });

  it('a parallel burst of good requests under the limit all pass, and leaves nothing counted', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp({ env: fromProxy({ LIMIT_BAD_SIGNATURE_PER_MINUTE: '20' }) });
    const tokens = await Promise.all(Array.from({ length: 15 }, () => tokenFor(eu, ECHO, BODY)));
    const answers = await Promise.all(tokens.map((t) => sendSigned(app, ECHO, BODY, t, from('203.0.113.1'))));
    expect(answers.map((a) => a.status)).toEqual(Array(15).fill(204));
    for (let i = 0; i < 19; i++) expect(codeOf(await bad(app, eu))).toBe('REQUEST_SIGNATURE_INVALID');
    expect((await good(app, eu)).status).toBe(204);
  });

  it('a kid the database cannot take is a failed signature, not an internal error (PR #55 LOCAL F2)', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp({ env: fromProxy({ LIMIT_BAD_SIGNATURE_PER_MINUTE: '2' }) });
    const token = () =>
      new CompactSign(new TextEncoder().encode('{}')).setProtectedHeader({ alg: 'EdDSA', typ: 'amalit-request+jwt', kid: 'a\u0000b' }).sign(eu.privateKey);
    expect(codeOf(await sendSigned(app, ECHO, BODY, await token(), from('203.0.113.1')))).toBe('REQUEST_SIGNATURE_INVALID');
    expect(codeOf(await sendSigned(app, ECHO, BODY, await token(), from('203.0.113.1')))).toBe('REQUEST_SIGNATURE_INVALID');
    expect(codeOf(await sendSigned(app, ECHO, BODY, await token(), from('203.0.113.1')))).toBe('RATE_LIMITED');
  });
});
