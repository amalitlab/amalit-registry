/**
 * The platform's own names (decision 9 on the rename design, amalit-server#9654; spec `cor:urn:010:01`): `amalit.ai`, `hadronmemory.com`,
 * `us.amalit.ai`, every root that starts with `amalit.` and (amalit-registry#165, Holger's direction `*.amalit.*` is reserved) every root with
 * `.amalit.` inside it, such as `eu.amalit.ai` or `foo.amalit.com`, are not for anyone to claim. `amalit` alone, `amalitlab`, `myamalit.com`,
 * `x.amalitlab.com` and `foo.amalit` (no label after `amalit`) are not covered. The rule is on ASCII lower-case only, because a name reaches it
 * through `validateRootName`, whose pattern (and the `handles` table's check) admits nothing else: a Unicode lookalike of `amalit` (Cyrillic
 * `а`, a fullwidth letter, a dotless i) is `NAME_INVALID` before this rule is asked, and an upper-case name is `NAME_INVALID` too.
 *
 * The list is this constant, not a table or a setting: it is the platform's own law, so a change to it is a reviewed change to this file
 * (the operator's `name-reserve` words are a different thing: single words the URN library does not already refuse).
 *
 * The one way past it is the platform's own organization, which holds `hadronmemory.com` and moves to `amalit.ai` (decision 5): the registry
 * does not know organizations, but it knows which server asks, so the operator names ONE server that may claim those two names
 * ({@link mayClaimPlatformName}). `amalit.baragaun.com` and `amalit.micromentor.org` are servers, not names that move, and nothing is let
 * through for them.
 * `validateRootName` judges case first (an upper-case name is `NAME_INVALID` before it reaches this rule), so the comparison here is on a
 * name that already has none; it lower-cases anyway, so a caller that skips that step is still refused.
 */
export const PLATFORM_FIXED_NAMES: readonly string[] = ['amalit.ai', 'hadronmemory.com', 'us.amalit.ai'];

/** The two names the platform's own organization may claim, and only through the one server the operator sets `can_claim_platform_roots` on (`server-set`). */
export const PLATFORM_CLAIMABLE: readonly string[] = ['hadronmemory.com', 'amalit.ai'];

/** The one rename among them: from the name the platform's organization holds now to the name it moves to (decision 5). */
export const PLATFORM_RENAME = { from: 'hadronmemory.com', to: 'amalit.ai' } as const;

/** The rule's two pattern parts (amalit-registry#165, #168): a root that STARTS with the first, or has the second INSIDE it. One place, so the JS rule and the preflight's SQL cannot drift. */
export const PLATFORM_NAME_PREFIX = 'amalit.';
export const PLATFORM_NAME_INSIDE = '.amalit.';

/** `LIKE` escaping for the preflight patterns: the backslash, `%` and `_` (exported so a test can pin it, #172). */
export const escapeLike = (s: string): string => s.replace(/[\\%_]/g, '\\$&');

/** The `LIKE` patterns of the same two parts (wildcard characters escaped, PostgreSQL's default escape is the backslash), for the read-only preflight. */
export const PLATFORM_HOLDER_LIKE_PATTERNS: readonly string[] = [`${escapeLike(PLATFORM_NAME_PREFIX)}%`, `%${escapeLike(PLATFORM_NAME_INSIDE)}%`];

export function isPlatformReservedName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(PLATFORM_NAME_PREFIX) || lower.includes(PLATFORM_NAME_INSIDE) || PLATFORM_FIXED_NAMES.includes(lower);
}

/**
 * May this claim of `name` pass the reservation? Only the server the operator names (none named: nobody) may claim `hadronmemory.com` and
 * `amalit.ai`, as a first claim (the backfill of a server that joins with the name, before or after its rename) or as the rename from the
 * one to the other (`previousName` is the name of the receipt the claim carries). Every other platform name, and every other server, is refused.
 * That it is the platform's ORGANIZATION on that server, and not another one there, is the server's own check (amalit-server#9896).
 */
export function mayClaimPlatformName(name: string, isPlatformServer: boolean, previousName?: string): boolean {
  if (!isPlatformServer || !PLATFORM_CLAIMABLE.includes(name)) return false;
  return previousName === undefined || (previousName === PLATFORM_RENAME.from && name === PLATFORM_RENAME.to);
}
