import { describe, expect, it } from 'vitest';
import { containsId, isNameColumn, isNameKey } from './handleIdentityKeys.js';

const ID = '0123456789abcdef0123456789abcdef';
const uuid = (id = ID): string => [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-');
const groups = (sep: string, id = ID): string => [id.slice(0, 8), id.slice(8, 16), id.slice(16, 24), id.slice(24)].join(sep);

describe('containsId: an id is FOUND in a string', () => {
  it('bare, upper case, in a sentence, padded, in a key, fullwidth', () => {
    for (const v of [ID, ID.toUpperCase(), `merged into ${ID}`, `${ID}\n`, ` ${ID} `, `id=${ID}`, ID.replace(/0/g, '\uff10')]) {
      expect(containsId(v), v).toBe(true);
    }
  });

  it('split by any separator, a zero-width character or a soft hyphen', () => {
    for (const sep of [' ', '-', '_', '.', ':', '/', '|', ',', '\t', '\n', '\u200b', '\u200d', '\u00ad', '\u2060', '\u{1f600}']) {
      expect(containsId(groups(sep)), `U+${sep.codePointAt(0)!.toString(16)}`).toBe(true);
    }
    expect(containsId(uuid())).toBe(true);
    expect(containsId(uuid().toUpperCase())).toBe(true);
  });

  // #30 item 12: a word that starts or ends in a-f beside a split id used to lengthen the hex run past 32 and hide the id.
  it('a word made of a-f letters or digits beside a split id does not hide it', () => {
    for (const v of [`add ${uuid()}`, `${uuid()} by`, `dead-${uuid()}`, `${uuid()}-bad`, `cafe ${groups(' ')} fade`, `deed:${groups('.')}:beef`, `bad bad ${uuid()} 1234`]) {
      expect(containsId(v), v).toBe(true);
    }
  });

  it('a word with a letter outside a-f bounds the run: the halves of an id on either side of it are not an id', () => {
    expect(containsId(`${ID.slice(0, 16)} hello ${ID.slice(16)}`)).toBe(false);
    expect(containsId(`${ID.slice(0, 16)}-x-${ID.slice(16)}`)).toBe(false);
    expect(containsId(`${groups('-')}-z`)).toBe(true);
  });
});

describe('containsId: what is not an id', () => {
  it('31 and 33 hex characters, a sha-256, and a hex character glued to an id (the 33-hex rule, on purpose)', () => {
    for (const v of ['c'.repeat(31), 'c'.repeat(33), 'a'.repeat(64), `a${ID}`, `${ID}0`, `${ID}ff`]) {
      expect(containsId(v), v).toBe(false);
    }
  });

  it('a key id (a base64url thumbprint) and ordinary prose', () => {
    expect(containsId('NzbLsXh8uDCcd-6MNwXF4W_7noWpkC5uhUXmDp3f1Kk')).toBe(false);
    expect(containsId('the quick brown fox jumps over the lazy dog')).toBe(false);
    expect(containsId('server-set listed,region')).toBe(false);
  });

  it('a word with a non-ASCII letter does not make an id out of two halves either side of it (it is a separator, not a letter that bounds)', () => {
    // The pass reads ASCII letters and digits only; any other character splits. Two 16-hex halves around a non-ASCII word are
    // therefore read as one id: it fails closed (an extra refusal, never a leak). Pinned so a change to that is deliberate.
    expect(containsId(`${ID.slice(0, 16)} \u043f\u0440\u0438\u0432\u0435\u0442 ${ID.slice(16)}`)).toBe(true);
  });
});

// #30 item 13.
describe('containsId: stated limits', () => {
  it('digits and a-f letters of separate words run together: two 16-digit numbers read as an id (fails closed, only matters in free text)', () => {
    expect(containsId('rows 1234567890123456 / 1234567890123456')).toBe(true);
  });

  it('a request id, which this server mints as 32 hex, is refused with a word prefix too: only a character glued to it makes it 33 hex', () => {
    for (const v of [ID, `req-${ID}`, `req_${ID}`, `r${ID}`, `${ID}x`]) expect(containsId(v), v).toBe(true);
    expect(containsId(`c${ID}`)).toBe(false);
  });

  it('a key id passes beside a name', () => {
    expect(containsId('registry-key NzbLsXh8uDCcd-6MNwXF4W_7noWpkC5uhUXmDp3f1Kk')).toBe(false);
  });
});

describe('isNameColumn: the exemption is keyed on the table and the column (#30 item 11)', () => {
  it('servers.display_name and servers.handle_prefix are not name columns', () => {
    expect(isNameColumn('servers', 'display_name')).toBe(false);
    expect(isNameColumn('servers', 'handle_prefix')).toBe(false);
  });

  it('the same column names in any other table, or another schema, are name columns', () => {
    for (const table of ['other', 'identities', 'handles', 'other_schema.servers']) {
      expect(isNameColumn(table, 'display_name'), `${table}.display_name`).toBe(true);
      expect(isNameColumn(table, 'handle_prefix'), `${table}.handle_prefix`).toBe(true);
    }
  });

  it('other name columns are name columns in servers too', () => {
    expect(isNameColumn('servers', 'name')).toBe(true);
    expect(isNameColumn('servers', 'handle')).toBe(true);
    expect(isNameKey('display_name')).toBe(true);
  });
});
