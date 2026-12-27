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

/** Columns of the schema that carry a name-like word and are not handle names. */
export const EXEMPT_COLUMNS: readonly string[] = ['display_name', 'handle_prefix'];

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

/** A schema column that holds a name: a name key, but `servers.display_name` and `servers.handle_prefix` are not handle names. */
export function isNameColumn(column: string): boolean {
  return !EXEMPT_COLUMNS.includes(column) && isNameKey(column);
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
 * True when a string HOLDS an identity id: a run of exactly 32 hex characters bounded by non-hex ones, after NFKC, and again with
 * every character that is not a letter or a digit removed (a space, a hyphen, `_ . : / |`, a zero-width character or a soft
 * hyphen), so an id split by any separator is found too. Letters stay, so a word still bounds a run.
 *
 * Accepted on purpose: a run of 33 or more hex characters is not an id (a sha-256 must pass), so an id with a hex character glued to
 * it (`a<id>`, `<id>0`) is not found; and a word that starts or ends in a-f next to a split id can lengthen its run past 32
 * (#30). An id that is also minted by this server in 32 hex (the request id, `randomBytes(16)`) is refused in an event: write events
 * with a prefixed request id, and mint key ids (`kid`) with a prefix.
 */
export function containsId(value: string): boolean {
  const n = value.normalize('NFKC');
  return ID_RUN.test(n) || ID_RUN.test(n.toLowerCase().replace(/[^a-z0-9]/g, ''));
}
