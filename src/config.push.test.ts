/** R8b (amalit-registry#14): the push settings. */
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';
import { testConfig } from './test/app.js';

const refused = (env: Record<string, string>): string[] | null => {
  try {
    testConfig(env);
    return null;
  } catch (err) {
    return err instanceof ConfigError ? [...err.variables] : ['other'];
  }
};

describe('PUSH_INTERVAL_SECONDS, PUSH_FAIL_FLAG_HOURS, PUSH_MAX_IN_FLIGHT', () => {
  it('default to 10, 24 and 32; the private-address setting is off', () => {
    expect(testConfig().push).toEqual({ intervalSeconds: 10, failFlagHours: 24, maxInFlight: 32, allowPrivateAddresses: false });
  });

  it('take whole numbers from 1', () => {
    expect(testConfig({ PUSH_INTERVAL_SECONDS: '5', PUSH_FAIL_FLAG_HOURS: '48', PUSH_MAX_IN_FLIGHT: '4' }).push).toMatchObject({ intervalSeconds: 5, failFlagHours: 48, maxInFlight: 4 });
  });

  it.each(['PUSH_INTERVAL_SECONDS', 'PUSH_FAIL_FLAG_HOURS', 'PUSH_MAX_IN_FLIGHT'])('%s refuses 0, a fraction, a word and a sign, naming the variable and never the value', (name) => {
    for (const v of ['0', '-1', '1.5', 'abc', '1e3', '0x10', '10 s']) {
      expect(refused({ [name]: v }), `${name}=${v}`).toEqual([name]);
    }
  });

  it('a blank value counts as unset', () => {
    expect(testConfig({ PUSH_INTERVAL_SECONDS: ' ' }).push.intervalSeconds).toBe(10);
  });
});

describe('PUSH_ALLOW_PRIVATE_ADDRESSES (development and tests only)', () => {
  it('is true only for the word true, and only in development or test', () => {
    expect(testConfig({ PUSH_ALLOW_PRIVATE_ADDRESSES: 'true', NODE_ENV: 'test' }).push.allowPrivateAddresses).toBe(true);
    expect(testConfig({ PUSH_ALLOW_PRIVATE_ADDRESSES: 'true', NODE_ENV: 'development' }).push.allowPrivateAddresses).toBe(true);
    expect(testConfig({ PUSH_ALLOW_PRIVATE_ADDRESSES: 'false', NODE_ENV: 'test' }).push.allowPrivateAddresses).toBe(false);
  });

  it.each(['production', 'Production', 'prod', 'staging', ''])('is refused at boot when NODE_ENV is %j, naming the variable', (nodeEnv) => {
    const env: Record<string, string> = { PUSH_ALLOW_PRIVATE_ADDRESSES: 'true', NODE_ENV: nodeEnv, SIGNER: 'kms', KMS_KEY_ID: 'alias/x' };
    expect(refused(env)).toEqual(['PUSH_ALLOW_PRIVATE_ADDRESSES']);
  });

  it('is refused when NODE_ENV is not set at all', () => {
    const base = { DATABASE_URL: process.env.DATABASE_URL!, REGISTRY_PUBLIC_URL: 'http://registry.test', SIGNER: 'kms', KMS_KEY_ID: 'alias/x', PUSH_ALLOW_PRIVATE_ADDRESSES: 'true' };
    let names: string[] = [];
    try { loadConfig(base); } catch (err) { names = err instanceof ConfigError ? [...err.variables] : ['other']; }
    expect(names).toEqual(['PUSH_ALLOW_PRIVATE_ADDRESSES']);
  });

  it.each(['yes', '1', 'TRUE', 'on'])('only the word true turns it on: %j is refused', (v) => {
    expect(refused({ PUSH_ALLOW_PRIVATE_ADDRESSES: v, NODE_ENV: 'test' })).toEqual(['PUSH_ALLOW_PRIVATE_ADDRESSES']);
  });
});
