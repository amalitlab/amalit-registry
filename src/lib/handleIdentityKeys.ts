/**
 * What counts as a NAME and what counts as an IDENTITY, in one place so the schema test (src/test/schemaRules.ts, U1) and the
 * operator-event guard (recordOperatorEvent, U10) judge by the same rules.
 *
 * A label is judged by its NORMAL FORM: lower case, letters and digits only (`Identity-ID`, `identity_id` and `identityId` are
 * all `identityid`), so a spelling cannot slip past. A name label is one whose normal form contains `name`, `handle` or
 * `label`; an identity label is one that contains `identity`, `digest`, `subject` or `userid`, or is exactly `id`, `uid` or
 * `sub`. The match is deliberately wide: a label that is refused wrongly is renamed, one that is accepted wrongly links a name to
 * an id. `servers.display_name` and `servers.handle_prefix` are not name columns (EXEMPT_COLUMNS).
 *
 * An identity ID also has a SHAPE: 32 lower-case hex characters (`chk_identities_id`, `chk_handles_name_not_id`). A value of that
 * shape is an id wherever it sits ({@link isIdShaped}); a name has no shape, so a name is known only by its label or by the
 * `name` target kind.
 */
export const NAME_COLUMNS: readonly string[] = ['name', 'handle', 'handle_name', 'old_name', 'new_name'];
export const IDENTITY_COLUMNS: readonly string[] = ['identity_id', 'identity', 'id_digest', 'sub'];

/** Columns of the schema that carry a name-like word and are not handle names. */
export const EXEMPT_COLUMNS: readonly string[] = ['display_name', 'handle_prefix'];

export function normalForm(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const NAME_WORDS = ['name', 'handle', 'label'];
const IDENTITY_WORDS = ['identity', 'digest', 'subject', 'userid'];
const IDENTITY_EXACT = new Set(['id', 'uid', 'sub']);

export function isNameKey(key: string): boolean {
  if (EXEMPT_COLUMNS.includes(key)) return false;
  const n = normalForm(key);
  return NAME_WORDS.some((w) => n.includes(w));
}

export function isIdentityKey(key: string): boolean {
  const n = normalForm(key);
  return IDENTITY_EXACT.has(n) || IDENTITY_WORDS.some((w) => n.includes(w));
}

const ID_SHAPE = /^[0-9a-f]{32}$/i;

/** True for a string with the shape of an identity id: 32 hex characters (either case: refuse more, not less). */
export function isIdShaped(value: string): boolean {
  return ID_SHAPE.test(value);
}
