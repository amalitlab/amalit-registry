import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepJob } from '../jobs/sweep.js';
import { resetDb, testDb } from '../test/db.js';
import { codeOf, seedSigningServer, sendSigned, signedApp, tokenFor } from '../test/signed.js';
import { REQUEST_ID_KEPT_SECONDS } from './authenticateServer.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const ECHO = '/v1/test/echo';
const BODY = JSON.stringify({ n: 1 });

async function dbNow(): Promise<number> {
  const [row] = await testDb.$queryRaw<{ s: number }[]>`SELECT extract(epoch FROM now())::float8 AS s`;
  return Number(row!.s);
}

describe('the replay guard', () => {
  it('a signed request sent twice is refused', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp();
    const token = await tokenFor(eu, ECHO, BODY);
    expect((await sendSigned(app, ECHO, BODY, token)).status).toBe(204);
    const second = await sendSigned(app, ECHO, BODY, token);
    expect(second.status).toBe(401);
    expect(codeOf(second)).toBe('REQUEST_REPLAYED');
  });

  it('also through a second host', async () => {
    const eu = await seedSigningServer('eu');
    const token = await tokenFor(eu, ECHO, BODY);
    expect((await sendSigned(signedApp(), ECHO, BODY, token)).status).toBe(204);
    expect(codeOf(await sendSigned(signedApp(), ECHO, BODY, token))).toBe('REQUEST_REPLAYED');
  });

  it('the same body signed anew passes', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp();
    expect((await sendSigned(app, ECHO, BODY, await tokenFor(eu, ECHO, BODY))).status).toBe(204);
    expect((await sendSigned(app, ECHO, BODY, await tokenFor(eu, ECHO, BODY))).status).toBe(204);
  });

  it('a spent id is deleted after its window; a row still inside its window stays', async () => {
    const eu = await seedSigningServer('eu');
    const app = signedApp();
    await sendSigned(app, ECHO, BODY, await tokenFor(eu, ECHO, BODY));
    await sendSigned(app, ECHO, BODY, await tokenFor(eu, ECHO, BODY));
    const [spent, kept] = await testDb.requestId.findMany({ orderBy: { jti: 'asc' } });
    await testDb.$executeRaw`UPDATE request_ids SET expires_at = now() - interval '1 second' WHERE jti = ${spent!.jti}`;
    await sweepJob(testDb).run();
    expect((await testDb.requestId.findMany()).map((r) => r.jti)).toEqual([kept!.jti]);
  });

  it('the row holds the id and its expiry only, kept 120 seconds after exp', async () => {
    const eu = await seedSigningServer('eu');
    const now = new Date(Math.floor(await dbNow()) * 1000);
    await sendSigned(signedApp(), ECHO, BODY, await tokenFor(eu, ECHO, BODY, { now }));
    const [row] = await testDb.$queryRaw<Record<string, unknown>[]>`SELECT * FROM request_ids`;
    expect(Object.keys(row!).sort()).toEqual(['expires_at', 'jti']);
    expect((row!.expires_at as Date).getTime()).toBe(now.getTime() + (60 + REQUEST_ID_KEPT_SECONDS) * 1000);
  });

  it('with the cached clock one second behind and the row swept, the second send is refused (condition 1)', async () => {
    const eu = await seedSigningServer('eu');
    // A token whose exp is between 60 and 61 seconds before the database's real clock N: the real clock refuses it,
    // but a cached clock one second behind (N - 1) still lets it through step 5.
    const N = await dbNow();
    const exp = Math.floor(N) - 60;
    const app = signedApp({ clock: async () => N - 1 });
    const token = await tokenFor(eu, ECHO, BODY, { now: new Date((exp - 60) * 1000) });
    expect((await sendSigned(app, ECHO, BODY, token)).status).toBe(204);
    // The sweep runs at the real clock, now at or past exp + 60.
    await sweepJob(testDb).run();
    expect(codeOf(await sendSigned(app, ECHO, BODY, token))).toBe('REQUEST_REPLAYED');
  });
});
