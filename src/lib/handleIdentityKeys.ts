/**
 * What counts as a NAME and what counts as an IDENTITY, in one place so the schema test (src/test/schemaRules.ts, U1) and the
 * operator-event guard (recordOperatorEvent, U10) judge by the same rules.
 *
 * A label is judged by its NORMAL FORM: NFKC (a fullwidth spelling folds to ASCII), lower case, letters and digits only
 * (`Identity-ID`, `identity_id` and `identityId` are all `identityid`), so a spelling cannot slip past. A name label is one
 * whose normal form contains `name`, `handle`, `label`, `nick`, `alias`, `slug` or `title`; an identity label is one that
 * contains `identity`, `digest`, `subject`, `userid`, `account`, `principal`, `uuid`, `owner` or `member`, or is exactly `id`,
 * `uid` or `sub`. The match is deliberately wide: a label that is refused wrongly is renamed, one that is accepted wrongly links a
 * name to an id. For SCHEMA columns only, `servers.display_name` and `servers.handle_prefix` are not name columns
 * ({@link isNameColumn}); an event key `display_name` is judged as a name.
 *
 * An identity ID also has a SHAPE: 32 hex characters (`chk_identities_id`, `chk_handles_name_not_id`). It is FOUND in a string, not
 * only recognised as one ({@link containsId}): inside a sentence, padded, hyphenated, split by white space, in a key. A name has no
 * shape, so a name is known only by its label or by the `name` target kind.
 */
export const NAME_COLUMNS: readonly string[] = ['name', 'handle', 'handle_name', 'old_name', 'new_name'];
export const IDENTITY_COLUMNS: readonly string[] = ['identity_id', 'identity', 'id_digest', 'sub'];

/**
 * Columns of the schema that carry a name-like word and are not handle names, keyed by table AND column (#30 item 11): a column of
 * the same name in any other table is a name column. Only the servers table of the current schema, named bare, is exempt.
 */
export const EXEMPT_COLUMNS: readonly { table: string; column: string }[] = [
  { table: 'servers', column: 'display_name' },
  { table: 'servers', column: 'handle_prefix' },
];

export function normalForm(label: string): string {
  return label.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const NAME_WORDS = ['name', 'handle', 'label', 'nick', 'alias', 'slug', 'title'];
const IDENTITY_WORDS = ['identity', 'digest', 'subject', 'userid', 'account', 'principal', 'uuid', 'owner', 'member'];
const IDENTITY_EXACT = new Set(['id', 'uid', 'sub']);

export function isNameKey(key: string): boolean {
  const n = normalForm(key);
  return NAME_WORDS.some((w) => n.includes(w));
}

/**
 * A schema column that holds a name: a name key, but `servers.display_name` and `servers.handle_prefix` are not handle names.
 * `table` is bare for the current schema and `schema.table` for any other, so the exemption never follows a table of the same name
 * in another schema.
 */
export function isNameColumn(table: string, column: string): boolean {
  return !EXEMPT_COLUMNS.some((e) => e.table === table && e.column === column) && isNameKey(column);
}

export function isIdentityKey(key: string): boolean {
  const n = normalForm(key);
  return IDENTITY_EXACT.has(n) || IDENTITY_WORDS.some((w) => n.includes(w));
}

const ID_SHAPE = /^[0-9a-f]{32}$/i;
const ID_RUN = /(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/i;

/** True for a string that IS an identity id: exactly 32 hex characters (either case: refuse more, not less). */
export function isIdShaped(value: string): boolean {
  return ID_SHAPE.test(value);
}

/**
 * True when a string HOLDS an identity id. Two passes, on the string after NFKC:
 *
 *  1. a run of exactly 32 hex characters bounded by non-hex ones (so a request id with a prefix, `req-<id>`, is found);
 *  2. an id split by separators: the string is cut into words at every character that is not an ASCII letter or digit (a space, a
 *     hyphen, `_ . : / |`, a zero-width character, a soft hyphen, and any non-ASCII letter, which is removed too: that fails safe),
 *     and a run of consecutive words that are ALL hex digits and together hold exactly 32 characters is an id. A word with a letter
 *     outside a-f bounds the run, and a word that is itself hex lengthens it only when it lies in the run: `add <uuid>`,
 *     `<uuid> by` and `dead-<uuid>` are found, because the run is tried from every word, not only the first (#30 item 12).
 *
 * Accepted on purpose, and pinned by tests:
 *  - a run of 33 or more hex characters inside ONE word is not an id (a sha-256 must pass), so an id with a hex character glued
 *    to it (`a<id>`, `<id>0`) is not found;
 *  - the digits of separate words run together, so `rows 1234567890123456 / 1234567890123456` reads as an id: it fails closed
 *    (a refusal, never a leak) and matters only beside a name;
 *  - an id that is re-encoded (base64) or split across two fields is not seen: no pattern can see it, which is why an event's
 *    `detail` is not free text at all (src/lib/operatorEventVocabulary.ts), and this pass is the second line, not the first;
 *  - the request id this server mints is 32 hex (`randomBytes(16)`): it is refused in an event, bare or prefixed by a word that ends
 *    in a non-hex character; write it with a prefix that does (`req-`), or not at all.
 */
export function containsId(value: string): boolean {
  const n = value.normalize('NFKC');
  if (ID_RUN.test(n)) return true;
  const words = n.split(/[^a-z0-9]+/i).filter((w) => w !== '');
  for (let i = 0; i < words.length; i++) {
    let total = 0;
    for (let j = i; j < words.length && /^[0-9a-f]+$/i.test(words[j]!); j++) {
      total += words[j]!.length;
      if (total === 32) return true;
      if (total > 32) break;
    }
  }
  return false;
}
