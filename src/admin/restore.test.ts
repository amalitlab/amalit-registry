/**
 * R12a (amalit-registry#118): the restore state and the two put-back scripts, `name-restore` and `identity-restore`.
 * The restore state is the setting `RESTORE_STATE=true`, read at start: `POST /v1/names/check` still answers joined servers and every
 * other signed route answers 503; both scripts refuse unless the setting is `true`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { testApp, testConfig } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { call } from '../test/http.js';
import { seedIdentity } from '../test/serverFixtures.js';
import { codeOf, seedSigningServer, sendSigned, tokenFor, type TestServer } from '../test/signed.js';
import { eventShapeError } from '../lib/operatorEventVocabulary.js';
import { holdRestoreState } from '../lib/restoreHost.js';
import { executeAdmin } from './runAdmin.js';
import { identityRestore, nameRestore } from './restoreScripts.js';
import { readFileSync } from 'node:fs';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());
// A host in the restore state (it holds the restore-state lock): the put-back scripts check it, not only their own environment.
let host: Awaited<ReturnType<typeof holdRestoreState>> | null = null;
beforeEach(async () => { host = await holdRestoreState(); });
afterEach(async () => { await host?.release(); host = null; });

const open = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
const restoring = { ...open, RESTORE_STATE: 'true' };
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });
const handle = (name: string) => testDb.handle.findUnique({ where: { name } });
const json = (a: { text: string }) => JSON.parse(a.text) as Record<string, any>;

let eu: TestServer;
async function post(app: ReturnType<typeof testApp>, path: string, body: unknown, signer: TestServer = eu) {
  const text = JSON.stringify(body);
  return sendSigned(app, path, text, await tokenFor(signer, path, text));
}

describe('the restore state (a setting read at start)', () => {
  beforeEach(async () => {
    eu = await seedSigningServer('eu');
    await testDb.server.update({ where: { id: 'eu' }, data: { canSuspend: true } });
  });

  it('names/check still answers a joined server; names/reserve is refused with 503', async () => {
    const app = testApp({ env: { RESTORE_STATE: 'true' } });
    const checked = await post(app, '/v1/names/check', { names: ['free-name'] });
    expect(checked.status).toBe(200);
    expect(json(checked).results).toEqual([{ name: 'free-name', state: 'free' }]);
    const reserved = await post(app, '/v1/names/reserve', { name: 'free-name' });
    expect(reserved.status).toBe(503);
    expect(json(reserved)).toEqual({ error: { code: 'INTERNAL' } });
    expect(await handle('free-name')).toBeNull();
  });

  it('every other signed route answers 503: confirm, commit, release, directory, suspend, unsuspend, changes, suspended, server keys', async () => {
    const app = testApp({ env: { RESTORE_STATE: 'true' } });
    const id = await seedIdentity(testDb);
    const posts: [string, unknown][] = [
      ['/v1/names/release', { reservation: 'a'.repeat(43) }],
      ['/v1/names/confirm', { reservation: 'a'.repeat(43), kind: 'user' }],
      ['/v1/names/commit', { reservation: 'a'.repeat(43) }],
      ['/v1/identities/suspend', { id }],
      ['/v1/identities/unsuspend', { id }],
      ['/v1/identities/suspended', { prefix: '' }],
      ['/v1/server/keys', {}],
      ['/v1/server/keys/retire', {}],
    ];
    for (const [path, body] of posts) expect((await post(app, path, body)).status, path).toBe(503);
    for (const path of ['/v1/directory', '/v1/identities/changes']) {
      const answer = await call(app, 'GET', path, { headers: { authorization: `Amalit-Server ${await tokenFor(eu, path, '', { method: 'GET' })}` } });
      expect(answer.status, path).toBe(503);
    }
    expect(await testDb.identitySuspension.count()).toBe(0);
  });

  it('names/check answers only a joined server: a suspended one gets its own refusal, and an unsigned call 401', async () => {
    const app = testApp({ env: { RESTORE_STATE: 'true' } });
    const suspended = await seedSigningServer('sus', 'suspended');
    expect(codeOf(await post(app, '/v1/names/check', { names: ['a'] }, suspended))).toBe('SERVER_SUSPENDED');
    expect((await call(app, 'POST', '/v1/names/check', { body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(401);
  });

  it('the public routes stay open (healthz, info, servers, jwks)', async () => {
    const app = testApp({ env: { RESTORE_STATE: 'true' } });
    for (const path of ['/healthz', '/v1/info', '/v1/servers', '/.well-known/jwks.json']) expect((await call(app, 'GET', path)).status, path).toBe(200);
  });

  it('a path that is no route is still 404, not 503', async () => {
    expect((await call(testApp({ env: { RESTORE_STATE: 'true' } }), 'GET', '/v1/nothing-here')).status).toBe(404);
  });

  it('outside the restore state every route works as before: reserve answers 200', async () => {
    for (const env of [{}, { RESTORE_STATE: 'false' }]) {
      await resetDb();
      eu = await seedSigningServer('eu');
      expect((await post(testApp({ env }), '/v1/names/reserve', { name: 'free-name' })).status).toBe(200);
    }
  });

  it('the setting is read at start and is strictly true or false: another value stops the boot', () => {
    expect(testConfig({ RESTORE_STATE: 'true' }).restoreState).toBe(true);
    expect(testConfig({ RESTORE_STATE: 'false' }).restoreState).toBe(false);
    expect(testConfig().restoreState).toBe(false);
    for (const bad of ['TRUE', 'yes', '1', 'on']) expect(() => testConfig({ RESTORE_STATE: bad }), bad).toThrow();
    expect(() => loadConfig({ ...process.env, RESTORE_STATE: 'yes' })).toThrow(/RESTORE_STATE|config/i);
  });
});

describe('name-restore', () => {
  it('sets a free name active and stores no id, no server and no window', async () => {
    const out = await executeAdmin(nameRestore, ['--name', 'alice'], restoring);
    expect(out).toEqual({ code: 0, line: 'ok' });
    expect(await handle('alice')).toEqual({ name: 'alice', state: 'active', reservationHash: null, reservationExpiresAt: null, confirmSeal: null });
    expect(await testDb.identity.count()).toBe(0);
  });

  it('takes over an expired reservation (free to names/check) and leaves no window', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('lapsed', 'reserved', decode(repeat('ab', 32), 'hex'), now() - interval '1 minute')`;
    expect((await executeAdmin(nameRestore, ['--name', 'lapsed'], restoring)).code).toBe(0);
    expect(await handle('lapsed')).toMatchObject({ state: 'active', reservationHash: null, reservationExpiresAt: null });
  });

  it('with --retire, the old name is retired in the same step', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('old-name', 'active')`;
    expect((await executeAdmin(nameRestore, ['--name', 'new-name', '--retire', 'old-name'], restoring)).code).toBe(0);
    expect((await handle('new-name'))!.state).toBe('active');
    expect((await handle('old-name'))!.state).toBe('retired');
  });

  it('--retire of a name the restore lost stores it as retired too, so it cannot be claimed again', async () => {
    expect((await executeAdmin(nameRestore, ['--name', 'new-name', '--retire', 'gone-name'], restoring)).code).toBe(0);
    expect((await handle('gone-name'))!.state).toBe('retired');
  });

  it('--retire of an old name whose reservation lapsed retires it too', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('lapsed-old', 'reserved', decode(repeat('ab', 32), 'hex'), now() - interval '1 minute')`;
    expect((await executeAdmin(nameRestore, ['--name', 'new-name', '--retire', 'lapsed-old'], restoring)).code).toBe(0);
    expect(await handle('lapsed-old')).toMatchObject({ state: 'retired', reservationHash: null, reservationExpiresAt: null });
  });

  it('--retire that cannot be done rolls the whole run back: the new name is not left active', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('held', 'reserved', decode(repeat('ab', 32), 'hex'), now() + interval '30 minutes')`;
    const out = await executeAdmin(nameRestore, ['--name', 'new-name', '--retire', 'held'], restoring);
    expect(out).toEqual({ code: 1, line: 'failed: name-not-free' });
    expect(await handle('new-name')).toBeNull();
    expect((await handle('held'))!.state).toBe('reserved');
    expect(await events()).toEqual([]);
  });

  it('a name that is not free is refused with name-not-free and nothing changes: active, retired, a live reservation, pending, a reserved word, a library word, a tmp- name', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active'), ('was-retired', 'retired'), ('a-word', 'reserved')`;
    await testDb.$executeRaw`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('is-held', 'reserved', decode(repeat('ab', 32), 'hex'), now() + interval '30 minutes')`;
    const before = await testDb.handle.findMany({ orderBy: { name: 'asc' } });
    for (const name of ['is-active', 'was-retired', 'is-held', 'a-word', 'urn', 'tmp-eu-1']) {
      expect(await executeAdmin(nameRestore, ['--name', name], restoring), name).toEqual({ code: 1, line: 'failed: name-not-free' });
    }
    expect(await testDb.handle.findMany({ orderBy: { name: 'asc' } })).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it('refuses an invalid name (upper case, an id shape), a missing --name, --retire equal to --name, and any other flag', async () => {
    const before = await testDb.handle.findMany({ orderBy: { name: 'asc' } });
    for (const argv of [['--name', 'Alice'], ['--name', '0123456789abcdef0123456789abcdef'], [], ['--name', 'a', '--retire', 'a'], ['--name', 'abc', '--retire', 'Old'], ['--name', 'abc', '--id', '0123456789abcdef0123456789abcdef'], ['--name', 'abc', '--keep', 'x']]) {
      expect((await executeAdmin(nameRestore, argv, restoring)).code, argv.join(' ')).toBe(1);
    }
    expect(await testDb.handle.findMany({ orderBy: { name: 'asc' } })).toEqual(before);
    expect(await events()).toEqual([]);
  });

  it('writes one event row with no name in it, and prints nothing but ok', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('old-name', 'active')`;
    const out = await executeAdmin(nameRestore, ['--name', 'new-name', '--retire', 'old-name'], restoring);
    expect(out).toEqual({ code: 0, line: 'ok' });
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'name-restore', targetKind: 'names', target: 'active', detail: { restored: 1, retired: 1 } });
    expect(JSON.stringify({ target: e!.target, detail: e!.detail, action: e!.action, actor: e!.actor })).not.toMatch(/new-name|old-name/);
  });

  it('refuses while the registry is open to servers: no setting, false, or another value; nothing is written', async () => {
    for (const RESTORE_STATE of [undefined, 'false', 'TRUE', '1', '']) {
      const out = await executeAdmin(nameRestore, ['--name', 'alice'], { ...open, ...(RESTORE_STATE === undefined ? {} : { RESTORE_STATE }) });
      expect(out, String(RESTORE_STATE)).toEqual({ code: 1, line: 'failed: not-in-restore-state' });
    }
    expect(await handle('alice')).toBeNull();
    expect(await events()).toEqual([]);
  });
});

describe('the operation and its event are one transaction', () => {
  // An actor shaped like an id makes the event refuse (U10); the operation before it must not stay.
  const BAD_ACTOR = ['--actor', 'ffffffffffffffffffffffffffffffff'];
  it('name-restore: an event that is refused rolls the name back', async () => {
    const out = await executeAdmin(nameRestore, ['--name', 'alice', ...BAD_ACTOR], restoring);
    expect(out.code).toBe(1);
    expect(await handle('alice')).toBeNull();
  });
  it('identity-restore: an event that is refused rolls the id back', async () => {
    const out = await executeAdmin(identityRestore, ['--id', '0123456789abcdef0123456789abcdef', ...BAD_ACTOR], restoring);
    expect(out.code).toBe(1);
    expect(await testDb.identity.count()).toBe(0);
  });
});

describe('identity-restore', () => {
  const ID = '0123456789abcdef0123456789abcdef';

  it('inserts a missing id as active and writes no change', async () => {
    expect(await executeAdmin(identityRestore, ['--id', ID], restoring)).toEqual({ code: 0, line: 'ok' });
    expect(await testDb.identity.findUnique({ where: { id: ID } })).toEqual({ id: ID, state: 'active' });
    expect(await testDb.identityChange.count()).toBe(0);
  });

  it('refuses an id that exists, whatever its state, and changes nothing', async () => {
    const known = await seedIdentity(testDb);
    const blocked = await seedIdentity(testDb);
    await testDb.operatorBlock.create({ data: { identityId: blocked, kind: 'suspended' } });
    await testDb.identity.update({ where: { id: blocked }, data: { state: 'suspended' } });
    expect(await executeAdmin(identityRestore, ['--id', known], restoring)).toEqual({ code: 1, line: 'failed: identity-exists' });
    expect(await executeAdmin(identityRestore, ['--id', blocked], restoring)).toEqual({ code: 1, line: 'failed: identity-exists' });
    expect((await testDb.identity.findUniqueOrThrow({ where: { id: blocked } })).state).toBe('suspended');
    expect(await events()).toEqual([]);
  });

  it('takes one id and nothing else: never a name beside an id (U10), a missing or bad id is refused', async () => {
    for (const argv of [[], ['--id', 'nope'], ['--id', ID.toUpperCase()], ['--id', ID, '--name', 'alice'], ['--id', ID, '--retire', 'x'], ['--name', 'alice']]) {
      expect(await executeAdmin(identityRestore, argv, restoring), argv.join(' ')).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    }
    expect(await testDb.identity.count()).toBe(0);
    expect(await events()).toEqual([]);
  });

  it('writes one event row with the id as target and no name, and prints neither', async () => {
    const out = await executeAdmin(identityRestore, ['--id', ID], restoring);
    expect(JSON.stringify(out)).not.toContain(ID);
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'identity-restore', targetKind: 'identity', target: ID });
    expect(e!.detail).toBeNull();
  });

  it('refuses while the registry is open to servers', async () => {
    for (const RESTORE_STATE of [undefined, 'false']) {
      expect(await executeAdmin(identityRestore, ['--id', ID], { ...open, ...(RESTORE_STATE === undefined ? {} : { RESTORE_STATE }) })).toEqual({ code: 1, line: 'failed: not-in-restore-state' });
    }
    expect(await testDb.identity.count()).toBe(0);
    expect(await events()).toEqual([]);
  });
});

describe('the vocabulary, the scripts and the runbook of the package', () => {
  it('lists both actions: name-restore (names, retired a count), identity-restore (identity, no detail)', () => {
    expect(eventShapeError({ action: 'name-restore', targetKind: 'names', detail: { restored: 3, retired: 0 } })).toBeNull();
    expect(eventShapeError({ action: 'name-restore', targetKind: 'names', detail: { restored: 'many', retired: 0 } })).toBe('detail-value');
    expect(eventShapeError({ action: 'name-restore', targetKind: 'names', detail: { retired: 'old' } })).toBe('detail-value');
    expect(eventShapeError({ action: 'name-restore', targetKind: 'names', detail: { name: 'alice' } })).toBe('detail-key');
    expect(eventShapeError({ action: 'name-restore', targetKind: 'name' })).toBe('target-kind');
    expect(eventShapeError({ action: 'identity-restore', targetKind: 'identity' })).toBeNull();
    expect(eventShapeError({ action: 'identity-restore', targetKind: 'identity', detail: { name: 'alice' } })).toBe('detail-key');
    expect(eventShapeError({ action: 'identity-restore', targetKind: 'name' })).toBe('target-kind');
  });

  it('package.json has admin:name-restore and admin:identity-restore', () => {
    const scripts = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['admin:name-restore']).toBe('tsx src/admin/name-restore.ts');
    expect(scripts['admin:identity-restore']).toBe('tsx src/admin/identity-restore.ts');
  });

  it('neither script keeps a copy of anything it is given: no file or console write in the lib or the mains', () => {
    for (const f of ['../lib/restoreName.ts', '../lib/restoreIdentity.ts', './restoreScripts.ts']) {
      const text = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(text, f).not.toMatch(/writeFile|appendFile|console\./);
    }
  });
});
