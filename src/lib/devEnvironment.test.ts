import { describe, expect, it } from 'vitest';
import { isDevelopmentEnvironment } from './devEnvironment.js';

// `loadConfig` trims every variable first, so no test through it can hold the helper's own trim (#51 item 3).
describe('isDevelopmentEnvironment', () => {
  it('accepts development and test, after trimming', () => {
    for (const v of ['development', 'test', ' test ', 'development\n', '\tdevelopment']) expect(isDevelopmentEnvironment(v), JSON.stringify(v)).toBe(true);
  });

  it('refuses everything else: other spellings, other names, empty, blank and unset', () => {
    for (const v of ['production', 'Production', 'PRODUCTION', 'prod', 'staging', 'Test', 'DEVELOPMENT', 'dev', 'test dev', '', '  ', undefined]) {
      expect(isDevelopmentEnvironment(v), JSON.stringify(v)).toBe(false);
    }
  });
});
