import { describe, expect, it } from 'vitest';
import { changeClaimsSchema, bindClaimSchema, hopClaimsSchema, linkClaimsSchema, receiptClaimsSchema } from './index.js';

const ID = '0123456789abcdef0123456789abcdef';
const KID = 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs';
const RECEIPT = { v: 1, iss: 'https://registry.example', name: 'holger', kind: 'user', sub: ID, holder: { server: 'a', kid: KID } };
const HOP = { v: 1, iss: 'a', aud: 'b', sub: ID, rcpt: KID, iat: 1 };
const LINK = { v: 1, iss: 'a', aud: 'b', iat: 1, exp: 301, jti: 'AAAAAAAAAAAAAAAAAAAAAA', receipt: 'x.y.z', hops: ['x.y.z'] };
const CHANGE = { v: 1, iss: 'https://registry.example', seq: 1, id: ID, change: 'suspended' };

describe('the claim schemas', () => {
  it('each accepts its own claims', () => {
    expect(receiptClaimsSchema.safeParse(RECEIPT).success).toBe(true);
    expect(hopClaimsSchema.safeParse(HOP).success).toBe(true);
    expect(linkClaimsSchema.safeParse(LINK).success).toBe(true);
    expect(changeClaimsSchema.safeParse(CHANGE).success).toBe(true);
    expect(changeClaimsSchema.safeParse({ v: 1, iss: 'r', seq: 0, change: 'noop' }).success).toBe(true);
  });

  it('an extra claim fails each schema (strict), and so does a missing one or another version', () => {
    for (const [schema, ok] of [[receiptClaimsSchema, RECEIPT], [hopClaimsSchema, HOP], [linkClaimsSchema, LINK], [changeClaimsSchema, CHANGE]] as const) {
      expect(schema.safeParse({ ...ok, extra: 1 }).success, 'extra').toBe(false);
      expect(schema.safeParse({ ...ok, v: 2 }).success, 'version').toBe(false);
      const { v: _v, ...without } = ok as Record<string, unknown>;
      expect(schema.safeParse(without).success, 'missing').toBe(false);
    }
    // The bind claim is read at check 8, so a link with any `bind` (or none) parses here; its own schema is below.
    expect(linkClaimsSchema.safeParse({ ...LINK, bind: { m: 'google', d: 'x' } }).success).toBe(true);
  });

  it('a hop is not a link, and the reverse', () => {
    expect(linkClaimsSchema.safeParse(HOP).success).toBe(false);
    expect(hopClaimsSchema.safeParse(LINK).success).toBe(false);
    expect(changeClaimsSchema.safeParse(HOP).success).toBe(false);
  });

  it('a link does not bound its hops (check 4 does), and a hop takes only server ids and ids', () => {
    expect(linkClaimsSchema.safeParse({ ...LINK, hops: [] }).success).toBe(true);
    expect(linkClaimsSchema.safeParse({ ...LINK, hops: Array.from({ length: 9 }, () => 'x.y.z') }).success).toBe(true);
    for (const bad of [{ iss: 'A' }, { aud: '' }, { sub: 'x' }, { rcpt: 'short' }, { iat: -1 }, { iat: 1.5 }]) {
      expect(hopClaimsSchema.safeParse({ ...HOP, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('bindClaimSchema', () => {
  const D = 'x'.repeat(43);
  it('one entry: m, a 43 character digest, and team for apple only', () => {
    for (const ok of [{ m: 'google', d: D }, { m: 'github', d: D }, { m: 'email', d: D }, { m: 'apple', d: D, team: 'TEAM123456' }]) expect(bindClaimSchema.safeParse(ok).success, JSON.stringify(ok)).toBe(true);
    expect(bindClaimSchema.safeParse({ m: 'apple', d: D, team: 'T'.repeat(64) }).success, 'team of 64').toBe(true);
    for (const bad of [{ m: 'apple', d: D, team: 'T'.repeat(65) }, { m: 'apple', d: D, team: '' }, { m: 'google', d: `${D}x` }, { m: 'apple', d: D }, { m: 'google', d: D, team: 'T' }, { m: 'x', d: D }, { m: 'google', d: 'short' }, { m: 'google' }, { m: 'google', d: D, extra: 1 }, [{ m: 'google', d: D }], null, 'google'])
      expect(bindClaimSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});
