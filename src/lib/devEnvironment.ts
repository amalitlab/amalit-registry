/**
 * The one rule for "this is not production" (A7): `NODE_ENV` counts as development only when it is, after trimming,
 * exactly `development` or `test`. Anything else, an odd spelling (`Production`, `prod`), an empty value or an unset
 * one, counts as production. An allow-list, so an unknown environment is refused what production is refused.
 *
 * Every production-only refusal asks it: the software signer (`src/config.ts`) and an `http:` server address
 * (`src/lib/serverInput.ts`). `loadConfig` trims every variable, and so does this, so the two never disagree on `' test '`.
 */
export function isDevelopmentEnvironment(nodeEnv: string | undefined): boolean {
  const value = nodeEnv?.trim();
  return value === 'development' || value === 'test';
}
