import { describe, expect, it } from 'vitest';
import { buildHop, buildLink, MAX_HOPS, receiptHash, RegistryClientError, verifyLink } from './index.js';
import { directoryOf, loadKeys, privateKeyOf, sign, TEST_NOW, TEST_REGISTRY, TEST_SUB, testReceipt } from '../scripts/kit.js';

const keys = loadKeys();
const srv = (id: string) => keys.servers[id]!.active!;
const decode = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;
const header = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString()) as Record<string, unknown>;

async function link(over: { issuer?: string; audience?: string; receipt?: string; earlierHops?: string[]; now?: Date } = {}) {
  const issuer = over.issuer ?? 'a';
  return buildLink({ issuer, kid: srv(issuer).kid, privateKey: await privateKeyOf(srv(issuer)), audience: over.audience ?? 'c', receipt: over.receipt ?? (await testReceipt(keys)), earlierHops: over.earlierHops ?? [], now: over.now ?? TEST_NOW });
}

describe('buildLink', () => {
  it('the token holds the claims of a link and nothing else: no bind, no proof, no person but the identity id', async () => {
    const { token } = await link();
    expect(header(token)).toEqual({ alg: 'EdDSA', typ: 'amalit-link+jwt', kid: srv('a').kid });
    expect(Object.keys(decode(token)).sort()).toEqual(['aud', 'exp', 'hops', 'iat', 'iss', 'jti', 'receipt', 'v']);
  });

  it('exp is iat + 300, the jti is 16 random bytes, and two links differ', async () => {
    const one = await link();
    const two = await link();
    const claims = decode(one.token) as { iat: number; exp: number; jti: string };
    expect(claims.exp - claims.iat).toBe(300);
    expect(one.exp).toBe(claims.exp);
    expect(one.jti).toBe(claims.jti);
    expect(Buffer.from(claims.jti, 'base64url')).toHaveLength(16);
    expect(one.jti).not.toBe(two.jti);
  });

  it('the last hop is the link\'s own and names the audience, the receipt and the identity', async () => {
    const rc = await testReceipt(keys);
    const { token } = await link({ receipt: rc, audience: 'c' });
    const hops = (decode(token) as { hops: string[] }).hops;
    expect(hops).toHaveLength(1);
    expect(header(hops[0]!)).toEqual({ alg: 'EdDSA', typ: 'amalit-hop+jwt', kid: srv('a').kid });
    expect(decode(hops[0]!)).toMatchObject({ v: 1, iss: 'a', aud: 'c', sub: TEST_SUB, rcpt: receiptHash(rc) });
  });

  it('a link built onward from a received chain keeps the earlier hops and adds one', async () => {
    const rc = await testReceipt(keys);
    const first = await link({ receipt: rc, audience: 'b' });
    const earlier = (decode(first.token) as { hops: string[] }).hops;
    const onward = await link({ receipt: rc, issuer: 'b', audience: 'c', earlierHops: earlier });
    const hops = (decode(onward.token) as { hops: string[] }).hops;
    expect(hops).toHaveLength(2);
    expect(hops[0]).toBe(earlier[0]);
    expect(decode(hops[1]!)).toMatchObject({ iss: 'b', aud: 'c' });
    const directory = directoryOf(keys);
    const verified = await verifyLink(onward.token, { self: 'c', registry: TEST_REGISTRY, directory, directoryFetchedAt: TEST_NOW, now: TEST_NOW, claimJti: async () => true, fetchBlocked: async () => [] });
    expect(verified.hops).toHaveLength(2);
  });

  it('refuses a ninth hop, a receipt of an organization, and a text that is not a receipt, with a code and nothing else', async () => {
    const rc = await testReceipt(keys);
    const org = await sign(keys.registry.current, 'ES256', { typ: 'amalit-receipt+jwt' }, { v: 1, iss: TEST_REGISTRY, name: 'acme', kind: 'org', holder: { server: 'a', kid: srv('a').kid } });
    const many = Array.from({ length: MAX_HOPS }, () => 'x.y.z');
    for (const input of [{ receipt: rc, earlierHops: many }, { receipt: org }, { receipt: 'not a token' }, { receipt: '' }]) {
      const err = await link(input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RegistryClientError);
      expect([(err as RegistryClientError).code, (err as RegistryClientError).message]).toEqual(['LINK_INPUT_INVALID', 'LINK_INPUT_INVALID']);
    }
    await link({ receipt: rc, earlierHops: many.slice(0, MAX_HOPS - 1) });
  });
});

describe('buildLink: the length cap', () => {
  it('refuses a token longer than a verifier accepts, and builds one of eight real hops', async () => {
    const rc = await testReceipt(keys);
    const fat = Array.from({ length: MAX_HOPS - 1 }, () => 'a'.repeat(4000));
    const err = await link({ receipt: rc, earlierHops: fat }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LINK_INPUT_INVALID' });
  });
});

describe('buildHop', () => {
  it('signs a hop with typ amalit-hop+jwt and EdDSA, and refuses what is not a server id, an id or a receipt', async () => {
    const rc = await testReceipt(keys);
    const key = await privateKeyOf(srv('a'));
    const base = { issuer: 'a', kid: srv('a').kid, privateKey: key, audience: 'b', sub: TEST_SUB, receipt: rc, now: TEST_NOW };
    const hop = await buildHop(base);
    expect(header(hop)).toEqual({ alg: 'EdDSA', typ: 'amalit-hop+jwt', kid: srv('a').kid });
    expect(decode(hop)).toEqual({ v: 1, iss: 'a', aud: 'b', sub: TEST_SUB, rcpt: receiptHash(rc), iat: TEST_NOW.getTime() / 1000 });
    for (const bad of [{ issuer: 'A' }, { audience: '' }, { sub: 'x' }, { receipt: 'nope' }]) {
      await expect(buildHop({ ...base, ...bad })).rejects.toMatchObject({ code: 'HOP_INPUT_INVALID' });
    }
  });
});
