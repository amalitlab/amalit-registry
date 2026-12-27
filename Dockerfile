FROM node:22-alpine

# pnpm 11, as the `packageManager` field of package.json says (corepack honours that field; keep them in step).
RUN corepack enable && corepack prepare pnpm@11.5.2 --activate
WORKDIR /app

# The dependencies first, so a source change reuses this layer. pnpm-workspace.yaml carries the build-script allowlist
# (allowBuilds) and the workspace: without it here, `pnpm install` stops with ERR_PNPM_IGNORED_BUILDS.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages/
RUN pnpm install --frozen-lockfile
# The shared package is built here, after the install: `src/` imports it as `@amalit/registry-client`, which resolves to its
# `dist/` (types now; at run time from R6 on, which imports `verifyReceipt`).
RUN pnpm --dir packages/registry-client build

COPY prisma ./prisma/
COPY prisma.config.ts tsconfig.json ./
COPY src ./src/
COPY scripts ./scripts/

ENV NODE_ENV=production
EXPOSE 4100

# Generates the client and applies the migrations at start, when the database variables are there; see the script.
CMD ["sh", "scripts/docker-start.sh"]
