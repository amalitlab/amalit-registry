/** #69 item 5 (BLIND F2): the tests import the client from its source path, production code by the package name. This pins that the package name reaches the same entry: the manifest points at the build of `src/index.ts`, and, where the build exists (CI builds it before the tests), the built exports are the source's exports. */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as bySource from '../../packages/registry-client/src/index.js';

const dir = new URL('../../packages/registry-client/', import.meta.url);
const json = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as Record<string, unknown>;

describe('@amalit/registry-client', () => {
  it('its manifest exposes the build of src/index.ts under the package name', () => {
    const pkg = json('package.json') as { name: string; main: string; types: string; exports: Record<string, { types: string; import: string }> };
    const build = json('tsconfig.build.json') as { compilerOptions: { rootDir: string }; include: string[] };
    expect(pkg.name).toBe('@amalit/registry-client');
    expect(pkg.main).toBe('./dist/index.js');
    expect(pkg.exports['.']).toEqual({ types: './dist/index.d.ts', import: './dist/index.js' });
    expect(build.compilerOptions.rootDir).toBe('./src');
    expect(build.include).toContain('src/**/*');
    expect(existsSync(new URL('src/index.ts', dir))).toBe(true);
  });

  // Without a build (a bare local `pnpm test`) this case is skipped, and says so; CI builds first (`pnpm build:client`), so there a
  // missing `dist` is a failure, not a silent pass (#82 F6).
  it('the built package exports what the source exports (needs `pnpm build:client`; skipped locally without it, a failure in CI)', async (ctx) => {
    if (!existsSync(new URL('dist/index.js', dir))) {
      if (process.env.CI) throw new Error('packages/registry-client/dist is missing: run pnpm build:client before the tests');
      ctx.skip();
    }
    const byName = (await import('@amalit/registry-client')) as Record<string, unknown>;
    expect(Object.keys(byName).sort()).toEqual(Object.keys(bySource).sort());
  });
});
