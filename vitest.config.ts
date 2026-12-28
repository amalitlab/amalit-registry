import { defineConfig } from 'vitest/config';
import { testDatabaseUrl } from './src/test/testDatabaseUrl.js';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts', 'packages/registry-client/src/**/*.test.ts'],
    // One process per file, one file at a time: the files share one test database.
    pool: 'forks',
    fileParallelism: false,
    globalSetup: ['./src/test/globalSetup.ts'],
    // Every file starts from a reset database (#75); this is the registry's run only, not packages/registry-client's own.
    setupFiles: ['./src/test/resetBeforeFile.ts'],
    env: {
      DATABASE_URL: testDatabaseUrl(),
      NODE_ENV: 'test',
    },
  },
});
