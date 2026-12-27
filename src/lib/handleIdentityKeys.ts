/**
 * The column names that mean a NAME and the ones that mean an IDENTITY, in one place so the schema test
 * (src/test/schemaRules.ts, U1) and the operator-event guard (recordOperatorEvent, U10) judge by the same lists.
 * `servers.display_name` is not a name column.
 */
export const NAME_COLUMNS: readonly string[] = ['name', 'handle', 'handle_name', 'old_name', 'new_name'];

/** `id` counts only as `identities.id` (the schema test) and as a bare `id` key of an event's detail. */
export const IDENTITY_COLUMNS: readonly string[] = ['identity_id', 'identity', 'id_digest', 'sub'];

function camel(snake: string): string {
  return snake.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
}

/** A key as written in a column (`old_name`) or in code (`oldName`), compared in lower case. */
function forms(columns: readonly string[]): ReadonlySet<string> {
  return new Set(columns.flatMap((c) => [c, camel(c)]).map((k) => k.toLowerCase()));
}

const NAME_KEYS = forms(NAME_COLUMNS);
const IDENTITY_KEYS = forms([...IDENTITY_COLUMNS, 'id']);

export function isNameKey(key: string): boolean {
  return NAME_KEYS.has(key.toLowerCase());
}

export function isIdentityKey(key: string): boolean {
  return IDENTITY_KEYS.has(key.toLowerCase());
}
