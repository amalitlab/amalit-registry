/** The `typ` header of each token the plan names (A6). Each pins its algorithm, and a verifier accepts no other. */
export const TYP = {
  receipt: 'amalit-receipt+jwt',
  change: 'amalit-change+jwt',
  request: 'amalit-request+jwt',
  hop: 'amalit-hop+jwt',
  link: 'amalit-link+jwt',
} as const;

export type TokenType = (typeof TYP)[keyof typeof TYP];
