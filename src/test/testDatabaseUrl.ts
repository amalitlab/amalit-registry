/**
 * The test database: `TEST_DATABASE_URL` when set, else the CI service's address. It never falls back to
 * `DATABASE_URL`, which on a developer's machine names a database the tests would empty. A database whose name does
 * not contain `test` is refused, so a wrong `TEST_DATABASE_URL` empties nothing; the refusal does not show the URL,
 * which can hold a password.
 */
export function testDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.TEST_DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/amalit_registry_test';
  let name = '';
  try {
    name = decodeURIComponent(new URL(url).pathname.slice(1));
  } catch {
    /* not a URL: refused below */
  }
  if (!/test/i.test(name)) throw new Error('TEST_DATABASE_URL must name a database whose name contains "test"');
  return url;
}
