export const ERROR_CODES = ['BAD_REQUEST', 'NAME_INVALID', 'RECEIPT_INVALID', 'PREFIX_TOO_LONG', 'UNAUTHENTICATED', 'REQUEST_SIGNATURE_INVALID', 'REQUEST_EXPIRED', 'REQUEST_REPLAYED', 'KEY_NOT_ACTIVE', 'SERVER_NOT_JOINED', 'SERVER_SUSPENDED', 'SERVER_REVOKED', 'NOT_PERMITTED', 'NOT_HOLDER', 'RESERVATION_NOT_FOUND', 'IDENTITY_UNKNOWN', 'NAME_TAKEN', 'RECEIPT_STALE', 'REISSUE_OPEN', 'REISSUE_CLOSED', 'REHOME_CLOSED', 'KEY_LIMIT_REACHED', 'LAST_ACTIVE_KEY', 'RATE_LIMITED', 'CLAIM_LIMIT_REACHED', 'INTERNAL'] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export class RegistryError extends Error {
  constructor(readonly code: ErrorCode) { super('stub'); }
}
export function httpStatusOf(_code: ErrorCode): number { throw new Error('not implemented'); }
