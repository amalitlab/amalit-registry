/**
 * The test database: `TEST_DATABASE_URL` when set, else the CI service's address. It never falls back to
 * `DATABASE_URL`, which on a developer's machine names a database the tests would empty.
 */
export function testDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.TEST_DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/amalit_registry_test';
}
