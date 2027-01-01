/**
 * The pack check (amalit-registry#137): a tarball is refused unless it lists every file its own manifest names. 0.1.0 reached npm
 * with no `dist/` because nothing looked inside the tarball. These tests make real tarballs, with and without the build.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const pkg = new URL('../', import.meta.url).pathname;
const script = join(pkg, 'scripts/check-pack.mjs');
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')) as { scripts: Record<string, string>; version: string };
const scratch = mkdtempSync(join(tmpdir(), 'check-pack-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function run(command: string, args: string[], cwd = pkg) {
  return spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000 });
}
function ok(command: string, args: string[], cwd = pkg): string {
  const r = run(command, args, cwd);
  if (r.status !== 0) throw new Error(`${command} ${args.join(' ')}:\n${r.stdout}\n${r.stderr}`);
  return r.stdout.trim();
}
const check = (...args: string[]) => run('node', [script, ...args]);
/** `npm pack` of `dir` into a fresh folder; the tarball's path. */
function pack(dir: string): string {
  const out = mkdtempSync(join(scratch, 'out-'));
  ok('npm', ['pack', '--ignore-scripts', '--pack-destination', out], dir);
  return join(out, readdirSync(out)[0]!);
}

let built: string;
let unbuilt: string;
beforeAll(() => {
  ok('npx', ['--no-install', 'tsc', '-p', 'tsconfig.build.json']);
  built = pack(pkg);
  // The same package with the build step skipped: its manifest and vectors, and no dist.
  const bare = mkdtempSync(join(scratch, 'bare-'));
  cpSync(join(pkg, 'package.json'), join(bare, 'package.json'));
  cpSync(join(pkg, 'vectors'), join(bare, 'vectors'), { recursive: true });
  unbuilt = pack(bare);
}, 180_000);

describe('check-pack.mjs', () => {
  it('passes a tarball made after the build, and says what it checked', () => {
    const r = check(built);
    expect([r.status, r.stderr]).toEqual([0, '']);
    expect(r.stdout).toContain('package/dist/index.js');
    expect(r.stdout).toContain('package/dist/fake/fakeRegistry.d.ts');
  });

  it('fails a tarball made without the build, and names every missing path: main, types and each exports target', () => {
    const r = check(unbuilt);
    expect(r.status).toBe(1);
    for (const path of ['index.js', 'index.d.ts', 'fake/fakeRegistry.js', 'fake/fakeRegistry.d.ts', 'contract/suite.js', 'contract/suite.d.ts']) {
      expect(r.stderr, path).toContain(`package/dist/${path}`);
    }
  });

  it('fails a tarball that lacks one exports target, and names only that one', () => {
    const dir = mkdtempSync(join(scratch, 'one-'));
    ok('tar', ['xzf', built, '-C', dir]);
    rmSync(join(dir, 'package/dist/fake/fakeRegistry.d.ts'));
    const tgz = join(dir, 'one.tgz');
    ok('tar', ['czf', tgz, '-C', dir, 'package']);
    const r = check(tgz);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('package/dist/fake/fakeRegistry.d.ts');
    expect(r.stderr).not.toContain('package/dist/index.js');
  });

  it('reads the targets from the tarball\'s own manifest: a target the manifest adds is required too', () => {
    const dir = mkdtempSync(join(scratch, 'own-'));
    ok('tar', ['xzf', built, '-C', dir]);
    const file = join(dir, 'package/package.json');
    const json = JSON.parse(readFileSync(file, 'utf8')) as { exports: Record<string, unknown> };
    json.exports['./extra'] = { types: './dist/extra.d.ts', import: './dist/extra.js' };
    writeFileSync(file, JSON.stringify(json));
    const tgz = join(dir, 'own.tgz');
    ok('tar', ['czf', tgz, '-C', dir, 'package']);
    const r = check(tgz);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('package/dist/extra.js');
    expect(r.stderr).toContain('package/dist/extra.d.ts');
  });

  it('requires `types` and `main` of the manifest even when no exports target names them, and a manifest that names no file at all fails', () => {
    const repack = (edit: (json: Record<string, unknown>) => void, name: string) => {
      const dir = mkdtempSync(join(scratch, `${name}-`));
      ok('tar', ['xzf', built, '-C', dir]);
      const file = join(dir, 'package/package.json');
      const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      edit(json);
      writeFileSync(file, JSON.stringify(json));
      const tgz = join(dir, `${name}.tgz`);
      ok('tar', ['czf', tgz, '-C', dir, 'package']);
      return check(tgz);
    };
    const onlyTypes = repack((j) => { j.types = './dist/only-types.d.ts'; }, 'types');
    expect([onlyTypes.status, onlyTypes.stderr]).toEqual([1, expect.stringContaining('package/dist/only-types.d.ts')]);
    const onlyMain = repack((j) => { j.main = './dist/only-main.js'; }, 'main');
    expect([onlyMain.status, onlyMain.stderr]).toEqual([1, expect.stringContaining('package/dist/only-main.js')]);
    const nothing = repack((j) => { delete j.main; delete j.types; delete j.exports; }, 'nothing');
    expect([nothing.status, nothing.stderr]).toEqual([1, expect.stringContaining('names no file')]);
    // With no repository either, both problems are named (BLIND P3).
    const bare = repack((j) => { delete j.main; delete j.types; delete j.exports; delete j.repository; }, 'bare');
    expect(bare.stderr).toContain('names no file');
    expect(bare.stderr).toContain('has no `repository`');
  });

  it('refuses a manifest whose repository is missing, a string, or not this repository (#153: npm trusted publishing reads it)', () => {
    const repack = (edit: (json: Record<string, unknown>) => void, name: string) => {
      const dir = mkdtempSync(join(scratch, `${name}-`));
      ok('tar', ['xzf', built, '-C', dir]);
      const file = join(dir, 'package/package.json');
      const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      edit(json);
      writeFileSync(file, JSON.stringify(json));
      const tgz = join(dir, `${name}.tgz`);
      ok('tar', ['czf', tgz, '-C', dir, 'package']);
      return check(tgz);
    };
    const none = repack((j) => { delete j.repository; }, 'norepo');
    expect([none.status, none.stderr]).toEqual([1, expect.stringContaining('has no `repository`')]);
    const text = repack((j) => { j.repository = 'github:amalitlab/amalit-registry'; }, 'strrepo');
    expect([text.status, text.stderr]).toEqual([1, expect.stringContaining('not an object with a url')]);
    const fork = repack((j) => { j.repository = { type: 'git', url: 'git+https://github.com/someone/amalit-registry.git', directory: 'packages/registry-client' }; }, 'fork');
    expect([fork.status, fork.stderr]).toEqual([1, expect.stringContaining('url must be git+https://github.com/amalitlab/amalit-registry.git')]);
    const dir = repack((j) => { j.repository = { type: 'git', url: 'git+https://github.com/amalitlab/amalit-registry.git' }; }, 'nodir');
    expect([dir.status, dir.stderr]).toEqual([1, expect.stringContaining('directory must be packages/registry-client')]);
    for (const [name, value] of [['null', null], ['array', ['git+https://github.com/amalitlab/amalit-registry.git']]] as const) {
      const r = repack((j) => { j.repository = value; }, `repo-${name}`);
      expect([r.status, r.stderr], name).toEqual([1, expect.stringContaining('not an object with a url')]);
    }
    const kind = repack((j) => { j.repository = { type: 'svn', url: 'git+https://github.com/amalitlab/amalit-registry.git', directory: 'packages/registry-client' }; }, 'svn');
    expect([kind.status, kind.stderr]).toEqual([1, expect.stringContaining('type must be git')]);
    // The url is compared exactly: no trailing slash, no other spelling.
    const slash = repack((j) => { j.repository = { type: 'git', url: 'git+https://github.com/amalitlab/amalit-registry.git/', directory: 'packages/registry-client' }; }, 'slash');
    expect(slash.status).toBe(1);
  });

  it('the package\'s own manifest names this repository, as npm trusted publishing needs (#153)', () => {
    expect((manifest as unknown as { repository: unknown }).repository).toEqual({
      type: 'git', url: 'git+https://github.com/amalitlab/amalit-registry.git', directory: 'packages/registry-client',
    });
  });

  it('a tarball that lacks files and has no repository names both problems', () => {
    const dir = mkdtempSync(join(scratch, 'both-'));
    ok('tar', ['xzf', unbuilt, '-C', dir]);
    const file = join(dir, 'package/package.json');
    const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete json.repository;
    writeFileSync(file, JSON.stringify(json));
    const tgz = join(dir, 'both.tgz');
    ok('tar', ['czf', tgz, '-C', dir, 'package']);
    const r = check(tgz);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('package/dist/index.js');
    expect(r.stderr).toContain('has no `repository`');
  });

  it('fails a tarball with no package.json, a file that is not a tarball, no argument and an argument that is missing', () => {
    const dir = mkdtempSync(join(scratch, 'nomanifest-'));
    mkdirSync(join(dir, 'package'));
    writeFileSync(join(dir, 'package/x.txt'), 'x');
    const tgz = join(dir, 'x.tgz');
    ok('tar', ['czf', tgz, '-C', dir, 'package']);
    expect(check(tgz).status).toBe(1);
    writeFileSync(join(dir, 'junk.tgz'), 'not a tarball');
    expect(check(join(dir, 'junk.tgz')).status).toBe(1);
    expect(check().status).toBe(2);
    expect(check(join(dir, 'absent.tgz')).status).toBe(1);
  });

  it('--fresh packs the package folder and checks that tarball: it passes after a build and fails when dist is gone', () => {
    expect(check('--fresh').status).toBe(0);
    const bare = mkdtempSync(join(scratch, 'fresh-'));
    cpSync(join(pkg, 'package.json'), join(bare, 'package.json'));
    cpSync(join(pkg, 'vectors'), join(bare, 'vectors'), { recursive: true });
    const r = spawnSync('node', [script, '--fresh'], { cwd: bare, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('package/dist/index.js');
    expect(existsSync(join(bare, 'dist'))).toBe(false);
  });
});

describe('where the check is wired', () => {
  const workflow = readFileSync(join(pkg, '../../.github/workflows/publish.yml'), 'utf8');
  const jobText = (name: string) => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    const rest = workflow.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };

  it('the package version is past 0.1.1: 0.1.0 and 0.1.2 are on npm and a version is never reused', () => {
    const [major, minor, patch] = manifest.version.split('.').map(Number) as [number, number, number];
    expect(major > 0 || minor > 1 || (minor === 1 && patch > 0)).toBe(true);
    expect(manifest.version).not.toBe('0.1.0');
  });

  it('prepublishOnly builds, then checks a fresh pack, so a publish by hand cannot go out unbuilt', () => {
    expect(manifest.scripts.prepublishOnly).toBe('pnpm run build && node scripts/check-pack.mjs --fresh');
  });

  it('verify runs the check on the tarball it made, after the pack and before the upload; publish never runs it', () => {
    const verify = jobText('verify');
    const pack = verify.indexOf('npm pack');
    const checkAt = verify.indexOf('check-pack.mjs');
    const upload = verify.indexOf('upload-artifact');
    expect(pack).toBeGreaterThan(-1);
    expect(checkAt).toBeGreaterThan(pack);
    expect(upload).toBeGreaterThan(checkAt);
    expect(verify).toMatch(/node packages\/registry-client\/scripts\/check-pack\.mjs "\$RUNNER_TEMP"\/pkg\/\*\.tgz/);
    const publishCode = jobText('publish').split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
    expect(publishCode).not.toMatch(/check-pack|scripts\/|checkout|pnpm/);
    expect(verify).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN/);
    expect(workflow).not.toMatch(/secrets\./);
  });
});
