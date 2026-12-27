import { defineConfig } from 'vitest/config';
import { testDatabaseUrl } from './src/test/testDatabaseUrl.js';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.test.ts', 'packages/registry-client/src/**/*.test.ts'],
    // One process per file, one file at a time: the files share one test database.
    pool: 'forks',
    fileParallelism: false,
    globalSetup: ['./src/test/globalSetup.ts'],
    env: {
      DATABASE_URL: testDatabaseUrl(),
      NODE_ENV: 'test',
    },
  },
});
