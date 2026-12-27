import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { bindDigest, buildHop, buildLink, receiptHash, RegistryClientError, verifyChain, verifyLink, type VerifyLinkContext } from './index.js';
import { directoryOf, loadKeys, privateKeyOf, sign, TEST_ACCEPTS, TEST_BIND_SHAPE, TEST_NOW, TEST_PROOF, TEST_REGISTRY, TEST_SUB, testReceipt } from '../scripts/kit.js';
import type { LinkVector } from '../scripts/make-vectors.js';

const keys = loadKeys();
const directory = directoryOf(keys);
const srv = (id: string, state = 'active') => keys.servers[id]![state]!;
const SELF = 'c';
const FETCHED = new Date(TEST_NOW.getTime() - 5_000);

async function receiptAndHops(path: string[]): Promise<{ rc: string; hops: string[] }> {
  const rc = await testReceipt(keys);
  const hops: string[] = [];
  for (let i = 0; i + 1 < path.length; i++) {
    hops.push(await buildHop({ issuer: path[i]!, kid: srv(path[i]!).kid, privateKey: await privateKeyOf(srv(path[i]!)), audience: path[i + 1]!, sub: TEST_SUB, receipt: rc, now: TEST_NOW }));
  }
  return { rc, hops };
}

/** A good link from `a` (alone) or from the last server of `path`, built by the package. */
async function good(path: string[] = ['a'], now = new Date(TEST_NOW.getTime() - 5_000), proof?: { m: string; value: string; team?: string } | undefined): Promise<{ token: string; jti: string; exp: number; rc: string }> {
  const { rc, hops } = await receiptAndHops(path);
  const issuer = path[path.length - 1]!;
  const built = await buildLink({ issuer, kid: srv(issuer).kid, privateKey: await privateKeyOf(srv(issuer)), audience: SELF, receipt: rc, earlierHops: hops, proof: (proof ?? TEST_PROOF) as never, now });
  return { ...built, rc };
}

function ctx(over: Partial<VerifyLinkContext> = {}): VerifyLinkContext & { claimJti: ReturnType<typeof vi.fn>; fetchBlocked: ReturnType<typeof vi.fn> } {
  return {
    self: SELF,
    registry: TEST_REGISTRY,
    directory,
    directoryFetchedAt: FETCHED,
    now: TEST_NOW,
    claimJti: vi.fn(async () => true),
    fetchBlocked: vi.fn(async () => []),
    accepts: TEST_ACCEPTS,
    ...over,
  } as never;
}

const failure = async (p: Promise<unknown>): Promise<RegistryClientError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(RegistryClientError);
    return e as RegistryClientError;
  }
  throw new Error('did not fail');
};

describe('verifyLink', () => {
  it('accepts a good link, once: a second call whose claimJti answers false fails with check 2', async () => {
    const { token, jti, exp } = await good();
    const c = ctx();
    const link = await verifyLink(token, c);
    expect(link).toMatchObject({ jti, exp, issuer: 'a' });
    expect(link.claims.sub).toBe(TEST_SUB);
    expect(c.claimJti).toHaveBeenCalledWith(jti, exp);

    const second = ctx({ claimJti: vi.fn(async () => false) as never });
    const err = await failure(verifyLink(token, second));
    expect([err.code, err.check]).toEqual(['LINK_INVALID', 2]);
  });

  it('claimJti is not called for a link that fails check 1, or the time part of check 2', async () => {
    const { token } = await good();
    const flipped = `${token.split('.').slice(0, 2).join('.')}.${(token.split('.')[2]![0] === 'A' ? 'B' : 'A') + token.split('.')[2]!.slice(1)}`;
    for (const [t, now, check] of [
      [flipped, TEST_NOW, 1],
      [token, new Date(TEST_NOW.getTime() + 400_000), 2], // expired
      [token, new Date(TEST_NOW.getTime() - 400_000), 2], // from the future
    ] as const) {
      const c = ctx({ now, directoryFetchedAt: new Date(now.getTime() - 5_000) });
      const err = await failure(verifyLink(t, c));
      expect(err.check).toBe(check);
      expect(c.claimJti).not.toHaveBeenCalled();
    }
    const wrongAudience = ctx({ self: 'd' });
    expect((await failure(verifyLink(token, wrongAudience))).check).toBe(2);
    expect(wrongAudience.claimJti).not.toHaveBeenCalled();
  });

  it('a link lives to its exp, and not a second longer: now = exp is refused, one second before is accepted', async () => {
    const { token } = await good(['a'], new Date(TEST_NOW.getTime() - 299_000)); // iat = now - 299, exp = now + 1
    await verifyLink(token, ctx());
    const { token: late } = await good(['a'], new Date(TEST_NOW.getTime() - 300_000)); // exp = now
    expect((await failure(verifyLink(late, ctx()))).check).toBe(2);
  });

  it('fetchBlocked is called once, with the receipt\'s sub, and only after checks 1 to 6', async () => {
    const c = ctx();
    await verifyLink((await good()).token, c);
    expect(c.fetchBlocked).toHaveBeenCalledTimes(1);
    expect(c.fetchBlocked).toHaveBeenCalledWith(TEST_SUB);

    const dir = new URL('../vectors/link/', import.meta.url);
    let tried = 0;
    for (const f of readdirSync(dir)) {
      const v = JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as LinkVector;
      if (typeof v.expect !== 'object' || v.expect.code !== 'LINK_INVALID' || (v.expect.check ?? 0) >= 7) continue;
      const cc = ctx({ accepts: v.accepts, directory: v.directory, directoryFetchedAt: new Date(v.directoryFetchedAt), now: new Date(v.now), self: v.self, registry: v.registry, claimJti: vi.fn(async () => !v.jtiSeen) as never });
      await failure(verifyLink(v.token, cc));
      expect(cc.fetchBlocked, v.name).not.toHaveBeenCalled();
      tried++;
    }
    expect(tried).toBeGreaterThan(30);
  });

  it('an id in the blocked answer fails with check 7; one that is not in it does not', async () => {
    const { token } = await good();
    expect((await failure(verifyLink(token, ctx({ fetchBlocked: vi.fn(async () => ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', TEST_SUB]) as never })))).check).toBe(7);
    await verifyLink(token, ctx({ fetchBlocked: vi.fn(async () => ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']) as never }));
  });

  it('an error from fetchBlocked passes through unchanged (the caller turns it into REGISTRY_UNAVAILABLE)', async () => {
    const boom = new Error('network');
    const c = ctx({ fetchBlocked: vi.fn(async () => { throw boom; }) as never });
    await expect(verifyLink((await good()).token, c)).rejects.toBe(boom);
    expect(c.claimJti, 'the link is used up: the jti was recorded before the query').toHaveBeenCalledTimes(1);
  });

  it('a copy 60 seconds old passes and 61 seconds old is COPIES_STALE; one dated ahead is stale too', async () => {
    const { token } = await good();
    await verifyLink(token, ctx({ directoryFetchedAt: new Date(TEST_NOW.getTime() - 60_000) }));
    for (const age of [61_000, -61_000]) {
      const c = ctx({ directoryFetchedAt: new Date(TEST_NOW.getTime() - age) });
      const err = await failure(verifyLink(token, c));
      expect([err.code, err.check]).toEqual(['COPIES_STALE', undefined]);
      expect(c.claimJti).not.toHaveBeenCalled();
    }
  });

  it('the checks run in order: a link bad at checks 1 and 5 reports 1; bad at 4 and 5 reports 4; bad at 5 and 6 reports 5', async () => {
    const rc = await testReceipt(keys);
    const mk = async (hops: Array<{ iss: string; aud: string; sub?: string }>, linkIssuer: string, tamper = false): Promise<string> => {
      const built: string[] = [];
      for (const h of hops) built.push(await buildHop({ issuer: h.iss, kid: srv(h.iss).kid, privateKey: await privateKeyOf(srv(h.iss)), audience: h.aud, sub: h.sub ?? TEST_SUB, receipt: rc, now: TEST_NOW }));
      const payload = { v: 1, iss: linkIssuer, aud: SELF, iat: TEST_NOW.getTime() / 1000 - 5, exp: TEST_NOW.getTime() / 1000 + 295, jti: 'AAAAAAAAAAAAAAAAAAAAAA', receipt: rc, hops: built, bind: TEST_BIND_SHAPE };
      const token = await sign(srv(linkIssuer), 'EdDSA', { typ: 'amalit-link+jwt' }, payload);
      return tamper ? `${token.split('.').slice(0, 2).join('.')}.${(token.split('.')[2]![0] === 'A' ? 'B' : 'A') + token.split('.')[2]!.slice(1)}` : token;
    };
    // 1 and 5: the link's signature is bad, and a hop names another identity.
    expect((await failure(verifyLink(await mk([{ iss: 'a', aud: SELF, sub: 'f'.repeat(32) }], 'a', true), ctx()))).check).toBe(1);
    // 4 and 5: the chain does not start at the holder, and its hop names another identity.
    expect((await failure(verifyLink(await mk([{ iss: 'b', aud: SELF, sub: 'f'.repeat(32) }], 'b'), ctx()))).check).toBe(4);
    // 5 and 6: a hop names another identity, and the chain runs through a revoked server.
    expect((await failure(verifyLink(await mk([{ iss: 'a', aud: 'r', sub: 'f'.repeat(32) }, { iss: 'r', aud: 'b' }, { iss: 'b', aud: SELF }], 'b'), ctx()))).check).toBe(5);
  });

  it('the bind of a good link is returned, with the digest of its jti (check 8 passes)', async () => {
    const { token, jti } = await good(['a'], undefined, { m: 'github', value: '12345' });
    const v = await verifyLink(token, ctx());
    expect(v.bind).toEqual({ m: 'github', d: bindDigest({ jti, m: 'github', value: '12345' }) });
  });

  it('a failure holds a code and a check number, never a name, an id or a token (U5)', async () => {
    const dir = new URL('../vectors/link/', import.meta.url);
    for (const f of readdirSync(dir)) {
      const v = JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as LinkVector;
      if (typeof v.expect !== 'object') continue;
      const cc = ctx({ accepts: v.accepts, directory: v.directory, directoryFetchedAt: new Date(v.directoryFetchedAt), now: new Date(v.now), self: v.self, registry: v.registry, claimJti: vi.fn(async () => !v.jtiSeen) as never, fetchBlocked: vi.fn(async () => v.blocked ?? []) as never });
      const err = await failure(verifyLink(v.token, cc));
      const seen = `${err.message} ${err.name} ${JSON.stringify(err)} ${err.stack ?? ''}`;
      expect(err.message, v.name).toBe(err.code);
      for (const secret of [TEST_SUB, 'holger', ...v.token.split('.').filter((p) => p.length > 20)]) expect(seen.includes(secret), `${v.name}: ${secret.slice(0, 8)}`).toBe(false);
    }
  });
});

describe('check 8: bind is one entry, of a kind this server accepts', () => {
  /** A link whose bind claim is `bind` (any shape), built by hand around a good one-hop chain. */
  const withBind = async (bind: unknown, omit = false): Promise<string> => {
    const rc = await testReceipt(keys);
    const now = TEST_NOW.getTime() / 1000;
    const hop = await buildHop({ issuer: 'a', kid: srv('a').kid, privateKey: await privateKeyOf(srv('a')), audience: SELF, sub: TEST_SUB, receipt: rc, now: TEST_NOW });
    const payload = { v: 1, iss: 'a', aud: SELF, iat: now - 5, exp: now + 295, jti: 'AAAAAAAAAAAAAAAAAAAAAA', receipt: rc, hops: [hop], ...(omit ? {} : { bind }) };
    return sign(srv('a'), 'EdDSA', { typ: 'amalit-link+jwt' }, payload);
  };
  const D = 'x'.repeat(43);
  const refused = async (token: string, over: Partial<VerifyLinkContext> = {}): Promise<number | undefined> => (await failure(verifyLink(token, ctx(over)))).check;

  it('refuses a missing bind, two entries, an unknown method, a bad digest and an extra member', async () => {
    expect(await refused(await withBind(undefined, true))).toBe(8);
    expect(await refused(await withBind([{ m: 'google', d: D }, { m: 'github', d: D }]))).toBe(8);
    expect(await refused(await withBind({ m: 'twitter', d: D }))).toBe(8);
    expect(await refused(await withBind({ m: 'google', d: 'x'.repeat(42) }))).toBe(8);
    expect(await refused(await withBind({ m: 'google', d: `${'x'.repeat(42)}=` }))).toBe(8);
    expect(await refused(await withBind({ m: 'google', d: D, extra: 1 }))).toBe(8);
    expect(await refused(await withBind({ m: 'google', d: D, team: 'TEAM123456' }))).toBe(8);
    expect(await refused(await withBind(null))).toBe(8);
  });

  it('a method this server does not accept is refused, one it accepts passes', async () => {
    const t = await withBind({ m: 'email', d: D });
    expect(await refused(t, { accepts: { ...TEST_ACCEPTS, email: false } })).toBe(8);
    await verifyLink(t, ctx());
    expect(await refused(await withBind({ m: 'google', d: D }), { accepts: { ...TEST_ACCEPTS, google: false } })).toBe(8);
    expect(await refused(await withBind({ m: 'github', d: D }), { accepts: { ...TEST_ACCEPTS, github: false } })).toBe(8);
  });

  it('apple passes only for the one developer team this server accepts', async () => {
    const t = await withBind({ m: 'apple', d: D, team: 'TEAM123456' });
    await verifyLink(t, ctx());
    expect(await refused(await withBind({ m: 'apple', d: D, team: 'OTHERTEAM1' }))).toBe(8);
    expect(await refused(await withBind({ m: 'apple', d: D }))).toBe(8);
    const { appleTeam: _t, ...noApple } = TEST_ACCEPTS;
    expect(await refused(t, { accepts: noApple })).toBe(8);
  });

  it('comes last: after the prefix query, and a bind that is bad does not hide a blocked id', async () => {
    const c = ctx();
    await failure(verifyLink(await withBind({ m: 'twitter', d: D }), c));
    expect(c.fetchBlocked).toHaveBeenCalledTimes(1);
    const blocked = ctx({ fetchBlocked: vi.fn(async () => [TEST_SUB]) as never });
    expect((await failure(verifyLink(await withBind({ m: 'twitter', d: D }), blocked))).check).toBe(7);
  });

  it('the failure holds no part of the bind claim (U5)', async () => {
    const err = await failure(verifyLink(await withBind({ m: 'twitter', d: 'secret-digest-0123456789012345678901234567' }), ctx()));
    expect(`${err.message} ${JSON.stringify(err)} ${err.stack ?? ''}`).not.toMatch(/twitter|secret-digest/);
  });
});

describe('the hop length cap (check 4)', () => {
  it('a hop over 1,024 characters is refused even when it is a valid hop (padding in its JSON text)', async () => {
    const rc = await testReceipt(keys);
    const now = TEST_NOW.getTime() / 1000;
    const claims = JSON.stringify({ v: 1, iss: 'a', aud: SELF, sub: TEST_SUB, rcpt: receiptHash(rc), iat: now - 30 });
    const padded = `${claims.slice(0, -1)}${' '.repeat(1100)}}`;
    const linkWith = async (hop: string): Promise<string> =>
      sign(srv('a'), 'EdDSA', { typ: 'amalit-link+jwt' }, { v: 1, iss: 'a', aud: SELF, iat: now - 5, exp: now + 295, jti: 'AAAAAAAAAAAAAAAAAAAAAA', receipt: rc, hops: [hop], bind: TEST_BIND_SHAPE });
    const small = await sign(srv('a'), 'EdDSA', { typ: 'amalit-hop+jwt' }, claims);
    const big = await sign(srv('a'), 'EdDSA', { typ: 'amalit-hop+jwt' }, padded);
    expect(big.length).toBeGreaterThan(1024);
    await verifyLink(await linkWith(small), ctx());
    expect((await failure(verifyLink(await linkWith(big), ctx()))).check).toBe(4);
  });
});

describe('the jti store is keyed by (iss, jti)', () => {
  /** The store the doc of `claimJti` asks for: one entry per (issuer, jti), read from the link as the caller parses it. */
  const store = (): { claim: (token: string) => Promise<boolean>; seen: Set<string> } => {
    const seen = new Set<string>();
    return {
      seen,
      claim: async (token) => {
        const p = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { iss: string; jti: string };
        const key = `${p.iss}\u0000${p.jti}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      },
    };
  };

  it('two issuers may use one jti; the same issuer using it twice is a replay (check 2)', async () => {
    const rc = await testReceipt(keys);
    const now = TEST_NOW.getTime() / 1000;
    const hop = (iss: string, aud: string): Promise<string> =>
      sign(srv(iss), 'EdDSA', { typ: 'amalit-hop+jwt' }, { v: 1, iss, aud, sub: TEST_SUB, rcpt: receiptHash(rc), iat: now - 30 });
    const linkOf = async (iss: string, hops: string[]): Promise<string> =>
      sign(srv(iss), 'EdDSA', { typ: 'amalit-link+jwt' }, { v: 1, iss, aud: SELF, iat: now - 5, exp: now + 295, jti: 'AAAAAAAAAAAAAAAAAAAAAA', receipt: rc, hops, bind: TEST_BIND_SHAPE });
    const fromA = await linkOf('a', [await hop('a', SELF)]);
    const fromB = await linkOf('b', [await hop('a', 'b'), await hop('b', SELF)]);
    const s = store();
    const withStore = (token: string) => verifyLink(token, ctx({ claimJti: async () => s.claim(token) }));
    await withStore(fromA);
    await withStore(fromB); // the same jti, another issuer: not a replay
    expect((await failure(withStore(fromA))).check).toBe(2);
    expect(s.seen.size).toBe(2);
  });
});

describe('the header is exactly { alg, typ, kid }', () => {
  it('a link or a hop with another header member is refused: check 1 and check 4', async () => {
    const rc = await testReceipt(keys);
    const now = TEST_NOW.getTime() / 1000;
    const hop = (extra: Record<string, unknown>): Promise<string> => sign(srv('a'), 'EdDSA', { typ: 'amalit-hop+jwt', ...extra }, { v: 1, iss: 'a', aud: SELF, sub: TEST_SUB, rcpt: receiptHash(rc), iat: now - 30 });
    const linkWith = (hops: string[], extra: Record<string, unknown>): Promise<string> =>
      sign(srv('a'), 'EdDSA', { typ: 'amalit-link+jwt', ...extra }, { v: 1, iss: 'a', aud: SELF, iat: now - 5, exp: now + 295, jti: 'AAAAAAAAAAAAAAAAAAAAAA', receipt: rc, hops, bind: TEST_BIND_SHAPE });
    await verifyLink(await linkWith([await hop({})], {}), ctx());
    expect((await failure(verifyLink(await linkWith([await hop({})], { cty: 'x' }), ctx()))).check).toBe(1);
    expect((await failure(verifyLink(await linkWith([await hop({ cty: 'x' })], {}), ctx()))).check).toBe(4);
  });
});

describe('the kid is the key\'s thumbprint', () => {
  const FAKE = 'x'.repeat(43);
  /** The directory lists the key of `id` under a `kid` that is not its thumbprint; a token signed with that key names the same `kid`. */
  const relisted = (id: string) => ({
    ...directory,
    servers: directory.servers.map((s) => (s.id === id ? { ...s, keys: s.keys.map((k) => (k.kid === srv(id).kid ? { ...k, kid: FAKE } : k)) } : s)),
  });
  const forged = (id: string) => ({ ...srv(id), kid: FAKE });

  it('a key listed under a kid that is not its thumbprint verifies nothing: not a link (check 1), not a hop (check 5)', async () => {
    const rc = await testReceipt(keys);
    const now = TEST_NOW.getTime() / 1000;
    const hopOf = (key: typeof keys.registry.current, iss: string, aud: string): Promise<string> =>
      sign(key, 'EdDSA', { typ: 'amalit-hop+jwt' }, { v: 1, iss, aud, sub: TEST_SUB, rcpt: receiptHash(rc), iat: now - 30 });
    const linkOf = (key: typeof keys.registry.current, iss: string, hops: string[]): Promise<string> =>
      sign(key, 'EdDSA', { typ: 'amalit-link+jwt' }, { v: 1, iss, aud: SELF, iat: now - 5, exp: now + 295, jti: 'AAAAAAAAAAAAAAAAAAAAAA', receipt: rc, hops, bind: TEST_BIND_SHAPE });
    // The same tokens under the real kid verify: only the relisting differs.
    await verifyLink(await linkOf(srv('a'), 'a', [await hopOf(srv('a'), 'a', SELF)]), ctx());
    expect((await failure(verifyLink(await linkOf(forged('a'), 'a', [await hopOf(srv('a'), 'a', SELF)]), ctx({ directory: relisted('a') })))).check).toBe(1);
    expect((await failure(verifyLink(await linkOf(srv('b'), 'b', [await hopOf(forged('a'), 'a', 'b'), await hopOf(srv('b'), 'b', SELF)]), ctx({ directory: relisted('a') })))).check).toBe(5);
  });

  it('a chain may name one server twice: nothing forbids it, and each hop is checked', async () => {
    await verifyLink((await good(['a', 'b', 'a'])).token, ctx());
  });

  it('a throw from claimJti passes through unchanged', async () => {
    const boom = new Error('store down');
    await expect(verifyLink((await good()).token, ctx({ claimJti: vi.fn(async () => { throw boom; }) as never }))).rejects.toBe(boom);
  });

  it('an answer of fetchBlocked that is not an array is refused at check 7', async () => {
    expect((await failure(verifyLink((await good()).token, ctx({ fetchBlocked: vi.fn(async () => 'nope') as never })))).check).toBe(7);
  });
});

describe('verifyChain', () => {
  it('checks 4, 5 and 6 on their own: a good chain passes, and each failure names its check', async () => {
    const { rc, hops } = await receiptAndHops(['a', 'b', 'c']);
    const claims = JSON.parse(Buffer.from(rc.split('.')[1]!, 'base64url').toString()) as never;
    const input = { receipt: rc, claims, hops, directory, lastIssuer: 'b', lastAudience: 'c' };
    await verifyChain(input);
    for (const [over, check] of [
      [{ hops: [] }, 4],
      [{ lastIssuer: 'a' }, 4],
      [{ hops: [hops[1]!, hops[0]!] }, 4],
      [{ directory: { ...directory, servers: directory.servers.map((s) => (s.id === 'a' ? { ...s, keys: s.keys.map((k) => ({ ...k, state: 'revoked' as const })) } : s)) } }, 5],
      [{ directory: { ...directory, servers: directory.servers.map((s) => (s.id === 'b' ? { ...s, state: 'revoked' as const } : s)) } }, 6],
      [{ directory: { ...directory, servers: directory.servers.filter((s) => s.id !== 'a') } }, 6],
    ] as const) {
      expect((await failure(verifyChain({ ...input, ...over } as never))).check, JSON.stringify(Object.keys(over))).toBe(check);
    }
  });

  it('a suspended server in the chain is accepted; a retired key signs an old hop', async () => {
    const { rc, hops } = await receiptAndHops(['a', 's', 'b', 'c']);
    const claims = JSON.parse(Buffer.from(rc.split('.')[1]!, 'base64url').toString()) as never;
    await verifyChain({ receipt: rc, claims, hops, directory, lastIssuer: 'b', lastAudience: 'c' });
  });
});
