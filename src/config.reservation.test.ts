import { describe, expect, it } from 'vitest';
import { ConfigError } from './config.js';
import { testConfig } from './test/app.js';

describe('RESERVATION_TTL_SECONDS (R5a)', () => {
  it('defaults to 3600', () => {
    expect(testConfig().reservationTtlSeconds).toBe(3600);
  });

  it.each(['1', '60', '3599', '3600'])('accepts %s', (v) => {
    expect(testConfig({ RESERVATION_TTL_SECONDS: v }).reservationTtlSeconds).toBe(Number(v));
  });

  it.each(['3601', '4000', '1000000', '0', '-1', '1.5', 'abc', '1e3', '0x10', '3600 s'])('refuses %s at boot, naming the variable and never the value', (v) => {
    let error: unknown;
    try {
      testConfig({ RESERVATION_TTL_SECONDS: v });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).variables).toEqual(['RESERVATION_TTL_SECONDS']);
    expect((error as ConfigError).message).not.toContain(v);
  });

  it('a blank value counts as unset', () => {
    expect(testConfig({ RESERVATION_TTL_SECONDS: '  ' }).reservationTtlSeconds).toBe(3600);
  });
});
