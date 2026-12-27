/**
 * The root rule of a name (spec `cor:urn:010:01`): a name is a URN's root atom, a user's handle or an organization's slug. The
 * registry does not say which (B10), so one rule judges both.
 *
 * `'ok'`: 1 to 64 lower-case ASCII letters, digits, `.`, `_`, `-`; begins and ends with a letter or digit; not shaped like an id.
 * `'invalid'`: anything else, and upper case is one of them (nothing here lower-cases a name). `'reserved'`: one of the library's
 * fixed words (`ama`, `hrn`, `urn`, `platform`, `server` and the URN type words); the callers answer it as taken, not as invalid.
 *
 * The shape is checked here first, with the pattern the `handles` table's own check holds (`chk_handles_name_root`), and the
 * library judges what is left. It is used as the servers use it (`validateOrgSlug`).
 */
import { UrnParseError, validateOrgSlug } from '@amalit/urn-lib-js';

const ROOT = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;

export type RootNameVerdict = 'ok' | 'invalid' | 'reserved';

export function validateRootName(name: string): RootNameVerdict {
  if (!ROOT.test(name)) return 'invalid';
  try {
    validateOrgSlug(name);
    return 'ok';
  } catch (err) {
    // Only the library's own refusals are answers; anything else is a fault and goes up.
    if (!(err instanceof UrnParseError)) throw err;
    return err.reason === 'reserved-word-slug' ? 'reserved' : 'invalid';
  }
}

/** The name of a server's temporary handles starts with this (D-2026-12-25-011): the registry refuses it for everyone. */
export function isTemporaryName(name: string): boolean {
  return name.startsWith('tmp-');
}
