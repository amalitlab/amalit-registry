import { defineConfig } from 'vitest/config';

// The package's own run (`pnpm test` here); the repository's root run also collects these files.
export default defineConfig({ test: { include: ['src/**/*.test.ts'] } });
