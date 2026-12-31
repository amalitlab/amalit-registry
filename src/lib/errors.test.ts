import { describe, expect, it } from 'vitest';
import { serializeError } from './log.js';
import { ERROR_CODES, httpStatusOf, RegistryError, type ErrorCode } from './errors.js';

const TABLE: Record<number, ErrorCode[]> = {
  400: ['BAD_REQUEST', 'NAME_INVALID', 'RECEIPT_INVALID', 'PREFIX_TOO_LONG'],
  401: ['UNAUTHENTICATED', 'REQUEST_SIGNATURE_INVALID', 'REQUEST_EXPIRED', 'REQUEST_REPLAYED', 'KEY_NOT_ACTIVE'],
  403: ['SERVER_NOT_JOINED', 'SERVER_SUSPENDED', 'SERVER_REVOKED', 'NOT_PERMITTED', 'NOT_HOLDER'],
  404: ['RESERVATION_NOT_FOUND', 'IDENTITY_UNKNOWN'],
  409: ['NAME_TAKEN', 'RECEIPT_STALE', 'REISSUE_OPEN', 'REISSUE_CLOSED', 'REISSUE_NOTE_LIMIT', 'REHOME_CLOSED', 'KEY_LIMIT_REACHED', 'LAST_ACTIVE_KEY'],
  429: ['RATE_LIMITED', 'CLAIM_LIMIT_REACHED'],
  500: ['INTERNAL'],
};

describe('errors', () => {
  it('every code of the plan has the status of the table, and there are no others', () => {
    for (const [status, codes] of Object.entries(TABLE)) for (const code of codes) expect([code, httpStatusOf(code)]).toEqual([code, Number(status)]);
    expect([...ERROR_CODES].sort()).toEqual(Object.values(TABLE).flat().sort());
  });

  it('a RegistryError carries its code and nothing else in its message', () => {
    const e = new RegistryError('NAME_TAKEN');
    expect(e.code).toBe('NAME_TAKEN');
    expect(e.message).toBe('NAME_TAKEN');
    expect(e).toBeInstanceOf(Error);
  });

  it("serializeError keeps an error's code only when it looks like one (SECURITY N1)", () => {
    const withCode = (code: unknown) => Object.assign(new Error('m'), { code });
    expect(serializeError(withCode('P1001'))).toMatchObject({ code: 'P1001' });
    expect(serializeError(withCode('ECONNREFUSED'))).toMatchObject({ code: 'ECONNREFUSED' });
    expect(serializeError(withCode(23505))).toMatchObject({ code: 23505 });
    for (const bad of ['name taken: alice', 'x'.repeat(65), 'a/b', '']) expect(serializeError(withCode(bad))).not.toHaveProperty('code');
  });
});
