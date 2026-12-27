import { defineConfig, env } from 'prisma/config';

// No dotenv: the variables come from the environment (see README). `prisma generate` reads DATABASE_URL here without
// connecting, so CI's type check passes a placeholder.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  engine: 'classic',
  datasource: {
    url: env('DATABASE_URL'),
  },
});
