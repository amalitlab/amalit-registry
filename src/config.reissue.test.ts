import { describe, expect, it } from 'vitest';
import { ConfigError } from './config.js';
import { testConfig } from './test/app.js';

describe('REISSUE_MAX_NOTES_PER_SERVER (R14a)', () => {
  it('defaults to 10000', () => {
    expect(testConfig().reissueMaxNotesPerServer).toBe(10_000);
  });

  it.each(['1', '500', '10000', '999999999'])('accepts %s', (v) => {
    expect(testConfig({ REISSUE_MAX_NOTES_PER_SERVER: v }).reissueMaxNotesPerServer).toBe(Number(v));
  });

  it.each(['0', '-1', '1.5', 'abc', '1e3', '0x10', '10 000', '1000000000'])('refuses %s at boot, naming the variable and never the value', (v) => {
    let error: unknown;
    try {
      testConfig({ REISSUE_MAX_NOTES_PER_SERVER: v });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).variables).toEqual(['REISSUE_MAX_NOTES_PER_SERVER']);
    expect((error as ConfigError).message).not.toContain(v);
  });
});
