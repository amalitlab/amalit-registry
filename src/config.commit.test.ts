import { describe, expect, it } from 'vitest';
import { ConfigError } from './config.js';
import { testConfig } from './test/app.js';

describe('COMMIT_WINDOW_SECONDS (R5b)', () => {
  it('defaults to 900', () => {
    expect(testConfig().commitWindowSeconds).toBe(900);
  });

  it.each(['1', '60', '899', '900'])('accepts %s', (v) => {
    expect(testConfig({ COMMIT_WINDOW_SECONDS: v }).commitWindowSeconds).toBe(Number(v));
  });

  // The promise says "about an hour" in all: 60 minutes to reserve, then 15 to commit, then 15 after the commit. A longer window is refused.
  it.each(['901', '1000', '3600', '0', '-1', '1.5', 'abc', '1e3', '0x10', '900 s', ''])('refuses %s at boot, naming the variable and never the value', (v) => {
    let error: unknown;
    try {
      testConfig({ COMMIT_WINDOW_SECONDS: v });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).variables).toEqual(['COMMIT_WINDOW_SECONDS']);
    if (v !== '') expect((error as ConfigError).message).not.toContain(v);
  });
});
