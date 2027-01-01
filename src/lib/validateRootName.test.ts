import { describe, expect, it } from 'vitest';
import { validateRootName } from './validateRootName.js';

describe('validateRootName', () => {
  it.each(['a', 'ab', 'a1', 'juno', 'a.b', 'a_b', 'a-b', '0abc', `a${'b'.repeat(62)}c`, 'a'.repeat(64)])('%s is ok', (name) => {
    expect(validateRootName(name)).toBe('ok');
  });

  it.each([
    ['upper case', 'Juno'],
    ['upper case only in the middle', 'jUno'],
    ['65 characters', 'a'.repeat(65)],
    ['empty', ''],
    ['a leading dash', '-ab'],
    ['a trailing dash', 'ab-'],
    ['a leading dot', '.ab'],
    ['a trailing dot', 'ab.'],
    ['a space', 'a b'],
    ['a slash', 'a/b'],
    ['a colon', 'a:b'],
    ['a non-ASCII letter', 'ä'],
    ['a newline at the end', 'ab\n'],
    ['32 hex characters', 'abcdef0123456789abcdef0123456789'],
    ['32 hex digits only', '0'.repeat(32)],
    ['the cuid shape', 'cjld2cjxh0000qzrmn831i7rn'],
  ])('%s is invalid', (_why, name) => {
    expect(validateRootName(name)).toBe('invalid');
  });

  it.each(['ama', 'hrn', 'urn', 'platform', 'server'])('the fixed word %s is reserved', (word) => {
    expect(validateRootName(word)).toBe('reserved');
  });

  it('an upper-case spelling of a fixed word is invalid, not reserved (no lower-casing here)', () => {
    expect(validateRootName('AMA')).toBe('invalid');
    expect(validateRootName('Server')).toBe('invalid');
  });

  it('a tmp- name is ok for the rule; the callers refuse it', () => {
    expect(validateRootName('tmp-eu-abc123')).toBe('ok');
  });
});

describe('lookalikes of amalit are invalid, so the .amalit. reservation is the one ASCII rule (amalit-registry#165)', () => {
  it.each([
    ['Cyrillic a', 'x.\u0430malit.ai'],
    ['dotless i', 'x.amal\u0131t.ai'],
    ['fullwidth a', 'x.\uff41malit.ai'],
    ['ideographic full stop', 'x.amalit\u3002ai'],
    ['zero-width space', 'x.amalit\u200b.ai'],
    ['upper case', 'x.Amalit.ai'],
  ])('%s', (_label, name) => {
    expect(validateRootName(name)).toBe('invalid');
  });
});
