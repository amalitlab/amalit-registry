/**
 * The fake registry (R9c, amalit-registry#17). The contract suite of R9b runs against it, and the rest pins what a server's own tests
 * rely on: the scene setters, the clock, the faults, the push, and that its tokens verify with the package's own verifiers.
 */
import { randomBytes, createPrivateKey, type JsonWebKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RegistryClient } from '../client.js';
import { registryContract } from '../contract/suite.js';
import { buildHop, buildLink, receiptHash, verifyChange, verifyLink, verifyReceipt, type RegistryKeyView } from '../index.js';
import { generateServerKeyPair, signRequest } from '../request.js';
import { FakeRegistry } from './fakeRegistry.js';

type Scene = { fake: FakeRegistry; a: RegistryClient; b: RegistryClient; keys: Record<string, { kid: string; privateJwk: JsonWebKey }> };

/** A fake with joined servers `a` (can suspend) and `b`. */
async function scene(options?: ConstructorParameters<typeof FakeRegistry>[0]): Promise<Scene> {
  const fake = new FakeRegistry(options);
  const a = await fake.addServer({ id: 'a', canSuspend: true });
  const b = await fake.addServer({ id: 'b' });
  return { fake, a: a.client, b: b.client, keys: { a: { kid: a.kid, privateJwk: a.privateJwk }, b: { kid: b.kid, privateJwk: b.privateJwk } } };
}
const nm = (tag: string) => `fk${randomBytes(3).toString('hex')}-${tag}`;
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'NO_ERROR';
  } catch (err) {
    return (err as { code: string }).code;
  }
};
async function claim(client: RegistryClient, name: string) {
  const { reservation } = await client.reserve(name);
  const { id } = await client.confirm({ reservation, kind: 'user' });
  const { receipt } = await client.commit(reservation);
  return { reservation, id: id!, receipt };
}

// 1. The one contract suite, against the fake.
registryContract(async () => {
  const fake = new FakeRegistry();
  const added = new Map<string, Awaited<ReturnType<FakeRegistry['addServer']>>>();
  for (const [id, over] of [['a', { canSuspend: true }], ['b', {}], ['c', { claimLimitPerDay: 2 }], ['d', {}]] as const) added.set(id, await fake.addServer({ id, ...over }));
  return {
    client(serverId, key) {
      const own = added.get(serverId);
      if (!own) throw new Error(`no server ${serverId}`);
      return key === undefined ? own.client : new RegistryClient({ registryUrl: fake.url, serverId, key, fetch: fake.fetch });
    },
    async advance(seconds) {
      fake.advance(seconds);
    },
    async registryKeys() {
      return fake.registryKeys();
    },
    async close() {},
  };
});

describe('FakeRegistry', () => {
  it('failNext(.../commit, drop-answer) commits the name and loses the answer; the retry gets the same receipt', async () => {
    const { fake, a } = await scene();
    const name = nm('drop');
    const { reservation } = await a.reserve(name);
    await a.confirm({ reservation, kind: 'user' });
    fake.failNext('/v1/names/commit', 'drop-answer');
    expect(await codeOf(a.commit(reservation))).toBe('REGISTRY_UNAVAILABLE');
    expect(fake.nameState(name)).toBe('active');
    const first = await a.commit(reservation);
    expect((await a.commit(reservation)).receipt).toBe(first.receipt);
    expect(await verifyReceipt(first.receipt, fake.registryKeys())).toMatchObject({ name, holder: { server: 'a' } });
  });

  it('failNext network and internal take no effect; each fault is used once', async () => {
    const { fake, a } = await scene();
    const name = nm('fault');
    fake.failNext('/v1/names/reserve', 'network');
    expect(await codeOf(a.reserve(name))).toBe('REGISTRY_UNAVAILABLE');
    expect(fake.nameState(name)).toBe('free');
    fake.failNext('/v1/names/reserve', 'internal');
    expect(await codeOf(a.reserve(name))).toBe('REGISTRY_UNAVAILABLE');
    expect(fake.nameState(name)).toBe('free');
    expect((await a.reserve(name)).reservation).toBeTruthy();
    expect(fake.nameState(name)).toBe('reserved');
  });

  it('setDown(true) makes every client call throw REGISTRY_UNAVAILABLE, and setDown(false) ends it', async () => {
    const { fake, a } = await scene();
    fake.setDown(true);
    for (const call of [() => a.info(), () => a.checkNames([nm('x')]), () => a.reserve(nm('x')), () => a.changes(), () => a.directory()]) {
      expect(await codeOf(call())).toBe('REGISTRY_UNAVAILABLE');
    }
    fake.setDown(false);
    expect((await a.info()).name).toBeTruthy();
  });

  it('advance(3601) frees an unconfirmed reservation; advance(901) after confirm frees a pending name', async () => {
    const { fake, a, b } = await scene();
    const one = nm('one');
    const two = nm('two');
    await a.reserve(one);
    const { reservation } = await a.reserve(two);
    await a.confirm({ reservation, kind: 'org' });
    expect(fake.nameState(two)).toBe('pending');
    fake.advance(901);
    expect(fake.nameState(two)).toBe('free');
    expect(fake.nameState(one)).toBe('reserved'); // 901 s do not end the 60 minutes
    fake.advance(3601 - 901);
    expect(fake.nameState(one)).toBe('free');
    expect(await b.checkNames([one, two])).toEqual([{ name: one, state: 'free' }, { name: two, state: 'free' }]);
  });

  it('the reservation is 60 minutes and the commit window 900 seconds by the fake clock, to the second', async () => {
    const start = new Date('2030-01-01T00:00:00Z');
    const { fake, a } = await scene({ now: start });
    const reserved = await a.reserve(nm('t'));
    expect(reserved.expiresAt).toBe(new Date(start.getTime() + 3600_000).toISOString());
    const confirmed = await a.confirm({ reservation: reserved.reservation, kind: 'user' });
    expect(confirmed.commitBy).toBe(new Date(start.getTime() + 900_000).toISOString());
    fake.advance(899);
    await a.commit(reserved.reservation); // the last second but one: it still commits
    const late = await a.reserve(nm('late'));
    await a.confirm({ reservation: late.reservation, kind: 'user' });
    fake.advance(900); // the window ends at its last second
    expect(await codeOf(a.commit(late.reservation))).toBe('RESERVATION_NOT_FOUND');
  });

  it("a suspended server's client gets SERVER_SUSPENDED, and after setServerState(id, 'joined') it works again", async () => {
    const { fake, a } = await scene();
    fake.setServerState('a', 'suspended');
    expect(await codeOf(a.checkNames([nm('x')]))).toBe('SERVER_SUSPENDED');
    expect(await codeOf(a.addKey((await generateServerKeyPair()).publicJwk))).toBe('SERVER_SUSPENDED');
    fake.setServerState('a', 'joined');
    expect(await a.checkNames([nm('x')])).toHaveLength(1);
  });

  it('a pending server gets SERVER_NOT_JOINED, a revoked key KEY_NOT_ACTIVE', async () => {
    const { fake } = await scene();
    const pending = await fake.addServer({ id: 'p', state: 'pending' });
    expect(await codeOf(pending.client.checkNames([nm('x')]))).toBe('SERVER_NOT_JOINED');
    fake.setServerState('p', 'joined');
    expect(await pending.client.checkNames([nm('x')])).toHaveLength(1);
    fake.revokeServerKey('p', pending.kid);
    expect(await codeOf(pending.client.checkNames([nm('x')]))).toBe('KEY_NOT_ACTIVE');
    const dir = fake.directory();
    expect(dir.servers.find((s) => s.id === 'p')!.keys).toEqual([expect.objectContaining({ kid: pending.kid, state: 'revoked' })]);
  });

  it("a revoked server's keys are revoked in the directory and its open suspensions are closed", async () => {
    const { fake, a, b } = await scene();
    const { id } = await claim(b, nm('victim'));
    await a.suspend(id);
    expect((await b.suspended('')).ids).toEqual([id]);
    const last = (await b.changes()).last;
    fake.setServerState('a', 'revoked');
    expect(await codeOf(a.checkNames([nm('x')]))).toBe('SERVER_REVOKED');
    expect((await b.suspended('')).ids).toEqual([]);
    expect((await b.changes(last)).changes).toEqual([{ seq: last + 1, id, change: 'lifted' }]);
    const server = fake.directory().servers.find((s) => s.id === 'a')!;
    expect(server.state).toBe('revoked');
    expect(server.keys.length).toBeGreaterThan(0);
    expect(server.keys.every((k) => k.state === 'revoked')).toBe(true);
  });

  it('the identity state rule: a block by the operator, a suspension and a lift number one change per pass between active and blocked', async () => {
    const { fake, a, b } = await scene();
    const { id } = await claim(b, nm('rule'));
    const base = (await b.changes()).last;
    fake.blockIdentity(id, 'suspended');
    expect(await a.suspend(id)).toEqual({ state: 'suspended' }); // already blocked: no change
    fake.blockIdentity(id, 'deleted'); // suspended to deleted: no change
    expect(await a.unsuspend(id)).toEqual({ state: 'deleted' });
    fake.unblockIdentity(id);
    expect(await b.suspended('')).toEqual({ ids: [] });
    expect((await b.changes(base)).changes).toEqual([
      { seq: base + 1, id, change: 'suspended' },
      { seq: base + 2, id, change: 'lifted' },
    ]);
  });

  it('pendingPush returns tokens that verifyChange accepts, in order, after the acked position', async () => {
    const { fake, a, b } = await scene();
    const one = await claim(b, nm('p1'));
    const two = await claim(b, nm('p2'));
    await a.suspend(one.id);
    await a.suspend(two.id);
    await a.unsuspend(one.id);
    const tokens = fake.pendingPush('b');
    const seen = [];
    for (const token of tokens) seen.push(await verifyChange(token, fake.registryKeys(), { issuer: fake.url }));
    expect(seen.map((c) => c.change)).toEqual(['suspended', 'suspended', 'lifted']);
    expect(seen.map((c) => c.seq)).toEqual([1, 2, 3]);
    expect(seen.map((c) => ('id' in c ? c.id : ''))).toEqual([one.id, two.id, one.id]);
    fake.ackPush('b', 2);
    expect(fake.pendingPush('b')).toEqual([tokens[2]]);
    fake.ackPush('b', 3);
    expect(fake.pendingPush('b')).toEqual([]);
    // the same change has the same token for every server
    expect(fake.pendingPush('a')).toEqual(tokens);
  });

  it('a server that joins is sent only the changes made after it joined', async () => {
    const { fake, a, b } = await scene();
    const one = await claim(b, nm('j1'));
    await a.suspend(one.id);
    const late = await fake.addServer({ id: 'late' });
    expect(fake.pendingPush('late')).toEqual([]);
    const pending = await fake.addServer({ id: 'pend', state: 'pending' });
    await a.unsuspend(one.id);
    fake.setServerState('pend', 'joined'); // approved after change 2: it starts there
    expect(fake.pendingPush('pend')).toEqual([]);
    await a.suspend(one.id);
    expect(fake.pendingPush('late')).toHaveLength(2);
    expect(fake.pendingPush('pend')).toHaveLength(1);
    expect((await verifyChange(fake.pendingPush('pend')[0]!, fake.registryKeys())).seq).toBe(3);
    void pending;
    void late;
  });

  it('a suspended or revoked server is pushed nothing; pulling changes(since) moves the acked position', async () => {
    const { fake, a, b } = await scene();
    const { id } = await claim(b, nm('pull'));
    await a.suspend(id);
    expect(fake.pendingPush('b')).toHaveLength(1);
    await b.changes(1);
    expect(fake.pendingPush('b')).toEqual([]);
    await a.unsuspend(id);
    fake.setServerState('b', 'suspended');
    expect(fake.pendingPush('b')).toEqual([]);
  });

  it('forgeChange: a noop with a seq and no id verifies; a revoked key, another typ, an unknown kid and a bad issuer do not', async () => {
    const { fake } = await scene();
    const keys = fake.registryKeys();
    const noop = await fake.forgeChange({ seq: 7, change: 'noop' });
    expect(await verifyChange(noop, keys, { issuer: fake.url })).toEqual({ seq: 7, change: 'noop' });
    const real = await fake.forgeChange({ seq: 9, id: 'ab'.repeat(16), change: 'suspended' });
    expect(await verifyChange(real, keys)).toEqual({ seq: 9, id: 'ab'.repeat(16), change: 'suspended' });

    const old = keys[0]!.kid;
    fake.rotateRegistryKey();
    expect(fake.registryKeys().find((k) => k.kid === old)!.state).toBe('verify_only');
    expect(await verifyChange(await fake.forgeChange({ seq: 1, id: 'ab'.repeat(16), change: 'lifted', kid: old }), fake.registryKeys())).toMatchObject({ seq: 1 });
    fake.setRegistryKeyState(old, 'revoked');
    const revoked = await fake.forgeChange({ seq: 2, id: 'ab'.repeat(16), change: 'lifted', kid: old });
    await expect(verifyChange(revoked, fake.registryKeys())).rejects.toMatchObject({ code: 'CHANGE_INVALID' });
    const otherTyp = await fake.forgeChange({ seq: 3, id: 'ab'.repeat(16), change: 'lifted', typ: 'amalit-receipt+jwt' });
    await expect(verifyChange(otherTyp, fake.registryKeys())).rejects.toMatchObject({ code: 'CHANGE_INVALID' });
    const unknown = await fake.forgeChange({ seq: 4, id: 'ab'.repeat(16), change: 'lifted', kid: 'A'.repeat(43) });
    await expect(verifyChange(unknown, fake.registryKeys())).rejects.toMatchObject({ code: 'CHANGE_INVALID', unknownKid: true });
    await expect(verifyChange(noop, fake.registryKeys(), { issuer: 'https://elsewhere.test' })).rejects.toMatchObject({ code: 'CHANGE_INVALID' });
  });

  it('rotateRegistryKey: receipts of the old key still verify, new ones are signed by the new key', async () => {
    const { fake, b } = await scene();
    const before = await claim(b, nm('rot1'));
    fake.rotateRegistryKey();
    const after = await claim(b, nm('rot2'));
    const keys = fake.registryKeys();
    expect(keys.map((k) => k.state).sort()).toEqual(['current', 'verify_only']);
    await verifyReceipt(before.receipt, keys);
    await verifyReceipt(after.receipt, keys);
    expect(before.receipt.split('.')[0]).not.toBe(after.receipt.split('.')[0]);
  });

  it('calls() records the server, the method and the path, and no body, no query and no token', async () => {
    const { fake, a, b } = await scene();
    const name = nm('secret');
    const { reservation } = await a.reserve(name);
    await a.confirm({ reservation, kind: 'user' });
    await b.changes(0);
    await a.info();
    const calls = fake.calls();
    expect(calls).toEqual([
      { serverId: 'a', method: 'POST', path: '/v1/names/reserve' },
      { serverId: 'a', method: 'POST', path: '/v1/names/confirm' },
      { serverId: 'b', method: 'GET', path: '/v1/identities/changes' },
      { serverId: null, method: 'GET', path: '/v1/info' },
    ]);
    const text = JSON.stringify(calls);
    for (const secret of [name, reservation]) expect(text).not.toContain(secret);
    expect(Object.keys(calls[0]!).sort()).toEqual(['method', 'path', 'serverId']);
  });

  it('a link built with the fake receipts passes verifyLink against the fake directory', async () => {
    const { fake, a, b, keys } = await scene();
    const { id, receipt } = await claim(a, nm('link'));
    const { token } = await buildLink({
      issuer: 'a', kid: keys.a!.kid, privateKey: createPrivateKey({ key: keys.a!.privateJwk, format: 'jwk' }),
      audience: 'b', receipt, earlierHops: [], proof: { m: 'email', value: 'someone@example.test' },
    });
    const verified = await verifyLink(token, {
      self: 'b', registry: fake.url, directory: fake.directory(), directoryFetchedAt: new Date(), now: new Date(),
      claimJti: async () => true,
      fetchBlocked: async () => (await b.suspended('')).ids,
      accepts: { google: true, github: true, email: true },
    });
    expect(verified.claims.sub).toBe(id);
    expect(verified.issuer).toBe('a');
    expect(receiptHash(receipt)).toMatch(/^[A-Za-z0-9_-]+$/);
    // and once the person is suspended, check 7 refuses the next link
    await a.suspend(id);
    const second = await buildLink({
      issuer: 'a', kid: keys.a!.kid, privateKey: createPrivateKey({ key: keys.a!.privateJwk, format: 'jwk' }),
      audience: 'b', receipt, earlierHops: [], proof: { m: 'email', value: 'someone@example.test' },
    });
    await expect(verifyLink(second.token, {
      self: 'b', registry: fake.url, directory: fake.directory(), directoryFetchedAt: new Date(), now: new Date(),
      claimJti: async () => true, fetchBlocked: async () => (await b.suspended('')).ids, accepts: { google: true, github: true, email: true },
    })).rejects.toMatchObject({ code: 'LINK_INVALID', check: 7 });
  });

  it('the request signature is judged as the registry judges it, with its codes', async () => {
    const { fake, keys } = await scene();
    const kept: Array<[string, RequestInit]> = [];
    const spy = ((input: string, init: RequestInit) => {
      kept.push([input, init]);
      return fake.fetch(input, init);
    }) as typeof fetch;
    const client = new RegistryClient({ registryUrl: fake.url, serverId: 'a', key: keys.a!, fetch: spy });
    await client.checkNames([nm('x')]);
    // the same request again: its jti was seen
    const [url, init] = kept[0]!;
    expect((await fake.fetch(url, init)).status).toBe(401);
    expect(JSON.parse(await (await fake.fetch(url, init)).text())).toEqual({ error: { code: 'REQUEST_REPLAYED' } });
    // no header
    expect(JSON.parse(await (await fake.fetch(`${fake.url}/v1/names/check`, { method: 'POST', body: '{"names":["x"]}' })).text())).toEqual({ error: { code: 'UNAUTHENTICATED' } });
    // a body that is not the one signed
    const token = await signRequest({ serverId: 'a', kid: keys.a!.kid, privateKey: createPrivateKey({ key: keys.a!.privateJwk, format: 'jwk' }), registryUrl: fake.url, method: 'POST', path: '/v1/names/check', body: '{"names":["x"]}' });
    const tampered = await fake.fetch(`${fake.url}/v1/names/check`, { method: 'POST', headers: { authorization: `Amalit-Server ${token}` }, body: '{"names":["y"]}' });
    expect(JSON.parse(await tampered.text())).toEqual({ error: { code: 'REQUEST_SIGNATURE_INVALID' } });
    // a token made for another registry
    const other = await signRequest({ serverId: 'a', kid: keys.a!.kid, privateKey: createPrivateKey({ key: keys.a!.privateJwk, format: 'jwk' }), registryUrl: 'https://other.test', method: 'POST', path: '/v1/names/check', body: '{"names":["x"]}' });
    const wrong = await fake.fetch(`${fake.url}/v1/names/check`, { method: 'POST', headers: { authorization: `Amalit-Server ${other}` }, body: '{"names":["x"]}' });
    expect(JSON.parse(await wrong.text())).toEqual({ error: { code: 'REQUEST_SIGNATURE_INVALID' } });
    // an expired token (the signature window is the wall clock, not the fake's)
    const old = await signRequest({ serverId: 'a', kid: keys.a!.kid, privateKey: createPrivateKey({ key: keys.a!.privateJwk, format: 'jwk' }), registryUrl: fake.url, method: 'POST', path: '/v1/names/check', body: '{"names":["x"]}', now: new Date(Date.now() - 600_000) });
    const expired = await fake.fetch(`${fake.url}/v1/names/check`, { method: 'POST', headers: { authorization: `Amalit-Server ${old}` }, body: '{"names":["x"]}' });
    expect(JSON.parse(await expired.text())).toEqual({ error: { code: 'REQUEST_EXPIRED' } });
  });

  it('the fake clock does not move the signature window: a signed call still works after advance of a day', async () => {
    const { fake, a } = await scene();
    fake.advance(86_400);
    expect(await a.checkNames([nm('x')])).toHaveLength(1);
  });

  it('an address that is not the fake is a network error, and a Request is read as a URL with init', async () => {
    const { fake, keys } = await scene();
    const elsewhere = new RegistryClient({ registryUrl: 'https://elsewhere.test', serverId: 'a', key: keys.a!, fetch: fake.fetch });
    expect(await codeOf(elsewhere.info())).toBe('REGISTRY_UNAVAILABLE');
    const viaRequest = await fake.fetch(new Request(`${fake.url}/v1/info`));
    expect(viaRequest.status).toBe(200);
  });

  it('scene setters: reserveWord, importRetired, setPrefixLength and the prefix limit', async () => {
    const { fake, a, b } = await scene();
    fake.reserveWord('mine-only');
    fake.importRetired(['gone-name']);
    expect(await codeOf(a.reserve('mine-only'))).toBe('NAME_TAKEN');
    expect(await codeOf(a.reserve('gone-name'))).toBe('NAME_TAKEN');
    expect(fake.nameState('mine-only')).toBe('reserved');
    expect(fake.nameState('gone-name')).toBe('retired');
    expect(await b.checkNames(['mine-only', 'gone-name', 'ama', 'tmp-x', 'Bad_Name'])).toEqual([
      { name: 'mine-only', state: 'taken' }, { name: 'gone-name', state: 'taken' }, { name: 'ama', state: 'taken' },
      { name: 'tmp-x', state: 'taken' }, { name: 'Bad_Name', error: { code: 'NAME_INVALID' } },
    ]);
    expect(await codeOf(b.suspended('0'))).toBe('PREFIX_TOO_LONG');
    fake.setPrefixLength(2);
    expect(await b.suspended('00')).toEqual({ ids: [] });
    expect(await codeOf(b.suspended('000'))).toBe('PREFIX_TOO_LONG');
    expect((await a.info()).prefixLength).toBe(2);
  });

  it('the daily claim limit and the daily key limit count by the fake clock', async () => {
    const fake = new FakeRegistry();
    const c = await fake.addServer({ id: 'c', claimLimitPerDay: 1 });
    await c.client.reserve(nm('l1'));
    expect(await codeOf(c.client.reserve(nm('l2')))).toBe('CLAIM_LIMIT_REACHED');
    fake.advance(86_400);
    expect((await c.client.reserve(nm('l3'))).reservation).toBeTruthy();

    // keys: its first and four more in the day; the sixth is RATE_LIMITED; a day later there is room again
    const k = await fake.addServer({ id: 'k' });
    let client = k.client;
    let current = k.kid;
    for (let n = 0; n < 4; n++) {
      const next = await generateServerKeyPair();
      await client.addKey(next.publicJwk);
      client = new RegistryClient({ registryUrl: fake.url, serverId: 'k', key: next, fetch: fake.fetch });
      await client.retireKey(current);
      current = next.kid;
    }
    expect(await codeOf(client.addKey((await generateServerKeyPair()).publicJwk))).toBe('RATE_LIMITED');
    fake.advance(86_401);
    await expect(client.addKey((await generateServerKeyPair()).publicJwk)).resolves.toBeDefined();
  });

  it('addKey: two active keys are the most (KEY_LIMIT_REACHED), a known key is BAD_REQUEST, a retired key cannot sign', async () => {
    const { fake, a, keys } = await scene();
    const second = await generateServerKeyPair();
    await a.addKey(second.publicJwk);
    expect(await codeOf(a.addKey((await generateServerKeyPair()).publicJwk))).toBe('KEY_LIMIT_REACHED');
    const viaSecond = new RegistryClient({ registryUrl: fake.url, serverId: 'a', key: second, fetch: fake.fetch });
    await viaSecond.retireKey(keys.a!.kid);
    expect(await codeOf(viaSecond.addKey(second.publicJwk))).toBe('BAD_REQUEST'); // a key the registry knows, in any state
    expect(await codeOf(viaSecond.addKey({ kty: 'OKP', crv: 'Ed25519', x: keys.a!.privateJwk.x! }))).toBe('BAD_REQUEST');
    expect(await codeOf(viaSecond.addKey({ kty: 'OKP', crv: 'Ed25519', x: 'short' }))).toBe('BAD_REQUEST');
    expect(await codeOf(a.checkNames([nm('x')]))).toBe('KEY_NOT_ACTIVE');
    const dir = fake.directory().servers.find((s) => s.id === 'a')!;
    expect(dir.keys.map((k) => [k.kid, k.state]).sort()).toEqual([[keys.a!.kid, 'retired'], [second.kid, 'active']].sort());
  });

  it('the directory: pending servers are not listed, order is bytewise, the ETag is the SHA-256 of the body and changes with it', async () => {
    const fake = new FakeRegistry();
    const z = await fake.addServer({ id: 'zed' });
    await fake.addServer({ id: 'alpha', url: 'https://alpha.example.test', prefixCode: 'alph' });
    await fake.addServer({ id: 'hidden', state: 'pending' });
    const first = await z.client.directory();
    if (first.notModified) throw new Error('first read');
    expect(first.directory.servers.map((s) => s.id)).toEqual(['alpha', 'zed']);
    expect(first.directory.servers[0]).toMatchObject({ url: 'https://alpha.example.test', handlePrefix: 'tmp-alph-', state: 'joined' });
    expect(first.directory).toEqual(fake.directory());
    expect(await z.client.directory(first.etag)).toEqual({ notModified: true });
    fake.setServerState('alpha', 'suspended');
    const next = await z.client.directory(first.etag);
    if (next.notModified) throw new Error('changed');
    expect(next.etag).not.toBe(first.etag);
    expect(next.directory.servers[0]!.state).toBe('suspended');
  });

  it('a rename: the receipt of the old name is needed, the commit retires it, a stale receipt is RECEIPT_STALE, another holder NOT_HOLDER', async () => {
    const { fake, a, b } = await scene();
    const oldName = nm('old');
    const old = await claim(a, oldName);
    const fresh = nm('new');
    const { reservation } = await a.reserve(fresh);
    expect(await codeOf(b.confirm({ reservation: (await b.reserve(nm('o2'))).reservation, kind: 'user', previousReceipt: old.receipt }))).toBe('NOT_HOLDER');
    const confirmed = await a.confirm({ reservation, kind: 'user', previousReceipt: old.receipt });
    expect(confirmed.id).toBe(old.id);
    await a.commit(reservation);
    expect(fake.nameState(oldName)).toBe('retired');
    expect(fake.nameState(fresh)).toBe('active');
    const second = await a.reserve(nm('again'));
    expect(await codeOf(a.confirm({ reservation: second.reservation, kind: 'user', previousReceipt: old.receipt }))).toBe('RECEIPT_STALE');
    expect(await codeOf(a.confirm({ reservation: second.reservation, kind: 'user', previousReceipt: 'not-a-receipt' }))).toBe('RECEIPT_INVALID');
  });

  it('the fake imports only jose, zod, node and the package itself, so a server installs nothing else', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const dir = new URL('./', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))) {
      const text = readFileSync(new URL(file, dir), 'utf8');
      for (const match of text.matchAll(/(?:from|import\()\s*'([^']+)'/g)) {
        const spec = match[1]!;
        expect(spec.startsWith('.') || spec.startsWith('node:') || spec === 'jose' || spec === 'zod', `${file}: ${spec}`).toBe(true);
        if (spec.startsWith('.')) expect(spec, `${file}: ${spec}`).not.toMatch(/^(\.\.\/){2,}/);
      }
    }
  });
});

// R14a (amalit-registry#21): the presenting phase of a reissue, as the registry answers it.
describe('FakeRegistry: reissue (presenting)', () => {
  it('outside a reissue the route answers REISSUE_CLOSED', async () => {
    const { a } = await scene();
    expect(await codeOf(a.reissue({ done: true }))).toBe('REISSUE_CLOSED');
  });

  it('a bad list is a rejected promise, not a synchronous throw (reissue is async like the newer methods)', async () => {
    const { a } = await scene();
    let promise: Promise<unknown> | undefined;
    expect(() => {
      promise = a.reissue({ held: Array.from({ length: 101 }, () => 'x') });
    }).not.toThrow();
    expect(await codeOf(promise as Promise<unknown>)).toBe('BAD_REQUEST');
  });

  it('openReissue makes the old key reissue_only and a new one current, and notes what servers hold; it issues nothing', async () => {
    const { fake, a, b } = await scene();
    const one = await claim(a, nm('one'));
    const two = await claim(a, nm('two'));
    const oldKid = fake.registryKeys().find((k) => k.state === 'current')!.kid;
    fake.openReissue();
    const states = Object.fromEntries(fake.registryKeys().map((k) => [k.kid, k.state]));
    expect(states[oldKid]).toBe('reissue_only');
    expect(Object.values(states).filter((s) => s === 'current')).toHaveLength(1);
    expect(() => fake.openReissue()).toThrow();
    const answer = await a.reissue({ held: [one.receipt, 'junk', two.receipt], done: true });
    expect(answer).toEqual({ held: [{ status: 'noted' }, { status: 'refused', code: 'RECEIPT_INVALID' }, { status: 'noted' }], done: true });
    expect(JSON.stringify(answer)).not.toContain(one.receipt);
    expect(fake.reissueNotes().map((n) => [n.kind, n.server, n.id, n.exposed])).toEqual([['held', 'a', one.id, true], ['held', 'a', two.id, true]]);
    // b is not the holder; after done a `gone` list is BAD_REQUEST, and held under the old key REISSUE_CLOSED (only the new key, R14b)
    expect((await b.reissue({ held: [one.receipt] })).held).toEqual([{ status: 'refused', code: 'NOT_HOLDER' }]);
    expect(await codeOf(a.reissue({ gone: ['x'], held: [one.receipt] }))).toBe('BAD_REQUEST');
    expect((await a.reissue({ held: [one.receipt] })).held).toEqual([{ status: 'refused', code: 'REISSUE_CLOSED' }]);
    expect(fake.reissueNotes()).toHaveLength(2);
  });

  it('notes a receipt under the new key too, as not exposed', async () => {
    const { fake, a } = await scene();
    fake.openReissue();
    const { reservation } = await a.reserve(nm('fresh'));
    await a.confirm({ reservation, kind: 'user' });
    const { receipt } = await a.commit(reservation);
    expect((await a.reissue({ held: [receipt] })).held).toEqual([{ status: 'noted' }]);
    expect(fake.reissueNotes().map((n) => n.exposed)).toEqual([false]);
  });

  it('notes gone and orphaned names for active names only, and a rename with an old-key receipt is REISSUE_OPEN', async () => {
    const { fake, a, b } = await scene();
    const held = await claim(b, nm('held'));
    const name = verifyName(held.receipt);
    fake.openReissue();
    await a.reissue({ gone: [name, nm('nowhere')], orphaned: [name] });
    expect(fake.reissueNotes().map((n) => [n.kind, n.server])).toEqual([['gone', 'a'], ['orphaned', 'a']]);
    const { reservation } = await a.reserve(nm('new'));
    expect(await codeOf(b.confirm({ reservation, kind: 'user', previousReceipt: held.receipt }))).toBe('REISSUE_OPEN');
  });

  it('REISSUE_NOTE_LIMIT: past the cap of gone and orphaned notes the whole call is refused and leaves no note of it; other servers and held are untouched', async () => {
    const { fake, a, b } = await scene({ maxNotesPerServer: 2 });
    const names: string[] = [];
    for (let i = 0; i < 3; i++) names.push(verifyName((await claim(a, nm(`cap${i}`))).receipt));
    const held = await claim(b, nm('theirs'));
    fake.openReissue();
    expect((await a.reissue({ gone: names.slice(0, 2) })).done).toBe(false);
    expect(await codeOf(a.reissue({ orphaned: [names[2]!] }))).toBe('REISSUE_NOTE_LIMIT');
    expect(fake.reissueNotes().filter((n) => n.server === 'a')).toHaveLength(2);
    expect((await b.reissue({ held: [held.receipt] })).held).toEqual([{ status: 'noted' }]);
    expect(fake.reissueNotes().filter((n) => n.server === 'b')).toHaveLength(1);
  });

  it('refuses what the registry refuses: an invalid name or a list over 100 is BAD_REQUEST, and the client refuses the list before any call', async () => {
    const { fake, a } = await scene();
    fake.openReissue();
    expect(await codeOf(a.reissue({ gone: ['NOT A NAME'] }))).toBe('BAD_REQUEST');
    expect(await codeOf(Promise.resolve().then(() => a.reissue({ orphaned: Array.from({ length: 101 }, (_v, i) => `n${i}`) })))).toBe('BAD_REQUEST');
    expect(fake.calls().filter((c) => c.path === '/v1/receipts/reissue')).toHaveLength(1);
  });
});

// R14b (amalit-registry#22): judging, issuing, the review and the close, as the registry does them.
describe('FakeRegistry: reissue (judged, issue, close)', () => {
  const viewOf = (fake: FakeRegistry): RegistryKeyView[] => fake.registryKeys();

  it('judgeReissue is refused until every joined server is done; a clean receipt is then answered with a new one under the new key', async () => {
    const { fake, a, b } = await scene();
    const one = await claim(a, nm('one'));
    fake.openReissue();
    await a.reissue({ held: [one.receipt], done: true });
    expect(() => fake.judgeReissue()).toThrow(/reissue-servers-not-done/);
    await b.reissue({ done: true });
    expect(fake.judgeReissue()).toEqual({ clean: 1, review: 0 });
    const answer = await a.reissue({ held: [one.receipt] });
    expect(answer).toMatchObject({ held: [{ status: 'issued' }], done: true, linkedDone: false });
    const fresh = (answer.held![0] as { receipt: string }).receipt;
    const verified = await verifyReceipt(fresh, viewOf(fake), { issuer: fake.url });
    expect(verified).toMatchObject({ name: verifyName(one.receipt), kind: 'user', sub: one.id, holder: { server: 'a' } });
    // b is not the holder; gone and done are BAD_REQUEST in the judged phase
    expect((await b.reissue({ held: [one.receipt] })).held).toEqual([{ status: 'refused', code: 'NOT_HOLDER' }]);
    expect(await codeOf(a.reissue({ done: true }))).toBe('BAD_REQUEST');
  });

  it('a name from two servers goes to review; settling issues for the chosen server only', async () => {
    const { fake, a, b } = await scene();
    const one = await claim(a, nm('one'));
    fake.openReissue();
    await a.reissue({ held: [one.receipt], done: true });
    await b.reissue({ gone: [verifyName(one.receipt)], done: true });
    expect(fake.judgeReissue()).toEqual({ clean: 0, review: 1 });
    expect((await a.reissue({ held: [one.receipt] })).held).toEqual([{ status: 'review' }]);
    fake.settleReissue({ name: verifyName(one.receipt), server: 'a', decision: 'issue' });
    expect((await a.reissue({ held: [one.receipt] })).held![0]!.status).toBe('issued');
  });

  it('linked answers matches, pending, review, then keep or refuse; invalid is never refuse', async () => {
    const { fake, a, b } = await scene();
    const one = await claim(a, nm('one'));
    const two = await claim(a, nm('two'));
    fake.openReissue();
    await a.reissue({ held: [one.receipt, two.receipt], done: true });
    await b.reissue({ gone: [verifyName(two.receipt)], done: true });
    fake.judgeReissue();
    const linked = await b.reissue({ linked: [one.receipt, two.receipt, 'junk'] });
    expect(linked.linked).toEqual([{ status: 'matches' }, { status: 'pending' }, { status: 'invalid', code: 'RECEIPT_INVALID' }]);
    fake.settleReissue({ name: verifyName(two.receipt), server: 'a', decision: 'refuse' });
    expect((await b.reissue({ linked: [two.receipt] })).linked).toEqual([{ status: 'review' }]);
    fake.settleReissue({ server: 'b', allLinked: true, decision: 'keep' });
    expect((await b.reissue({ linked: [two.receipt], linkedDone: true })).linked).toEqual([{ status: 'keep' }]);
  });

  it('after done, a receipt under the new key is still noted until the judging; it is never issued anew, and issue is refused beside it', async () => {
    const { fake, a, b } = await scene();
    fake.openReissue();
    await a.reissue({ done: true });
    const fresh = nm('fresh');
    const { reservation } = await a.reserve(fresh);
    await a.confirm({ reservation, kind: 'user' });
    const { receipt } = await a.commit(reservation);
    expect((await a.reissue({ held: [receipt] })).held).toEqual([{ status: 'noted' }]);
    await b.reissue({ done: true });
    expect(fake.judgeReissue()).toEqual({ clean: 1, review: 0 });
    expect((await a.reissue({ held: [receipt] })).held).toEqual([{ status: 'refused', code: 'REISSUE_CLOSED' }]);
    expect(() => fake.settleReissue({ name: fresh, server: 'a', decision: 'issue' })).toThrow(/reissue-no-exposed-note/);
    // after the judging the window is closed
    const late = await a.reserve(nm('late'));
    await a.confirm({ reservation: late.reservation, kind: 'user' });
    const lateReceipt = (await a.commit(late.reservation)).receipt;
    expect((await a.reissue({ held: [lateReceipt] })).held).toEqual([{ status: 'refused', code: 'REISSUE_CLOSED' }]);
    expect(fake.reissueNotes()).toHaveLength(1);
  });

  it('closeReissue refuses before the judging, while a linked note is open or a server has not sent linkedDone; then revokes the old key', async () => {
    const { fake, a, b } = await scene();
    const one = await claim(a, nm('one'));
    const oldKid = fake.registryKeys().find((k) => k.state === 'current')!.kid;
    fake.openReissue();
    await a.reissue({ held: [one.receipt], done: true });
    await b.reissue({ done: true });
    expect(() => fake.closeReissue()).toThrow(/reissue-not-judged/);
    fake.judgeReissue();
    expect(() => fake.closeReissue()).toThrow(/reissue-linked-incomplete/);
    await a.reissue({ linkedDone: true });
    expect(fake.closeReissue({ acceptIncomplete: true })).toEqual({ withoutReceipt: 0, incomplete: ['b'] });
    expect(fake.registryKeys().find((k) => k.kid === oldKid)!.state).toBe('revoked');
    expect(fake.reissueNotes()).toEqual([]);
    expect(await codeOf(a.reissue({ held: [one.receipt] }))).toBe('REISSUE_CLOSED');
  });
});

function verifyName(receipt: string): string {
  return (JSON.parse(Buffer.from(receipt.split('.')[1]!, 'base64url').toString('utf8')) as { name: string }).name;
}

// R15 (amalit-registry#23): rehome, as the registry answers it. The fake does not check the hops' signatures or times.
describe('FakeRegistry: rehome', () => {
  it('outside a rehome the route answers REHOME_CLOSED; a note waits for the operator; two servers go to review; the approved one is issued', async () => {
    const { fake, a, b } = await scene();
    const c = (await fake.addServer({ id: 'c' })).client;
    const held = await claim(a, nm('held'));
    const pair = await generateServerKeyPair();
    const hopTo = (to: string) => buildHop({ issuer: 'a', kid: pair.kid, privateKey: createPrivateKey({ key: pair.privateJwk, format: 'jwk' }), audience: to, sub: held.id!, receipt: held.receipt });
    const at = new Date().toISOString();
    expect(await codeOf(b.rehome({ receipt: held.receipt, hops: [await hopTo('b')], storedAt: at }))).toBe('REHOME_CLOSED');
    fake.setServerState('a', 'revoked');
    fake.openRehome('a');
    expect(() => fake.openRehome('a')).toThrow();
    expect(await b.rehome({ receipt: held.receipt, hops: [await hopTo('b')], storedAt: at })).toEqual({ status: 'noted' });
    expect(await codeOf(b.rehome({ receipt: held.receipt, hops: [await hopTo('c')], storedAt: at }))).toBe('RECEIPT_INVALID');
    expect(await c.rehome({ receipt: held.receipt, hops: [await hopTo('c')], storedAt: at })).toEqual({ status: 'review' });
    expect(fake.rehomeNotes().map((n) => n.verdict)).toEqual(['review', 'review']);
    fake.settleRehome(verifyName(held.receipt), 'b', 'approve');
    const issued = await b.rehome({ receipt: held.receipt, hops: [await hopTo('b')], storedAt: at });
    expect(issued.status).toBe('issued');
    expect(await c.rehome({ receipt: held.receipt, hops: [await hopTo('c')], storedAt: at })).toEqual({ status: 'refused' });
    fake.closeRehome();
    expect(await codeOf(b.rehome({ receipt: held.receipt, hops: [await hopTo('b')], storedAt: at }))).toBe('REHOME_CLOSED');
  });
});
