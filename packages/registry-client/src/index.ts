/**
 * `@amalit/registry-client`: what the registry and its clients share. R0 holds only the `typ` header of each token
 * the plan names; the schemas and the verifiers arrive with the slices that use them.
 */
export const TYP = {
  receipt: 'amalit-receipt+jwt',
  change: 'amalit-change+jwt',
  request: 'amalit-request+jwt',
  hop: 'amalit-hop+jwt',
  link: 'amalit-link+jwt',
} as const;

export type TokenType = (typeof TYP)[keyof typeof TYP];
