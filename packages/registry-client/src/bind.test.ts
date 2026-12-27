import { describe, expect, it } from 'vitest';
import { bindDigest, matchesBind, RegistryClientError } from './index.js';

const JTI = 'AAAAAAAAAAAAAAAAAAAAAA';

describe('bindDigest', () => {
  it('is stable: pinned values, computed outside the package as base64url(SHA-256("amalit-bind-v1\\n" + jti + "\\n" + m + "\\n" + value))', () => {
    expect(bindDigest({ jti: JTI, m: 'email', value: 'person@example.test' })).toBe('Cbzrj3cKjPRrv8Vfq_8YTE83uxX0KNslfk9KuXMdez0');
    expect(bindDigest({ jti: JTI, m: 'github', value: '12345' })).toBe('x57VZ7j0wzYIWgR6sqYCXxfq6AE3Y_CiR-JaRk-fKQ0');
  });

  it('an email address is trimmed and lower-cased before the digest; no other value is changed', () => {
    const want = bindDigest({ jti: JTI, m: 'email', value: 'person@example.test' });
    expect(bindDigest({ jti: JTI, m: 'email', value: '  Person@Example.TEST \n' })).toBe(want);
    expect(bindDigest({ jti: JTI, m: 'github', value: 'AbC' })).not.toBe(bindDigest({ jti: JTI, m: 'github', value: 'abc' }));
    expect(bindDigest({ jti: JTI, m: 'google', value: ' 1 ' })).not.toBe(bindDigest({ jti: JTI, m: 'google', value: '1' }));
  });

  it('an address with non-ASCII letters is folded by the JavaScript rules: a pinned digest for other languages to meet', () => {
    expect(bindDigest({ jti: JTI, m: 'email', value: '  ÉLÈVE@Exämple.TEST ' })).toBe('AFb-iT5ifGCl84LkEU2MEHq9MnINe-OzO7Qxxv23y1Q');
    expect(bindDigest({ jti: JTI, m: 'email', value: 'élève@exämple.test' })).toBe('AFb-iT5ifGCl84LkEU2MEHq9MnINe-OzO7Qxxv23y1Q');
  });

  it('is 43 base64url characters and depends on the jti, the method and the value', () => {
    const base = bindDigest({ jti: JTI, m: 'google', value: '1' });
    expect(base).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(bindDigest({ jti: 'BBBBBBBBBBBBBBBBBBBBBB', m: 'google', value: '1' })).not.toBe(base);
    expect(bindDigest({ jti: JTI, m: 'github', value: '1' })).not.toBe(base);
    expect(bindDigest({ jti: JTI, m: 'google', value: '2' })).not.toBe(base);
  });

  it('the fields cannot run into one another: a newline in the value is not a method, and a jti has none', () => {
    expect(bindDigest({ jti: JTI, m: 'google', value: 'x\ngithub\ny' })).not.toBe(bindDigest({ jti: JTI, m: 'github', value: 'y' }));
    // The collision a newline in the jti allowed: ('a\ngoogle', github, x) against ('a', google, 'github\nx').
    expect(() => bindDigest({ jti: 'a\ngoogle', m: 'github', value: 'x' })).toThrow();
  });

  it('refuses an empty value, an unknown method and an empty jti with BIND_INPUT_INVALID, holding none of them', () => {
    for (const input of [
      { jti: JTI, m: 'google', value: '' },
      { jti: JTI, m: 'email', value: '   ' },
      { jti: JTI, m: 'twitter', value: 'secret-value-1' },
      { jti: '', m: 'google', value: 'secret-value-2' },
      { jti: 'a\ngoogle', m: 'github', value: 'secret-value-3' },
      { jti: 'A'.repeat(21), m: 'google', value: 'secret-value-4' },
      { jti: 'A'.repeat(23), m: 'google', value: 'secret-value-5' },
    ]) {
      let err: unknown;
      try {
        bindDigest(input as never);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RegistryClientError);
      expect((err as RegistryClientError).code).toBe('BIND_INPUT_INVALID');
      expect(JSON.stringify(err) + String((err as Error).message) + String((err as Error).stack)).not.toMatch(/secret-value/);
    }
  });
});

describe('matchesBind', () => {
  const verified = { jti: JTI, bind: { m: 'email' as const, d: bindDigest({ jti: JTI, m: 'email', value: 'person@example.test' }) } };
  it('true for the proof the link was built from (the email in any case and with spaces), false for any other', () => {
    expect(matchesBind(verified, { m: 'email', value: 'person@example.test' })).toBe(true);
    expect(matchesBind(verified, { m: 'email', value: ' PERSON@example.TEST ' })).toBe(true);
    expect(matchesBind(verified, { m: 'email', value: 'other@example.test' })).toBe(false);
    expect(matchesBind(verified, { m: 'github', value: 'person@example.test' })).toBe(false);
    expect(matchesBind({ ...verified, jti: 'BBBBBBBBBBBBBBBBBBBBBB' }, { m: 'email', value: 'person@example.test' })).toBe(false);
    expect(matchesBind(verified, { m: 'email', value: '' })).toBe(false);
  });

  it('a missing or malformed proof is false, never a throw; an apple link needs the team', () => {
    for (const bad of [null, undefined, {}, { m: 'email' }, { m: 'email', value: 5 }]) expect(matchesBind(verified, bad as never), String(bad)).toBe(false);
    const apple = { jti: JTI, bind: { m: 'apple' as const, d: bindDigest({ jti: JTI, m: 'apple', value: 'a-1' }), team: 'TEAM123456' } };
    expect(matchesBind(apple, { m: 'apple', value: 'a-1' })).toBe(false);
  });

  it('for apple the team must match too', () => {
    const apple = { jti: JTI, bind: { m: 'apple' as const, d: bindDigest({ jti: JTI, m: 'apple', value: 'a-1' }), team: 'TEAM123456' } };
    expect(matchesBind(apple, { m: 'apple', value: 'a-1', team: 'TEAM123456' })).toBe(true);
    expect(matchesBind(apple, { m: 'apple', value: 'a-1', team: 'OTHERTEAM1' })).toBe(false);
    expect(matchesBind(apple, { m: 'apple', value: 'a-1' })).toBe(false);
  });
});
