import { describe, expect, it } from 'vitest';
import { bindDigest, RegistryClientError } from './index.js';

const JTI = 'AAAAAAAAAAAAAAAAAAAAAA';

describe('bindDigest', () => {
  it('is stable: pinned values, computed outside the package as base64url(SHA-256(jti + "\\n" + m + "\\n" + value))', () => {
    expect(bindDigest({ jti: JTI, m: 'email', value: 'person@example.test' })).toBe('sRGTrKKJG-8d9DTgyWSDc8-n68OYjfe7-YJUsA7OpMs');
    expect(bindDigest({ jti: JTI, m: 'github', value: '12345' })).toBe('EhDaBK6oevGhQUXg8xTOq9NBxg83x-hEaoxoYGuz7nQ');
  });

  it('an email address is trimmed and lower-cased before the digest; no other value is changed', () => {
    const want = bindDigest({ jti: JTI, m: 'email', value: 'person@example.test' });
    expect(bindDigest({ jti: JTI, m: 'email', value: '  Person@Example.TEST \n' })).toBe(want);
    expect(bindDigest({ jti: JTI, m: 'github', value: 'AbC' })).not.toBe(bindDigest({ jti: JTI, m: 'github', value: 'abc' }));
    expect(bindDigest({ jti: JTI, m: 'google', value: ' 1 ' })).not.toBe(bindDigest({ jti: JTI, m: 'google', value: '1' }));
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
