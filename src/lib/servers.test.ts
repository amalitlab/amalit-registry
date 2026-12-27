/** R3a: the six server operations (add, approve, suspend, lift, revoke, set). Each takes a transaction client and refuses with an OperatorError reason word. */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { calculateJwkThumbprint } from 'jose';
import { resetDb, testDb } from '../test/db.js';
import { addInput, feed, feedLockIsFree, holdIdentityRow, newClient, newPublicJwk, seedBlock, seedIdentity, seedServer, seedSuspension, stateOf, waitForLockWait } from '../test/serverFixtures.js';
import { OperatorError } from './operatorError.js';
import { addServer } from './addServer.js';
import { approveServer } from './approveServer.js';
import { suspendServer } from './suspendServer.js';
import { liftServerSuspension } from './liftServerSuspension.js';
import { revokeServer } from './revokeServer.js';
import { setServer } from './setServer.js';
import { lockIdentities, refreshIdentityState } from './refreshIdentityState.js';

/** The SQLSTATE of a failed raw query, as Prisma reports it (P2010 carries the database's code in `meta.code`). */
function sqlStateOf(e: unknown): string | undefined {
  const meta = (e as { meta?: { code?: unknown } } | null)?.meta;
  return typeof meta?.code === 'string' ? meta.code : undefined;
}

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const add = (over: Record<string, unknown> = {}) => testDb.$transaction((t) => addServer(t, addInput(over) as never));
const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err, 'expected an OperatorError').toBeInstanceOf(OperatorError);
  return (err as OperatorError).reason;
};

describe('addServer', () => {
  it('inserts a pending, unlisted server with prefix tmp-<code>- and its first key (active, kid = the RFC 7638 thumbprint)', async () => {
    const jwk = newPublicJwk();
    await add({ publicJwk: jwk, note: 'n' });
    const s = await testDb.server.findUniqueOrThrow({ where: { id: 'eu' }, include: { keys: true } });
    expect(s).toMatchObject({ state: 'pending', listed: false, canSuspend: false, handlePrefix: 'tmp-eu-', approvedAt: null, revokedAt: null, note: 'n', displayName: 'Amalit EU', region: 'eu' });
    expect(s.keys).toHaveLength(1);
    expect(s.keys[0]).toMatchObject({ state: 'active', kid: await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: jwk.x }) });
  });

  it('refuses an id or base_url already used: server-exists', async () => {
    await add();
    expect(await reasonOf(add({ prefixCode: 'e2', baseUrl: 'https://other.example.test' }))).toBe('server-exists');
    expect(await reasonOf(add({ id: 'eu2', prefixCode: 'e3' }))).toBe('server-exists');
    expect(await testDb.server.count()).toBe(1);
  });

  it('refuses a prefix code already given, a revoked server\'s too: prefix-taken', async () => {
    await add();
    expect(await reasonOf(add({ id: 'eu2', baseUrl: 'https://eu2.example.test' }))).toBe('prefix-taken');
    await seedServer(testDb, 'gone', 'revoked', { prefix: 'zz' });
    expect(await reasonOf(add({ id: 'eu3', baseUrl: 'https://eu3.example.test', prefixCode: 'zz' }))).toBe('prefix-taken');
  });

  it('keeps tmp-eu- apart from tmp-eu1-: the closing hyphen is part of the prefix', async () => {
    await add();
    await add({ id: 'eu1', baseUrl: 'https://eu1.example.test', prefixCode: 'eu1' });
    expect((await testDb.server.findMany({ orderBy: { id: 'asc' } })).map((s) => s.handlePrefix)).toEqual(['tmp-eu-', 'tmp-eu1-']);
  });

  it('refuses a code that is not 2 to 8 lower-case letters or digits: prefix-invalid', async () => {
    for (const code of ['e', 'abcdefghi', 'EU', 'e-u', 'e u', '', 'é1']) {
      expect(await reasonOf(add({ prefixCode: code })), code).toBe('prefix-invalid');
    }
    expect(await testDb.server.count()).toBe(0);
  });

  it('refuses a key that is not an Ed25519 public JWK: key-invalid', async () => {
    const good = newPublicJwk();
    const bad: Array<Record<string, unknown>> = [
      { ...good, kty: 'EC' },
      { ...good, crv: 'P-256' },
      { kty: 'OKP', crv: 'Ed25519' },
      { ...good, d: 'AAAA' },
      { ...good, x: '' },
      { ...good, x: 5 },
    ];
    for (const publicJwk of bad) expect(await reasonOf(add({ publicJwk })), JSON.stringify(Object.keys(publicJwk))).toBe('key-invalid');
    expect(await reasonOf(add({ publicJwk: null }))).toBe('key-invalid');
    expect(await reasonOf(add({ publicJwk: 'x' }))).toBe('key-invalid');
    expect(await testDb.server.count()).toBe(0);
  });

  it('refuses an id that chk_servers_id would refuse, with its own word: id-invalid', async () => {
    for (const id of ['', 'Eu', 'e u', '-eu', 'eu-', 'a'.repeat(33)]) expect(await reasonOf(add({ id })), id).toBe('id-invalid');
  });

  it('refuses a key the registry already knows, in any state and for any server, a revoked one\'s too: key-known', async () => {
    const jwk = newPublicJwk();
    await add({ publicJwk: jwk });
    expect(await reasonOf(add({ id: 'b', baseUrl: 'https://b.example.test', prefixCode: 'bb', publicJwk: jwk }))).toBe('key-known');
    await testDb.serverKey.updateMany({ data: { state: 'retired', retiredAt: new Date() } });
    expect(await reasonOf(add({ id: 'c', baseUrl: 'https://c.example.test', prefixCode: 'cc', publicJwk: jwk }))).toBe('key-known');
    await testDb.serverKey.updateMany({ data: { state: 'revoked', revokedAt: new Date() } });
    await testDb.server.update({ where: { id: 'eu' }, data: { state: 'revoked', revokedAt: new Date() } });
    expect(await reasonOf(add({ id: 'd', baseUrl: 'https://d.example.test', prefixCode: 'dd', publicJwk: jwk }))).toBe('key-known');
    expect(await testDb.server.count()).toBe(1);
  });

  it('requires x to be the canonical base64url of 32 bytes: a string that is no key, a wrong length, padding or an unused bit set is key-invalid', async () => {
    const good = newPublicJwk();
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    // 32 bytes fill 256 of the 258 bits of 43 characters: the lowest bit of the last one is unused, so flipping it is the same bytes in another text.
    const sibling = alphabet[alphabet.indexOf(good.x.slice(-1)) ^ 1]!;
    const bad = ['abc', good.x.slice(0, -1), good.x + 'A', good.x + '=', `${good.x.slice(0, -1)}${sibling}`, good.x.replace(/.$/, '+'), ` ${good.x}`];
    for (const x of bad) expect(await reasonOf(add({ publicJwk: { ...good, x } })), x).toBe('key-invalid');
    expect(await testDb.server.count()).toBe(0);
  });

  it('a revoked server\'s key respelled with its unused bit flipped is refused (key-invalid), not added as a new key', async () => {
    const jwk = newPublicJwk();
    await add({ publicJwk: jwk });
    await testDb.serverKey.updateMany({ data: { state: 'revoked', revokedAt: new Date() } });
    await testDb.server.update({ where: { id: 'eu' }, data: { state: 'revoked', revokedAt: new Date() } });
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const i = alphabet.indexOf(jwk.x.slice(-1));
    const respelled = jwk.x.slice(0, -1) + alphabet[i ^ 1]!;
    expect(await reasonOf(add({ id: 'b', baseUrl: 'https://b.example.test', prefixCode: 'bb', publicJwk: { ...jwk, x: respelled } }))).toBe('key-invalid');
    expect(await testDb.server.count()).toBe(1);
  });

  describe('in production', () => {
    const was = process.env.NODE_ENV;
    afterEach(() => { process.env.NODE_ENV = was; });

    it('refuses a base_url or push_url that is not https: url-invalid; outside production http is allowed', async () => {
      process.env.NODE_ENV = 'production';
      expect(await reasonOf(add({ baseUrl: 'http://eu.example.test' }))).toBe('url-invalid');
      expect(await reasonOf(add({ pushUrl: 'http://eu.example.test/p' }))).toBe('url-invalid');
      expect(await reasonOf(add({ baseUrl: 'not a url' }))).toBe('url-invalid');
      await add();
      process.env.NODE_ENV = 'test';
      await add({ id: 'eu2', baseUrl: 'http://eu2.example.test', prefixCode: 'e2', publicJwk: newPublicJwk(), pushUrl: 'http://eu2.example.test/p' });
      expect(await testDb.server.count()).toBe(2);
    });

    it('http is accepted only under NODE_ENV development or test, after trimming: any other spelling, unset or empty counts as production (#42 item 1)', async () => {
      for (const nodeEnv of ['Production', 'PRODUCTION', 'prod', 'staging', 'Test', '', '  ', undefined]) {
        if (nodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = nodeEnv;
        expect(await reasonOf(add({ baseUrl: 'http://eu.example.test' })), `base_url, NODE_ENV=${String(nodeEnv)}`).toBe('url-invalid');
        expect(await reasonOf(add({ pushUrl: 'http://eu.example.test/p' })), `push_url, NODE_ENV=${String(nodeEnv)}`).toBe('url-invalid');
      }
      expect(await testDb.server.count()).toBe(0);
      // https is accepted whatever the spelling.
      delete process.env.NODE_ENV;
      await add({ id: 'eu1', prefixCode: 'e1', baseUrl: 'https://eu1.example.test', publicJwk: newPublicJwk(), pushUrl: 'https://eu1.example.test/p' });
      for (const [i, nodeEnv] of ['development', ' test ', ' development'].entries()) {
        process.env.NODE_ENV = nodeEnv;
        await add({ id: `ok${i}`, prefixCode: `o${i}`, baseUrl: `http://ok${i}.example.test`, publicJwk: newPublicJwk(), pushUrl: `http://ok${i}.example.test/p` });
      }
      expect(await testDb.server.count()).toBe(4);
    });
  });

  describe('the address is stored in one spelling (amalit-registry#37)', () => {
    it.each([
      ['https://u:pw@d.example.test', 'credentials'],
      ['https://u@d.example.test', 'a user'],
      ['https://d.example.test/?q=1', 'a query'],
      ['https://d.example.test/?', 'a bare ?'],
      ['https://d.example.test/#f', 'a fragment'],
      ['https://d.example.test/#', 'a bare #'],
      ['https://d.example.test/a?b#c', 'both'],
      ['ftp://d.example.test', 'another scheme'],
      ['https://', 'no host'],
    ])('refuses a base_url with %s (%s): url-invalid', async (baseUrl) => {
      expect(await reasonOf(add({ baseUrl }))).toBe('url-invalid');
      expect(await testDb.server.count()).toBe(0);
    });

    it.each([
      ['https://u:pw@d.example.test/p', 'credentials'],
      ['https://d.example.test/p?q=1', 'a query'],
      ['https://d.example.test/p?', 'a bare ?'],
      ['https://d.example.test/p#f', 'a fragment'],
      ['https://d.example.test/p#', 'a bare #'],
    ])('refuses a push_url with %s (%s): url-invalid, on add and on set', async (pushUrl) => {
      expect(await reasonOf(add({ pushUrl }))).toBe('url-invalid');
      await seedServer(testDb, 'z', 'joined');
      expect(await reasonOf(testDb.$transaction((t) => setServer(t, 'z', { pushUrl })))).toBe('url-invalid');
    });

    it('stores base_url with a lower-case host, no default port and no trailing slash; the path is kept', async () => {
      await add({ baseUrl: 'HTTPS://EU.Example.TEST:443/' });
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).baseUrl).toBe('https://eu.example.test');
      await add({ id: 'p', prefixCode: 'pp', publicJwk: newPublicJwk(), baseUrl: 'https://p.example.test:8443/api/v1//' });
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'p' } })).baseUrl).toBe('https://p.example.test:8443/api/v1');
      await add({ id: 'h', prefixCode: 'hh', publicJwk: newPublicJwk(), baseUrl: 'http://H.example.test:80' });
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'h' } })).baseUrl).toBe('http://h.example.test');
    });

    it('two spellings of one address are one server: server-exists', async () => {
      await add({ baseUrl: 'https://eu.example.test' });
      for (const [i, spelling] of ['https://eu.example.test/', 'https://EU.example.test', 'https://eu.example.test:443', 'HTTPS://Eu.Example.Test:443/'].entries()) {
        expect(await reasonOf(add({ id: `x${i}`, prefixCode: `x${i}`, publicJwk: newPublicJwk(), baseUrl: spelling }))).toBe('server-exists');
      }
      expect(await testDb.server.count()).toBe(1);
    });

    it('keeps the trailing slash of push_url (it is a route), on add and on set; lower-cases the host and drops a default port', async () => {
      await add({ pushUrl: 'https://EU.example.test:443/registry/changes/' });
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).pushUrl).toBe('https://eu.example.test/registry/changes/');
      await testDb.$transaction((t) => setServer(t, 'eu', { pushUrl: 'https://eu.example.test/registry/changes' }));
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).pushUrl).toBe('https://eu.example.test/registry/changes');
      await testDb.$transaction((t) => setServer(t, 'eu', { pushUrl: 'https://EU.example.test:443/p/' }));
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).pushUrl).toBe('https://eu.example.test/p/');
    });
  });

  describe('the spellings the parser would reinterpret are refused, not folded (amalit-registry#41)', () => {
    const both = [
      ['https:///x.example.test', 'an empty authority (read as host x.example.test)'],
      ['https:/x.example.test', 'one slash'],
      ['https://d.example.test\\p', 'a backslash'],
      ['https://d.example.test/a\\b', 'a backslash in the path'],
      ['https://d.example.test/a/../b', 'a dot-dot segment'],
      ['https://d.example.test/./b', 'a dot segment'],
      ['https://d.example.test/a/%2e%2E/b', 'an escaped dot-dot segment'],
      ['https://d.example.test/a/..', 'a trailing dot-dot segment'],
      ['https://dot.example.test./p', 'a host that ends in a dot'],
      ['https://dot.example.test.', 'a host that ends in a dot, no path'],
      ['https://d.exam\nple.test/p', 'a newline'],
      ['https://d.example.test/a\tb', 'a tab'],
      ['https://d.example.test /p', 'a space'],
    ] as const;

    it.each(both)('refuses a base_url with %s (%s): url-invalid', async (baseUrl) => {
      expect(await reasonOf(add({ baseUrl }))).toBe('url-invalid');
      expect(await testDb.server.count()).toBe(0);
    });

    it.each(both)('refuses a push_url with %s (%s): url-invalid, on add and on set', async (pushUrl) => {
      expect(await reasonOf(add({ pushUrl }))).toBe('url-invalid');
      await seedServer(testDb, 'z', 'joined');
      expect(await reasonOf(testDb.$transaction((t) => setServer(t, 'z', { pushUrl })))).toBe('url-invalid');
    });

    it('refuses a percent-escape in base_url, in either case (they would be two spellings of one address)', async () => {
      for (const baseUrl of ['https://d.example.test/a%2Fb', 'https://d.example.test/a%2fb', 'https://d.example.test/%7Euser', 'https://d%2eexample.test']) {
        expect(await reasonOf(add({ baseUrl })), baseUrl).toBe('url-invalid');
      }
    });

    it('keeps a percent-escape in push_url as typed (a route, not unique), and gives a push_url with no path a slash', async () => {
      await add({ pushUrl: 'https://d.example.test/a%2Fb/%7e' });
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).pushUrl).toBe('https://d.example.test/a%2Fb/%7e');
      await testDb.$transaction((t) => setServer(t, 'eu', { pushUrl: 'https://D.example.test' }));
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).pushUrl).toBe('https://d.example.test/');
    });

    it('folds the scheme to lower case and an empty port; a path that only looks like a dot segment is kept', async () => {
      await add({ baseUrl: 'HTTPS://D.example.test:/v1.0/a..b/.well-known' });
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).baseUrl).toBe('https://d.example.test/v1.0/a..b/.well-known');
    });
  });

  describe('IPv6 literals, leading-zero ports and any @ are refused, not folded (amalit-registry#63)', () => {
    const refused = [
      ['https://[0:0:0:0:0:0:0:1]/p', 'an uncompressed IPv6 literal ([::1])'],
      ['https://[2001:0db8::1]/p', 'an IPv6 group with a leading zero ([2001:db8::1])'],
      ['https://[::ffff:127.0.0.1]/p', 'an IPv4-mapped IPv6 literal ([::ffff:7f00:1])'],
      ['https://[0:0:0:0:0:0:0:1]:8443/p', 'an uncompressed IPv6 literal with a port'],
      ['https://a.test:0443/p', 'a leading-zero default port (dropped)'],
      ['https://a.test:00/p', 'a port of two zeros (:0)'],
      ['https://a.test:08443/p', 'a leading-zero port (:8443)'],
      ['https://[::1]:08443/p', 'a leading-zero port after an IPv6 literal'],
      ['https://@a.test/p', 'an empty user part'],
      ['https://:@a.test/p', 'an empty user and password'],
    ] as const;

    it.each(refused)('refuses a base_url with %s (%s): url-invalid', async (baseUrl) => {
      expect(await reasonOf(add({ baseUrl }))).toBe('url-invalid');
      expect(await testDb.server.count()).toBe(0);
    });

    it.each(refused)('refuses a push_url with %s (%s): url-invalid, on add and on set', async (pushUrl) => {
      expect(await reasonOf(add({ pushUrl }))).toBe('url-invalid');
      await seedServer(testDb, 'z', 'joined');
      expect(await reasonOf(testDb.$transaction((t) => setServer(t, 'z', { pushUrl })))).toBe('url-invalid');
    });

    it('keeps an IPv6 literal already in the parser\'s form, folding its case, with or without a port', async () => {
      await add({ baseUrl: 'https://[2001:DB8::1]:8443/api', pushUrl: 'https://[::1]/p' });
      expect(await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).toMatchObject({ baseUrl: 'https://[2001:db8::1]:8443/api', pushUrl: 'https://[::1]/p' });
    });

    it('still folds an empty port and the default port, as documented', async () => {
      await add({ baseUrl: 'https://a.test:/api', pushUrl: 'https://a.test:443/p' });
      expect(await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).toMatchObject({ baseUrl: 'https://a.test/api', pushUrl: 'https://a.test/p' });
    });
  });

  describe('stricter spellings (amalit-registry#50)', () => {
    const refusedEverywhere = [
      ['https://d.example.test/a b', 'a space'],
      ['https://d.example.test/a\u0000b', 'NUL'],
      ['https://d.example.test/a\u007fb', 'DEL'],
      ['https://d.example.test/a\rb', 'a carriage return'],
      ['https://\u00e9.test/p', 'a non-ASCII host (xn--9ca.test)'],
      ['https://a\u3002test/p', 'a full-width dot (a.test)'],
      ['https://ex%61mple.test/p', 'a percent-encoded host (example.test)'],
      ['https://127.1/p', 'a short IPv4 (127.0.0.1)'],
      ['https://0x7f.1/p', 'a hex IPv4 (127.0.0.1)'],
      ['https://127.0.0.1./p', 'an IPv4 with a trailing dot'],
      ['https://0177.0.0.1/p', 'an octal IPv4'],
      ['https://2130706433/p', 'a decimal IPv4'],
    ] as const;

    it.each(refusedEverywhere)('refuses a base_url with %s (%s): url-invalid', async (u) => {
      expect(await reasonOf(add({ baseUrl: u }))).toBe('url-invalid');
    });

    it.each(refusedEverywhere)('refuses a push_url with %s (%s): url-invalid', async (u) => {
      expect(await reasonOf(add({ pushUrl: u }))).toBe('url-invalid');
    });

    it('refuses a non-ASCII path in base_url (it would be stored as %C3%A9 and then refused by the same function)', async () => {
      expect(await reasonOf(add({ baseUrl: 'https://a.test/\u00e9' }))).toBe('url-invalid');
    });

    it('keeps a canonical IPv4 host and a port; a non-ASCII path in push_url is escaped, as the doc says', async () => {
      await add({ baseUrl: 'https://127.0.0.1:8443/api', pushUrl: 'https://127.0.0.1:8443/p/\u00e9' });
      expect(await testDb.server.findUniqueOrThrow({ where: { id: 'eu' } })).toMatchObject({ baseUrl: 'https://127.0.0.1:8443/api', pushUrl: 'https://127.0.0.1:8443/p/%C3%A9' });
    });
  });

  // The comment in revokeServer rests on this, and R8a (amalit-registry#13) cites it: a suspension insert takes FOR KEY SHARE on
  // the server row (foreign key) and the revoke's UPDATE takes FOR NO KEY UPDATE. They do not conflict; FOR SHARE does. R8a's
  // writer needs FOR SHARE and a joined re-check. The real revokeServer holds the row (#63 item 1), and the refusal must be the
  // lock's own (55P03, lock not available): any other error, a misspelt mode included, fails the test.
  it('lock modes: an open revokeServer does not block a key-share lock (the foreign key) but blocks FOR SHARE with 55P03', async () => {
    await seedServer(testDb, 'a', 'joined');
    const holder = newClient();
    const probe = newClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const heldP = new Promise<void>((r) => { held = r; });
    const done = holder.$transaction(async (t) => { await revokeServer(t, 'a'); held(); await gate; }, { timeout: 30_000 });
    try {
      await heldP;
      const lockWith = (mode: string) => probe.$transaction((t) => t.$queryRawUnsafe(`SELECT id FROM servers WHERE id = 'a' FOR ${mode} NOWAIT`));
      expect(await lockWith('KEY SHARE')).toEqual([{ id: 'a' }]);
      const refused = await lockWith('SHARE').then(() => null, (e: unknown) => e);
      expect(sqlStateOf(refused)).toBe('55P03');
    } finally {
      release();
      await done;
      await Promise.all([holder.$disconnect(), probe.$disconnect()]);
    }
    // The held transaction was the real revoke: it committed.
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).state).toBe('revoked');
  });

  it('a refused add writes nothing (the failed insert leaves no server or key)', async () => {
    await add();
    await reasonOf(add({ id: 'x', baseUrl: 'https://x.example.test', prefixCode: 'eu' }));
    expect(await testDb.server.count()).toBe(1);
    expect(await testDb.serverKey.count()).toBe(1);
  });
});

describe('approveServer', () => {
  it('moves pending to joined at once and sets approved_at', async () => {
    await seedServer(testDb, 'a', 'pending');
    await testDb.$transaction((t) => approveServer(t, 'a'));
    const s = await testDb.server.findUniqueOrThrow({ where: { id: 'a' } });
    expect(s.state).toBe('joined');
    expect(s.approvedAt).toBeInstanceOf(Date);
  });

  it('refuses a server that is not pending (server-not-pending), one with no push_url (push-url-missing), an unknown id (server-unknown)', async () => {
    for (const state of ['joined', 'suspended', 'revoked'] as const) {
      await seedServer(testDb, `s-${state}`, state, { prefix: state.slice(0, 3) + 'x' });
      expect(await reasonOf(testDb.$transaction((t) => approveServer(t, `s-${state}`))), state).toBe('server-not-pending');
    }
    await seedServer(testDb, 'nopush', 'pending', { pushUrl: null, prefix: 'np' });
    expect(await reasonOf(testDb.$transaction((t) => approveServer(t, 'nopush')))).toBe('push-url-missing');
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'nopush' } })).state).toBe('pending');
    expect(await reasonOf(testDb.$transaction((t) => approveServer(t, 'nope')))).toBe('server-unknown');
  });

  it('50 parallel approvals of one pending server: exactly one wins, the rest see server-not-pending', async () => {
    await seedServer(testDb, 'a', 'pending');
    const clients = Array.from({ length: 10 }, () => newClient());
    try {
      const results = await Promise.all(
        Array.from({ length: 50 }, (_v, i) => clients[i % 10]!.$transaction((t) => approveServer(t, 'a')).then(() => 'ok', (e: unknown) => (e as OperatorError).reason)),
      );
      expect(results.filter((r) => r === 'ok')).toHaveLength(1);
      expect(results.filter((r) => r === 'server-not-pending')).toHaveLength(49);
    } finally {
      await Promise.all(clients.map((c) => c.$disconnect()));
    }
  });
});

describe('suspendServer and liftServerSuspension: a reversible pause that changes only state', () => {
  it('suspends a joined server and lifts it; keys, flags, limit, push_acked_seq and open suspensions are as before', async () => {
    await seedServer(testDb, 'a', 'joined', { listed: true });
    await testDb.server.update({ where: { id: 'a' }, data: { canSuspend: true, claimLimitPerDay: 7, pushAckedSeq: 9n } });
    const id = await seedIdentity(testDb);
    await seedSuspension(testDb, id, 'a');
    const snap = async () => ({
      server: { ...(await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })), state: 'x' },
      keys: await testDb.serverKey.findMany(),
      susp: await testDb.identitySuspension.findMany(),
    });
    const before = await snap();
    await testDb.$transaction((t) => suspendServer(t, 'a'));
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).state).toBe('suspended');
    expect(await snap()).toEqual(before);
    await testDb.$transaction((t) => liftServerSuspension(t, 'a'));
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).state).toBe('joined');
    expect(await snap()).toEqual(before);
  });

  it('only a joined server can be suspended (server-not-joined), only a suspended one lifted (server-not-suspended)', async () => {
    for (const state of ['pending', 'suspended', 'revoked'] as const) {
      await seedServer(testDb, `s-${state}`, state, { prefix: state.slice(0, 3) + 'y' });
      expect(await reasonOf(testDb.$transaction((t) => suspendServer(t, `s-${state}`))), state).toBe('server-not-joined');
    }
    await seedServer(testDb, 's-joined', 'joined', { prefix: 'jjj' });
    for (const state of ['pending', 'joined', 'revoked'] as const) {
      expect(await reasonOf(testDb.$transaction((t) => liftServerSuspension(t, `s-${state}`))), state).toBe('server-not-suspended');
    }
    expect(await reasonOf(testDb.$transaction((t) => suspendServer(t, 'nope')))).toBe('server-unknown');
    expect(await reasonOf(testDb.$transaction((t) => liftServerSuspension(t, 'nope')))).toBe('server-unknown');
  });

  it('no change of state touches listed', async () => {
    await seedServer(testDb, 'a', 'pending', { listed: true });
    for (const step of [approveServer, suspendServer, liftServerSuspension, revokeServer] as const) {
      await testDb.$transaction((t) => step(t, 'a'));
      expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).listed).toBe(true);
    }
  });
});

describe('revokeServer', () => {
  it('revokes a joined or a suspended server, all its keys, and refuses any other state: server-not-revocable', async () => {
    for (const state of ['joined', 'suspended'] as const) {
      const id = await seedServer(testDb, `r-${state}`, state, { prefix: state.slice(0, 3) + 'r' });
      await testDb.serverKey.create({ data: { kid: `k2-${id}`, serverId: id, publicJwk: {}, state: 'retired', retiredAt: new Date() } });
      await testDb.$transaction((t) => revokeServer(t, id));
      const s = await testDb.server.findUniqueOrThrow({ where: { id }, include: { keys: true } });
      expect(s.state).toBe('revoked');
      expect(s.revokedAt).toBeInstanceOf(Date);
      expect(s.keys).toHaveLength(2);
      for (const k of s.keys) expect([k.state, k.revokedAt instanceof Date]).toEqual(['revoked', true]);
    }
    for (const state of ['pending', 'revoked'] as const) {
      await seedServer(testDb, `n-${state}`, state, { prefix: state.slice(0, 3) + 'n' });
      expect(await reasonOf(testDb.$transaction((t) => revokeServer(t, `n-${state}`))), state).toBe('server-not-revocable');
    }
    expect(await reasonOf(testDb.$transaction((t) => revokeServer(t, 'nope')))).toBe('server-unknown');
  });

  it('closes the suspensions this server set; an id another server suspended or the operator blocked stays blocked; the rest become active', async () => {
    await seedServer(testDb, 'a', 'joined');
    await seedServer(testDb, 'b', 'joined');
    const only = await seedIdentity(testDb);
    const shared = await seedIdentity(testDb);
    const blocked = await seedIdentity(testDb);
    const deleted = await seedIdentity(testDb);
    await seedSuspension(testDb, only, 'a');
    await seedSuspension(testDb, shared, 'a');
    await seedSuspension(testDb, shared, 'b');
    await seedSuspension(testDb, blocked, 'a');
    await seedBlock(testDb, blocked, 'suspended');
    await seedSuspension(testDb, deleted, 'a');
    await seedBlock(testDb, deleted, 'deleted');
    for (const id of [only, shared, blocked, deleted]) await testDb.$transaction((t) => refreshIdentityState(t, id));
    const before = await feed();
    await testDb.$transaction((t) => revokeServer(t, 'a'));
    expect(await stateOf(only)).toBe('active');
    expect(await stateOf(shared)).toBe('suspended');
    expect(await stateOf(blocked)).toBe('suspended');
    expect(await stateOf(deleted)).toBe('deleted');
    const open = await testDb.identitySuspension.findMany({ where: { liftedAt: null } });
    expect(open.map((s) => [s.identityId, s.serverId])).toEqual([[shared, 'b']]);
    expect((await testDb.identitySuspension.findMany({ where: { serverId: 'a' } })).every((s) => s.liftedAt instanceof Date)).toBe(true);
    // Only `only` went from blocked to active: one `lifted`, numbered after the four earlier changes.
    const after = await feed();
    expect(after.changes.slice(before.changes.length)).toEqual([{ seq: before.lastSeq + 1, change: 'lifted' }]);
  });

  it('is one transaction: a failure after the revoke rolls back the state, the keys, the suspensions and the feed', async () => {
    await seedServer(testDb, 'a', 'joined');
    const id = await seedIdentity(testDb);
    await seedSuspension(testDb, id, 'a');
    await testDb.$transaction((t) => refreshIdentityState(t, id));
    const before = { feed: await feed(), keys: await testDb.serverKey.findMany(), susp: await testDb.identitySuspension.findMany() };
    const stop = new Error('stop');
    await expect(testDb.$transaction(async (t) => { await revokeServer(t, 'a'); throw stop; })).rejects.toBe(stop);
    expect((await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).state).toBe('joined');
    expect(await stateOf(id)).toBe('suspended');
    expect({ feed: await feed(), keys: await testDb.serverKey.findMany(), susp: await testDb.identitySuspension.findMany() }).toEqual(before);
  });

  it('lock order: a revoke that waits for an identity row has taken no feed lock yet (it locks every affected row first, in id order)', async () => {
    await seedServer(testDb, 'a', 'joined');
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await seedIdentity(testDb);
      await seedSuspension(testDb, id, 'a');
      await testDb.$transaction((t) => refreshIdentityState(t, id));
      ids.push(id);
    }
    ids.sort();
    const held = await holdIdentityRow(ids[ids.length - 1]!); // the LAST id: a revoke that refreshes in order has changed the others by then
    const c = newClient();
    try {
      const revoke = c.$transaction((t) => revokeServer(t, 'a'), { timeout: 30_000 });
      await waitForLockWait(testDb);
      const free = await feedLockIsFree();
      held.release();
      await held.done;
      await revoke;
      expect(free).toBe(true);
      for (const id of ids) expect(await stateOf(id)).toBe('active');
    } finally {
      held.release();
      await c.$disconnect();
    }
  });

  it('refreshes the ids in id order, whatever order the suspensions are stored in (the sort in revokeServer, with the rows of its query turned round)', async () => {
    await seedServer(testDb, 'a', 'joined');
    const ids = ['c'.repeat(32), 'a'.repeat(32), 'b'.repeat(32)]; // stored c, a, b
    for (const id of ids) {
      await testDb.identity.create({ data: { id } });
      await seedSuspension(testDb, id, 'a');
    }
    for (const id of [...ids].sort()) await testDb.$transaction((t) => refreshIdentityState(t, id)); // seq 1..3
    // The database may hand the open suspensions back in any order (an index scan happens to give id order), so the
    // query's result is turned round here: only the sort in revokeServer then puts the ids in order.
    await testDb.$transaction((t) => {
      const turned = new Proxy(t, {
        get(target, prop) {
          if (prop === '$queryRaw') {
            return async (...args: unknown[]) => {
              const rows = (await (target.$queryRaw as (...a: unknown[]) => Promise<unknown>)(...args)) as { identity_id?: string }[];
              return rows.length > 1 && rows[0]?.identity_id !== undefined ? [...rows].reverse() : rows;
            };
          }
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      return revokeServer(turned, 'a');
    });
    const lifted = await testDb.identityChange.findMany({ where: { change: 'lifted' }, orderBy: { seq: 'asc' } });
    expect(lifted.map((c) => c.identityId)).toEqual([...ids].sort());
  });

  it('lock order (#37): it locks the identities BEFORE it writes the suspension rows, as a lifter does', async () => {
    await seedServer(testDb, 'a', 'joined');
    const id = await seedIdentity(testDb);
    await seedSuspension(testDb, id, 'a');
    await testDb.$transaction((t) => refreshIdentityState(t, id));
    const held = await holdIdentityRow(id);
    const c = newClient();
    const probe = newClient();
    try {
      const revoke = c.$transaction((t) => revokeServer(t, 'a'), { timeout: 30_000 });
      await waitForLockWait(testDb); // the revoke waits for the identity row
      // The suspension row is still unlocked: a lifter that holds the identity and then asks for it cannot be in a cycle with it.
      const free = await probe.$transaction((t) => t.$queryRaw`SELECT id FROM identity_suspensions WHERE server_id = 'a' FOR UPDATE NOWAIT`).then(() => true, () => false);
      held.release();
      await held.done;
      await revoke;
      expect(free).toBe(true);
    } finally {
      held.release();
      await Promise.all([c.$disconnect(), probe.$disconnect()]);
    }
  });

  it('a suspension this server wrote while the revoke waited for its locks is closed AND its identity refreshed (no suspended id with no open suspension)', async () => {
    await seedServer(testDb, 'a', 'joined');
    const x = await seedIdentity(testDb);
    const y = await seedIdentity(testDb);
    await seedSuspension(testDb, x, 'a');
    await testDb.$transaction((t) => refreshIdentityState(t, x));
    const held = await holdIdentityRow(x); // the revoke waits here, after it read its open suspensions
    const c = newClient();
    try {
      const revoke = c.$transaction((t) => revokeServer(t, 'a'), { timeout: 30_000 });
      await waitForLockWait(testDb);
      // A suspension of y arrives and commits meanwhile (the writer of R8a will lock the server row; this slice has none).
      await seedSuspension(testDb, y, 'a');
      await testDb.$executeRaw`UPDATE identities SET state = 'suspended' WHERE id = ${y}`;
      held.release();
      await held.done;
      await revoke;
      expect(await testDb.identitySuspension.count({ where: { liftedAt: null } })).toBe(0);
      expect(await stateOf(x)).toBe('active');
      expect(await stateOf(y)).toBe('active');
    } finally {
      held.release();
      await c.$disconnect();
    }
  });

  it('a revoke over several ids, in parallel with another server\'s suspension of one of them, neither deadlocks nor leaves a gap', async () => {
    await seedServer(testDb, 'a', 'joined');
    await seedServer(testDb, 'b', 'joined');
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const id = await seedIdentity(testDb);
      await seedSuspension(testDb, id, 'a');
      await testDb.$transaction((t) => refreshIdentityState(t, id));
      ids.push(id);
    }
    ids.sort();
    for (let round = 0; round < 5; round++) {
      await testDb.$executeRaw`UPDATE servers SET state = 'joined', revoked_at = NULL WHERE id = 'a'`;
      await testDb.$executeRaw`UPDATE identity_suspensions SET lifted_at = NULL WHERE server_id = 'a'`;
      await testDb.$executeRaw`DELETE FROM identity_suspensions WHERE server_id = 'b'`;
      const c1 = newClient();
      const c2 = newClient();
      try {
        // b suspends the LAST id (and then the first), a revokes all twelve, at the same time.
        const other = (id: string) => c2.$transaction(async (t) => { await lockIdentities(t, [id]); await t.identitySuspension.create({ data: { identityId: id, serverId: 'b' } }); await refreshIdentityState(t, id); }, { timeout: 30_000 });
        await Promise.all([
          c1.$transaction((t) => revokeServer(t, 'a'), { timeout: 30_000 }),
          other(ids[ids.length - 1]!),
          other(ids[0]!),
        ]);
      } finally {
        await Promise.all([c1.$disconnect(), c2.$disconnect()]);
      }
      expect(await stateOf(ids[0]!)).toBe('suspended');
      expect(await stateOf(ids[ids.length - 1]!)).toBe('suspended');
      for (const id of ids.slice(1, -1)) expect(await stateOf(id)).toBe('active');
      const { lastSeq, changes } = await feed();
      expect(changes.map((c) => c.seq)).toEqual(Array.from({ length: lastSeq }, (_v, i) => i + 1));
    }
  });
});

describe('setServer', () => {
  it('works in any state and changes only what it is given', async () => {
    for (const state of ['pending', 'joined', 'suspended', 'revoked'] as const) {
      await seedServer(testDb, `s-${state}`, state, { prefix: state.slice(0, 3) + 's' });
      await testDb.$transaction((t) => setServer(t, `s-${state}`, { listed: true, canSuspend: true, claimLimitPerDay: 5, pushUrl: 'https://x.example.test/p', displayName: 'New', region: 'us' }));
      const s = await testDb.server.findUniqueOrThrow({ where: { id: `s-${state}` } });
      expect(s).toMatchObject({ state, listed: true, canSuspend: true, claimLimitPerDay: 5, pushUrl: 'https://x.example.test/p', displayName: 'New', region: 'us' });
    }
    await testDb.$transaction((t) => setServer(t, 's-joined', { listed: false }));
    expect(await testDb.server.findUniqueOrThrow({ where: { id: 's-joined' } })).toMatchObject({ listed: false, canSuspend: true, claimLimitPerDay: 5 });
  });

  it('never changes handle_prefix, id, base_url or state: an unknown key is refused (setting-unknown), nothing is written', async () => {
    await seedServer(testDb, 'a', 'joined');
    const before = await testDb.server.findUniqueOrThrow({ where: { id: 'a' } });
    for (const key of ['handlePrefix', 'handle_prefix', 'id', 'baseUrl', 'base_url', 'state', 'approvedAt', 'pushAckedSeq', 'note', 'listd']) {
      expect(await reasonOf(testDb.$transaction((t) => setServer(t, 'a', { listed: true, [key]: 'x' } as never))), key).toBe('setting-unknown');
    }
    expect(await testDb.server.findUniqueOrThrow({ where: { id: 'a' } })).toEqual(before);
  });

  it('refuses a value of the wrong kind (setting-invalid), an empty change (nothing-to-set), an unknown id (server-unknown)', async () => {
    await seedServer(testDb, 'a', 'joined');
    for (const changes of [{ listed: 'yes' }, { canSuspend: 1 }, { claimLimitPerDay: -1 }, { claimLimitPerDay: 1.5 }, { claimLimitPerDay: '5' }, { displayName: '' }, { region: '' }]) {
      expect(await reasonOf(testDb.$transaction((t) => setServer(t, 'a', changes as never))), JSON.stringify(changes)).toBe('setting-invalid');
    }
    expect(await reasonOf(testDb.$transaction((t) => setServer(t, 'a', {})))).toBe('nothing-to-set');
    expect(await reasonOf(testDb.$transaction((t) => setServer(t, 'nope', { listed: true })))).toBe('server-unknown');
  });

  it('in production a push_url that is not https is refused: url-invalid', async () => {
    await seedServer(testDb, 'a', 'joined');
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(await reasonOf(testDb.$transaction((t) => setServer(t, 'a', { pushUrl: 'http://a.example.test/p' })))).toBe('url-invalid');
      delete process.env.NODE_ENV;
      expect(await reasonOf(testDb.$transaction((t) => setServer(t, 'a', { pushUrl: 'http://a.example.test/p' })))).toBe('url-invalid');
    } finally {
      process.env.NODE_ENV = was;
    }
  });

  it('50 parallel suspensions of one joined server: exactly one wins', async () => {
    await seedServer(testDb, 'a', 'joined');
    const clients = Array.from({ length: 10 }, () => newClient());
    try {
      const results = await Promise.all(Array.from({ length: 50 }, (_v, i) => clients[i % 10]!.$transaction((t) => suspendServer(t, 'a')).then(() => 'ok', (e: unknown) => (e as OperatorError).reason)));
      expect(results.filter((r) => r === 'ok')).toHaveLength(1);
      expect(results.filter((r) => r === 'server-not-joined')).toHaveLength(49);
    } finally {
      await Promise.all(clients.map((c) => c.$disconnect()));
    }
  });
});
