import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDb, testDb } from '../test/db.js';
import { executeAdmin } from './runAdmin.js';
import { eventLine, events, parseLimit, printable } from './eventsScript.js';

beforeEach(() => resetDb());
afterEach(() => vi.restoreAllMocks());
afterAll(() => testDb.$disconnect());

const env = { DATABASE_URL: process.env.DATABASE_URL };
const row = (over: Partial<Parameters<typeof eventLine>[0]> = {}): Parameters<typeof eventLine>[0] => ({
  id: 7n,
  createdAt: new Date('2026-12-27T10:00:00.000Z'),
  actor: 'op',
  action: 'server-add',
  targetKind: 'server',
  target: 'eu',
  detail: null,
  ...over,
});

describe('admin:events --limit (#30 item 2)', () => {
  it('defaults to 50 and takes a string of digits from 1 to 1000', () => {
    expect(parseLimit(undefined)).toBe(50);
    expect(parseLimit('1')).toBe(1);
    expect(parseLimit('25')).toBe(25);
    expect(parseLimit('007')).toBe(7);
    expect(parseLimit('1000')).toBe(1000);
  });

  it('refuses a bare --limit (it used to read as 1) and anything that is not a string of digits', () => {
    for (const bad of [true, '', '0', '1001', '5x', 'x5', '-1', '+5', '1.5', '1e2', '0x10', ' 5', '5 ', '5\n', '\u0663', '\uff15', '9'.repeat(400)]) {
      expect(() => parseLimit(bad as string | true), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    }
  });

  it('a bare --limit through the script is a refusal that prints no row', async () => {
    await testDb.operatorEvent.create({ data: { actor: 'op', action: 'server-add', targetKind: 'server', target: 'eu' } });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await executeAdmin(events, ['--actor', 'op', '--limit'], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(log).not.toHaveBeenCalled();
  });
});

describe('admin:events output (#30 items 3 and 8)', () => {
  it('a normal row is printed as it was: seven tab-separated cells, detail as JSON', () => {
    expect(eventLine(row({ detail: { fields: 'listed,region' } }))).toBe(
      ['7', '2026-12-27T10:00:00.000Z', 'op', 'server-add', 'server', 'eu', '{"fields":"listed,region"}'].join('\t'),
    );
    expect(eventLine(row()).split('\t')).toEqual(['7', '2026-12-27T10:00:00.000Z', 'op', 'server-add', 'server', 'eu', '']);
  });

  it('a tab or a newline inside a value cannot forge a cell or a row', () => {
    const forged = row({ actor: 'op\n99\t2026-01-01T00:00:00.000Z\tsomeone\tserver-revoke\tserver\tvictim\t', target: 'a\tb\r\nc' });
    const line = eventLine(forged);
    expect(line).not.toMatch(/[\n\r]/);
    expect(line.split('\t')).toHaveLength(7);
    expect(line).toContain('op\\u000a99\\u0009');
  });

  it('every control character is escaped: C0, DEL, C1 (CSI), the escape that starts a terminal sequence, and the line separators', () => {
    for (const c of ['\u0000', '\u0007', '\u001b', '\u007f', '\u0085', '\u009b', '\u2028', '\u2029']) {
      const out = printable(`a${c}b`);
      expect(out, `U+${c.codePointAt(0)!.toString(16)}`).toBe(`a\\u${c.codePointAt(0)!.toString(16).padStart(4, '0')}b`);
    }
    expect(eventLine(row({ actor: '\u001b[2Jx' }))).not.toContain('\u001b');
    expect(eventLine(row({ detail: { fields: 'a\u2028b' } }))).not.toContain('\u2028');
  });

  // #49: format characters (Unicode category Cf) are invisible and can reorder or hide what an operator reads: bidirectional
  // controls, zero-width characters, the soft hyphen, the byte order mark, and the tag characters above U+FFFF.
  const escaped = (cp: number): string => (cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`);
  const RANGES: Array<[string, number, number]> = [
    ['soft hyphen', 0x00ad, 0x00ad],
    ['Arabic number signs', 0x0600, 0x0605],
    ['Arabic letter mark', 0x061c, 0x061c],
    ['Arabic end of ayah', 0x06dd, 0x06dd],
    ['Syriac abbreviation mark', 0x070f, 0x070f],
    ['Mongolian vowel separator', 0x180e, 0x180e],
    ['zero-width space, joiners, LRM and RLM', 0x200b, 0x200f],
    ['bidi embeddings and overrides (LRE to RLO)', 0x202a, 0x202e],
    ['word joiner and invisible operators', 0x2060, 0x2064],
    ['bidi isolates and the deprecated format controls', 0x2066, 0x206f],
    ['byte order mark', 0xfeff, 0xfeff],
    ['interlinear annotation', 0xfff9, 0xfffb],
    ['Kaithi number sign', 0x110bd, 0x110bd],
    ['musical symbol format controls', 0x1d173, 0x1d17a],
    ['language tag and tag characters', 0xe0001, 0xe0001],
    ['tag characters', 0xe0020, 0xe007f],
  ];

  it.each(RANGES)('escapes %s (U+%s..)', (_name, from, to) => {
    for (let cp = from; cp <= to; cp++) {
      expect(printable(`a${String.fromCodePoint(cp)}b`), `U+${cp.toString(16)}`).toBe(`a${escaped(cp)}b`);
    }
  });

  it('writes a character above U+FFFF as one code point, not as its first surrogate half: the tag characters stay distinct', () => {
    const out = ['\u{e0001}', '\u{e0061}', '\u{e0062}'].map(printable);
    expect(out).toEqual(['\\u{e0001}', '\\u{e0061}', '\\u{e0062}']);
    expect(new Set(out).size).toBe(3);
    expect(out.join('')).not.toContain('\\ud');
  });

  it('a right-to-left override in an actor cannot reorder the line', () => {
    const line = eventLine(row({ actor: 'op\u202egnirts\u2066x' }));
    expect(line).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
    expect(line).toContain('op\\u202egnirts\\u2066x');
    expect(line.split('\t')).toHaveLength(7);
  });

  it('leaves letters, marks, digits, punctuation, spaces and emoji alone, including the combining marks of non-Latin scripts', () => {
    expect(printable('Ab9 .,-_:/ \u00e9 \u0301 \u0915\u094d \u0627\u0644 \u65e5\u672c \u{1f600} \u{1f1e9}\u{1f1ea}')).toBe(
      'Ab9 .,-_:/ \u00e9 \u0301 \u0915\u094d \u0627\u0644 \u65e5\u672c \u{1f600} \u{1f1e9}\u{1f1ea}',
    );
  });

  it('text that is not a control character is left alone (a backslash, a non-ASCII letter, an emoji)', () => {
    expect(printable('caf\u00e9 \\ \u65e5\u672c \u{1f600}')).toBe('caf\u00e9 \\ \u65e5\u672c \u{1f600}');
  });

  it('prints the newest rows first, as many as the limit, and writes no event', async () => {
    for (const n of ['a', 'b', 'c']) await testDb.operatorEvent.create({ data: { actor: 'op', action: 'server-add', targetKind: 'server', target: n } });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await executeAdmin(events, ['--actor', 'op', '--limit', '2'], env)).toEqual({ code: 0, line: 'ok' });
    expect(log.mock.calls.map((c) => String(c[0]).split('\t')[5])).toEqual(['c', 'b']);
    expect(await testDb.operatorEvent.count()).toBe(3);
  });

  // Item 8, settled at the gate: the output is NOT masked. It is the operator's own read of a table they can already query, and a masked
  // target would hide what was blocked or reserved. What protects people is that no row holds both a name and an id (U10).
  it('prints target and detail as stored: a name or an id is not masked', async () => {
    const id = 'ab'.repeat(16);
    await testDb.operatorEvent.create({ data: { actor: 'op', action: 'x', targetKind: 'name', target: 'holger' } });
    await testDb.operatorEvent.create({ data: { actor: 'op', action: 'x', targetKind: 'identity', target: id } });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await executeAdmin(events, ['--actor', 'op'], env)).toEqual({ code: 0, line: 'ok' });
    const cells = log.mock.calls.map((c) => String(c[0]).split('\t'));
    expect(cells.map((c) => [c[4], c[5]])).toEqual([['identity', id], ['name', 'holger']]);
  });
});
