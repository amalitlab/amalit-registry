/**
 * amalit-registry#152 at the route: `POST /v1/names/reserve` hands the reserve the calling server's `can_claim_platform_roots` (read with the
 * request's authentication). Only the server the operator set it on reserves `hadronmemory.com` and `amalit.ai`; everyone else, and it for
 * every other platform name, gets `NAME_TAKEN`.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { testApp } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { codeOf, sendSigned, seedSigningServer, tokenFor, type TestServer } from '../test/signed.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

async function reserve(server: TestServer, name: string) {
  const text = JSON.stringify({ name });
  return sendSigned(testApp(), '/v1/names/reserve', text, await tokenFor(server, '/v1/names/reserve', text));
}

describe('POST /v1/names/reserve of a platform name (#152)', () => {
  it('the server the operator named reserves hadronmemory.com and amalit.ai; another server, and the named one for any other platform name, is refused', async () => {
    const named = await seedSigningServer('eu');
    const ordinary = await seedSigningServer('us');
    await testDb.server.update({ where: { id: 'eu' }, data: { canClaimPlatformRoots: true } });
    for (const name of ['hadronmemory.com', 'amalit.ai']) {
      expect((await reserve(named, name)).status).toBe(200);
      const refused = await reserve(ordinary, name);
      expect(refused.status).toBe(409);
      expect(codeOf(refused)).toBe('NAME_TAKEN');
    }
    for (const name of ['us.amalit.ai', 'amalit.com']) {
      const refused = await reserve(named, name);
      expect(refused.status).toBe(409);
      expect(codeOf(refused)).toBe('NAME_TAKEN');
    }
  });

  it('with no server named, every server is refused both names', async () => {
    const eu = await seedSigningServer('eu');
    for (const name of ['hadronmemory.com', 'amalit.ai']) expect(codeOf(await reserve(eu, name))).toBe('NAME_TAKEN');
  });
});
