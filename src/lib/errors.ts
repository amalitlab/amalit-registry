/**
 * The registry's error codes and their HTTP statuses. Every failure answers `{"error":{"code":"<CODE>"}}` and nothing
 * else (U5: codes, not values), so a {@link RegistryError} carries only its code, and its message is the code.
 *
 * Every stable code of the plan is here from R0 on, so later slices only use them. The status of each is a choice of
 * R0 except 429 and 503, which the plan fixes; `INTERNAL` answers 503 instead of 500 when the database is down.
 */
const STATUS = {
  BAD_REQUEST: 400,
  NAME_INVALID: 400,
  RECEIPT_INVALID: 400,
  PREFIX_TOO_LONG: 400,
  UNAUTHENTICATED: 401,
  REQUEST_SIGNATURE_INVALID: 401,
  REQUEST_EXPIRED: 401,
  REQUEST_REPLAYED: 401,
  KEY_NOT_ACTIVE: 401,
  SERVER_NOT_JOINED: 403,
  SERVER_SUSPENDED: 403,
  SERVER_REVOKED: 403,
  NOT_PERMITTED: 403,
  NOT_HOLDER: 403,
  RESERVATION_NOT_FOUND: 404,
  IDENTITY_UNKNOWN: 404,
  NAME_TAKEN: 409,
  RECEIPT_STALE: 409,
  REISSUE_OPEN: 409,
  REISSUE_CLOSED: 409,
  REISSUE_NOTE_LIMIT: 409,
  REHOME_CLOSED: 409,
  KEY_LIMIT_REACHED: 409,
  LAST_ACTIVE_KEY: 409,
  RATE_LIMITED: 429,
  CLAIM_LIMIT_REACHED: 429,
  INTERNAL: 500,
} as const;

export type ErrorCode = keyof typeof STATUS;

export const ERROR_CODES: readonly ErrorCode[] = Object.keys(STATUS) as ErrorCode[];

export function httpStatusOf(code: ErrorCode): number {
  return STATUS[code];
}

export class RegistryError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
    this.name = 'RegistryError';
  }
}
