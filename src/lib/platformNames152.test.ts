/**
 * amalit-registry#152 (decision 9 on the rename design, amalit-server#9654; `cor:urn:010:01`): the platform's own names are reserved.
 * `amalit.ai`, `hadronmemory.com`, `us.amalit.ai` and every root that starts with `amalit.` answer `NAME_TAKEN` at reserve and `taken` at
 * check, to every server but one: the server the operator names (`server-set --can-claim-platform-roots`) may claim `hadronmemory.com` and `amalit.ai` (the backfill, and the rename from the one to the other).
 * A name already held keeps working: the rule refuses new claims only.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { namesPlatformHolders } from '../admin/nameScripts.js';
import { serverSet } from '../admin/serverScripts.js';
import { executeAdmin } from '../admin/runAdmin.js';
import { resetDb, testDb } from '../test/db.js';
import { escapeLike, PLATFORM_HOLDER_LIKE_PATTERNS } from './platformNames.js';
import { TEST_SIGNER_JWK } from '../test/app.js';
import { publicOf } from '../test/keys.js';
import { checkNames } from './checkNames.js';
import { commitName } from './commitName.js';
import { confirmName } from './confirmName.js';
import { RegistryError } from './errors.js';
import { IdentityPool } from './identityPool.js';
import { importNames } from './importNames.js';
import { isPlatformReservedName, PLATFORM_CLAIMABLE } from './platformNames.js';
import { platformNameHolders } from './platformNameHolders.js';
import { signReceipt } from './receipt.js';
import { reserveName } from './reserveName.js';
import { newClient, seedServer } from '../test/serverFixtures.js';
import { createSoftwareSigner } from './signer.js';

afterAll(() => testDb.$disconnect());

const ISSUER = 'http://registry.test';
const platform = { serverId: 'platform-server', kid: 'P'.repeat(43) };
const other = { serverId: 'other-server', kid: 'O'.repeat(43) };
const signerPromise = createSoftwareSigner(TEST_SIGNER_JWK);
const pool = new IdentityPool(testDb);

beforeEach(async () => {
  await resetDb();
  const signer = await signerPromise;
  await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: publicOf(TEST_SIGNER_JWK) as object, state: 'current' } });
  // Two joined servers; the operator has set `can_claim_platform_roots` on the first only (`server-set`).
  await seedServer(testDb, platform.serverId);
  await seedServer(testDb, other.serverId);
  await testDb.server.update({ where: { id: platform.serverId }, data: { canClaimPlatformRoots: true } });
});

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'none';
  } catch (err) {
    return err instanceof RegistryError ? err.code : 'other';
  }
};
const confirm = async (reservation: string, o: { kind?: 'user' | 'org'; caller?: typeof platform; previousReceipt?: string } = {}) =>
  confirmName(
    { db: testDb, signer: await signerPromise, issuer: ISSUER, pool, commitWindowSeconds: 900 },
    { reservation, kind: o.kind ?? 'org', caller: o.caller ?? platform, ...(o.previousReceipt === undefined ? {} : { previousReceipt: o.previousReceipt }) },
  );
const rowOf = async (name: string) => testDb.$queryRaw<{ state: string }[]>`SELECT state::text AS state FROM handles WHERE name = ${name}`.then((r) => r[0]);

/** A name the registry already holds, as it holds `hadronmemory.com` today: an `active` row and the receipt of its holder. */
async function holdAlready(name: string, holder = platform): Promise<string> {
  await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES (${name}, 'active')`;
  return signReceipt(await signerPromise, ISSUER, { name, kind: 'org', holder: { server: holder.serverId, kid: holder.kid } });
}

const REFUSED = ['amalit.ai', 'hadronmemory.com', 'us.amalit.ai', 'amalit.com', 'amalit.eu.example', 'amalit.x', 'amalit.a.b.c.d', 'amalit.baragaun.com', 'amalit.micromentor.org', 'x.amalit.ai', 'eu.amalit.ai', 'foo.amalit.com', 'a.b.amalit.c.d'];
const NEAR_MISSES = ['amalit', 'amalitlab', 'amalit-ai', 'amalit_com', 'ai.amalit', 'amalitx.com', 'hadronmemory.org', 'us.amalit', 'myamalit.com', 'x.amalitlab.com', 'foo.amalit', 'xamalit.ai'];

describe('which names the rule covers', () => {
  it.each(REFUSED)('%s is a platform name, in any letter case', (name) => {
    expect(isPlatformReservedName(name)).toBe(true);
    expect(isPlatformReservedName(name.toUpperCase())).toBe(true);
  });
  it.each(NEAR_MISSES)('%s is not', (name) => {
    expect(isPlatformReservedName(name)).toBe(false);
  });
});

describe('reserve', () => {
  it.each(REFUSED)('%s answers NAME_TAKEN to an ordinary server, and writes no row', async (name) => {
    expect(await codeOf(reserveName(testDb, name, 3600))).toBe('NAME_TAKEN');
    expect(await rowOf(name)).toBeUndefined();
  });

  it.each(['hadronmemory.com', 'amalit.ai'])('the named server reserves %s', async (name) => {
    expect(await codeOf(reserveName(testDb, name, 3600, true))).toBe('none');
    expect((await rowOf(name))?.state).toBe('reserved');
  });

  it.each(REFUSED.filter((n) => !PLATFORM_CLAIMABLE.includes(n)))('the named server is refused %s: only the two names are its own', async (name) => {
    expect(await codeOf(reserveName(testDb, name, 3600, true))).toBe('NAME_TAKEN');
    expect(await rowOf(name)).toBeUndefined();
  });

  it('a Unicode lookalike of amalit is NAME_INVALID, never accepted as a near miss (amalit-registry#165)', async () => {
    for (const name of ['x.\u0430malit.ai', 'x.amal\u0131t.ai', 'x.\uff41malit.ai', 'x.amalit\u3002ai', 'x.amalit.ai\u200b']) {
      expect(await codeOf(reserveName(testDb, name, 3600, true))).toBe('NAME_INVALID');
      expect(await rowOf(name)).toBeUndefined();
    }
  });

  it('a mixed-case or upper-case name is NAME_INVALID, as every upper-case name is (nothing lower-cases a name)', async () => {
    for (const name of ['Amalit.AI', 'AMALIT.COM', 'amalit.Com', 'HadronMemory.com']) expect(await codeOf(reserveName(testDb, name, 3600, true))).toBe('NAME_INVALID');
  });

  it.each(NEAR_MISSES)('the near miss %s reserves', async (name) => {
    expect(await codeOf(reserveName(testDb, name, 3600))).toBe('none');
  });

  it('a name already held under the pattern keeps its row and is still refused', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('amalit.old', 'active')`;
    expect(await codeOf(reserveName(testDb, 'amalit.old', 3600, true))).toBe('NAME_TAKEN');
    expect((await rowOf('amalit.old'))?.state).toBe('active');
  });
});

describe('check', () => {
  it('every platform name is taken, amalit.ai included, and a held one is taken too, not active', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('amalit.old', 'active')`;
    const results = await checkNames(testDb, [...REFUSED, 'amalit.old']);
    expect(results.every((r) => 'state' in r && r.state === 'taken')).toBe(true);
  });
  it('the near misses are free', async () => {
    const results = await checkNames(testDb, NEAR_MISSES);
    expect(results.every((r) => 'state' in r && r.state === 'free')).toBe(true);
  });
  it('an upper-case name is NAME_INVALID', async () => {
    expect(await checkNames(testDb, ['Amalit.AI'])).toEqual([{ name: 'Amalit.AI', error: { code: 'NAME_INVALID' } }]);
  });
});

describe('the named server claims the platform names (the backfill and the rename)', () => {
  it('on an empty registry it claims hadronmemory.com, then renames to amalit.ai; the old name is retired, and neither can be claimed after', async () => {
    const first = await reserveName(testDb, 'hadronmemory.com', 3600, true);
    await confirm(first.reservation);
    const { receipt } = await commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation: first.reservation });
    const second = await reserveName(testDb, 'amalit.ai', 3600, true);
    const answer = await confirm(second.reservation, { previousReceipt: receipt });
    expect(answer.commitBy).toBeInstanceOf(Date);
    await commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation: second.reservation });
    expect((await rowOf('amalit.ai'))?.state).toBe('active');
    expect((await rowOf('hadronmemory.com'))?.state).toBe('retired');
    expect(await codeOf(reserveName(testDb, 'hadronmemory.com', 3600, true))).toBe('NAME_TAKEN');
    expect(await codeOf(reserveName(testDb, 'amalit.ai', 3600, true))).toBe('NAME_TAKEN');
  });

  it('on another empty registry it claims amalit.ai directly (its server renamed before it joined)', async () => {
    const { reservation } = await reserveName(testDb, 'amalit.ai', 3600, true);
    await confirm(reservation);
    await commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation });
    expect((await rowOf('amalit.ai'))?.state).toBe('active');
  });

  it('a rename from any other name to amalit.ai is refused, for the named server too, and changes nothing', async () => {
    const receipt = await holdAlready('acme');
    const { reservation } = await reserveName(testDb, 'amalit.ai', 3600, true);
    expect(await codeOf(confirm(reservation, { previousReceipt: receipt }))).toBe('NAME_TAKEN');
    expect((await rowOf('amalit.ai'))?.state).toBe('reserved');
    expect((await rowOf('acme'))?.state).toBe('active');
  });

  it('the receipt of amalit.ai cannot be renamed to hadronmemory.com: the rename runs one way', async () => {
    const receipt = await holdAlready('amalit.ai');
    const { reservation } = await reserveName(testDb, 'hadronmemory.com', 3600, true);
    expect(await codeOf(confirm(reservation, { previousReceipt: receipt }))).toBe('NAME_TAKEN');
  });

  it('another server presenting the hadronmemory.com receipt is not its holder', async () => {
    const receipt = await holdAlready('hadronmemory.com');
    const { reservation } = await reserveName(testDb, 'amalit.ai', 3600, true);
    expect(await codeOf(confirm(reservation, { caller: other, previousReceipt: receipt }))).toBe('NOT_HOLDER');
  });

  // A reservation of a platform name made before the operator withdrew the flag, or planted: the confirm reads the server's row again.
  it.each([
    ['an ordinary server', other, false],
    ['the named server after the operator withdrew the setting', platform, true],
  ])('a reservation row of amalit.ai confirmed by %s is refused at the confirm, nothing signed', async (_label, caller, withdraw) => {
    const { reservation } = await reserveName(testDb, 'amalit.ai', 3600, true);
    if (withdraw) await testDb.server.update({ where: { id: platform.serverId }, data: { canClaimPlatformRoots: false } });
    expect(await codeOf(confirm(reservation, { caller }))).toBe('NAME_TAKEN');
    const row = (await testDb.$queryRaw<{ state: string; confirm_seal: Uint8Array | null }[]>`SELECT state::text AS state, confirm_seal FROM handles WHERE name = 'amalit.ai'`)[0];
    expect(row?.state).toBe('reserved');
    expect(row?.confirm_seal).toBeNull();
  });

  it('a planted reservation of another platform name is refused at the confirm even for the named server', async () => {
    const token = Buffer.alloc(32, 7);
    await testDb.$executeRaw`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at)
      VALUES ('amalit.com', 'reserved', ${createHash('sha256').update(token).digest()}, now() + interval '1 hour')`;
    expect(await codeOf(confirm(token.toString('base64url')))).toBe('NAME_TAKEN');
    expect((await rowOf('amalit.com'))?.state).toBe('reserved');
  });
});

describe('the confirm refuses a platform name as a user (amalit-registry#159)', () => {
  // A user-kind handle is the one kind `presentForRehome` can move to another server, so the named server may not confirm a platform name as one.
  it.each(PLATFORM_CLAIMABLE)('the named server confirming %s as a user answers NAME_TAKEN and changes nothing', async (name) => {
    const { reservation } = await reserveName(testDb, name, 3600, true);
    expect(await codeOf(confirm(reservation, { kind: 'user' }))).toBe('NAME_TAKEN');
    expect((await rowOf(name))?.state).toBe('reserved');
  });

  it('the refusal is the same code a refused name gets, and the same for an ordinary server', async () => {
    const { reservation } = await reserveName(testDb, 'amalit.ai', 3600, true);
    expect(await codeOf(confirm(reservation, { kind: 'user', caller: other }))).toBe('NAME_TAKEN');
  });

  it('the named server still confirms each as an org, and the refused user confirm left the reservation usable', async () => {
    const { reservation } = await reserveName(testDb, 'hadronmemory.com', 3600, true);
    expect(await codeOf(confirm(reservation, { kind: 'user' }))).toBe('NAME_TAKEN');
    expect(await codeOf(confirm(reservation, { kind: 'org' }))).toBe('none');
    await commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation });
    expect((await rowOf('hadronmemory.com'))?.state).toBe('active');
  });

  it('a user rename into amalit.ai is refused too, with the receipt of the held name', async () => {
    const receipt = await holdAlready('hadronmemory.com');
    const { reservation } = await reserveName(testDb, 'amalit.ai', 3600, true);
    expect(await codeOf(confirm(reservation, { kind: 'user', previousReceipt: receipt }))).toBe('NAME_TAKEN');
    expect((await rowOf('amalit.ai'))?.state).toBe('reserved');
    expect((await rowOf('hadronmemory.com'))?.state).toBe('active');
  });

  it('an ordinary name is still confirmed as a user', async () => {
    const { reservation } = await reserveName(testDb, 'alice', 3600);
    expect(await codeOf(confirm(reservation, { kind: 'user', caller: other }))).toBe('none');
  });
});

describe('what the rule leaves alone', () => {
  it('importing names as retired still records a name under the pattern (a former name stays reserved, decision 7)', async () => {
    const result = await testDb.$transaction((tx) => importNames(tx, { names: ['amalit.former'], as: 'retired' }));
    expect(result.invalid ?? []).toEqual([]);
    expect((await rowOf('amalit.former'))?.state).toBe('retired');
  });
});

describe('the preflight', () => {
  it('lists every row the rule now refuses, with its state, and nothing else, and changes nothing', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('amalit.one', 'active'), ('amalit.two', 'retired'), ('hadronmemory.com', 'active'),
      ('us.amalit.ai', 'retired'), ('amalitlab', 'active'), ('x.amalit.ai', 'active'), ('amalit', 'active'), ('myamalit.com', 'active'), ('x.amalitlab.com', 'active'), ('foo.amalit', 'active'), ('a.b.amalit.c.d', 'retired'), ('amalit.x.amalit.y', 'active'), ('xamalit.ai', 'active')`;
    const before = await testDb.handle.count();
    expect(await platformNameHolders(testDb)).toEqual([
      { name: 'a.b.amalit.c.d', state: 'retired' },
      { name: 'amalit.one', state: 'active' },
      { name: 'amalit.two', state: 'retired' },
      { name: 'amalit.x.amalit.y', state: 'active' },
      { name: 'hadronmemory.com', state: 'active' },
      { name: 'us.amalit.ai', state: 'retired' },
      { name: 'x.amalit.ai', state: 'active' },
    ]);
    expect(await testDb.handle.count()).toBe(before);
  });

  it('names-platform-holders prints the rows after ok and writes no operator event', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('amalit.one', 'active')`;
    const out = await executeAdmin(namesPlatformHolders, [], { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' });
    expect(out).toEqual({ code: 0, line: 'ok', more: ['amalit.one active'] });
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('the preflight patterns are built from the one rule, with the LIKE wildcards escaped', () => {
    expect(PLATFORM_HOLDER_LIKE_PATTERNS).toEqual(['amalit.%', '%.amalit.%']);
  });

  it('escapeLike escapes the backslash, % and _ (and nothing else), so a pattern part is matched literally (#172)', () => {
    expect(escapeLike('a_b%c\\d')).toBe('a\\_b\\%c\\\\d');
    expect(escapeLike('%%__')).toBe('\\%\\%\\_\\_');
    expect(escapeLike('%a')).toBe('\\%a');
    expect(escapeLike('amalit.')).toBe('amalit.');
    expect(escapeLike('')).toBe('');
  });

  it('an empty registry lists nothing', async () => {
    expect(await platformNameHolders(testDb)).toEqual([]);
  });
});

describe('the operator names the one server (server-set --can-claim-platform-roots)', () => {
  it('is off for every server by default, and the operator can name one', async () => {
    await seedServer(testDb, 'third');
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'third' } })).canClaimPlatformRoots).toBe(false);
    const out = await executeAdmin(serverSet, ['--id', 'third', '--can-claim-platform-roots', 'false'], { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' });
    expect(out.line).toBe('ok');
  });

  it('a second server is refused with a reason word that names no server, and the first keeps it', async () => {
    const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
    const refused = await executeAdmin(serverSet, ['--id', other.serverId, '--can-claim-platform-roots', 'true'], env);
    expect(refused).toEqual({ code: 1, line: 'failed: platform-claimant-exists' });
    expect((await testDb.server.findUniqueOrThrow({ where: { id: platform.serverId } })).canClaimPlatformRoots).toBe(true);
    expect((await testDb.server.findUniqueOrThrow({ where: { id: other.serverId } })).canClaimPlatformRoots).toBe(false);
  });

  it('moving it is two operator acts; each event names the field, never a value, a platform name or the other server', async () => {
    const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
    expect((await executeAdmin(serverSet, ['--id', platform.serverId, '--can-claim-platform-roots', 'false'], env)).line).toBe('ok');
    expect((await executeAdmin(serverSet, ['--id', other.serverId, '--can-claim-platform-roots', 'true'], env)).line).toBe('ok');
    const events = await testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });
    expect(events).toHaveLength(2);
    for (const e of events) {
      const text = JSON.stringify(e, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
      expect(text).toContain('canClaimPlatformRoots');
      expect(text).not.toMatch(/amalit\.ai|hadronmemory|true|false/);
    }
  });

  it('a value that is not true or false is refused', async () => {
    const out = await executeAdmin(serverSet, ['--id', platform.serverId, '--can-claim-platform-roots', 'yes'], { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' });
    expect(out).toEqual({ code: 1, line: 'failed: setting-invalid' });
  });
});
