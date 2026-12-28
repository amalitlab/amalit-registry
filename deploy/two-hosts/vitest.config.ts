/** The contract suite through the load balancer (R12): no registry database setup, no reset; it talks HTTP to REGISTRY_URL and SQL to CONTRACT_DATABASE_URL. */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { globals: true, include: ['deploy/two-hosts/*.test.ts'], pool: 'forks', fileParallelism: false, testTimeout: 60_000, hookTimeout: 60_000 },
});
