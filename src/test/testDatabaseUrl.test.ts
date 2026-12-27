import { describe, expect, it } from 'vitest';
import { testDatabaseUrl } from './testDatabaseUrl.js';

describe('testDatabaseUrl (BLIND F3)', () => {
  it('defaults to the CI service', () => {
    expect(testDatabaseUrl({})).toBe('postgresql://postgres:postgres@localhost:5432/amalit_registry_test');
  });

  it('takes TEST_DATABASE_URL when it names a test database', () => {
    expect(testDatabaseUrl({ TEST_DATABASE_URL: 'postgresql://u@h:5432/registry_test_2' })).toBe('postgresql://u@h:5432/registry_test_2');
  });

  it('refuses a database whose name does not say test, without echoing the URL', () => {
    for (const url of ['postgresql://u:SECRETPW@h:5432/amalit_registry', 'postgresql://u:SECRETPW@h:5432/', 'not a url SECRETPW']) {
      let message = '';
      try {
        testDatabaseUrl({ TEST_DATABASE_URL: url });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/TEST_DATABASE_URL/);
      expect(message).not.toContain('SECRETPW');
    }
  });
});
