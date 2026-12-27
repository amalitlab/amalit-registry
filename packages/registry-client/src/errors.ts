/** What an error may carry besides its code: a check number of a link, and that a change's `kid` is in no key at all. */
export interface RegistryClientErrorExtra {
  check?: number;
  unknownKid?: boolean;
  /** `RATE_LIMITED` and `CLAIM_LIMIT_REACHED` on a 429: the registry's `Retry-After`, in seconds. */
  retryAfter?: number;
}

/**
 * The one error the package throws. It carries a code and, for a link or a change, one small extra field; its message is the
 * code, never a name, an id or a token (plan U5).
 */
export class RegistryClientError extends Error {
  /** `LINK_INVALID` only: the number (1 to 8) of the check that failed, for the server's own log and tests; not for the person. */
  readonly check?: number;
  /** `CHANGE_INVALID` only: true when the token's `kid` is in no key at all, so the caller can fetch the directory once and retry. */
  readonly unknownKid?: boolean;
  /** A 429 from the registry (`RegistryClient`): the seconds its `Retry-After` named, when it named a whole number. */
  readonly retryAfter?: number;

  constructor(
    readonly code: string,
    extra: RegistryClientErrorExtra = {},
  ) {
    super(code);
    this.name = 'RegistryClientError';
    if (extra.check !== undefined) this.check = extra.check;
    if (extra.unknownKid !== undefined) this.unknownKid = extra.unknownKid;
    if (extra.retryAfter !== undefined) this.retryAfter = extra.retryAfter;
  }
}
