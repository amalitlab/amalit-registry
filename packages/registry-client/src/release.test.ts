/**
 * The release path (R9c, amalit-registry#17): the guard script the `verify` job runs, and the shape of `publish.yml` that keeps the
 * OIDC permission away from repository code. Nothing here publishes.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const guard = new URL('../scripts/release-guard.sh', import.meta.url).pathname;
const workflow = readFileSync(new URL('../../../.github/workflows/publish.yml', import.meta.url), 'utf8');
const scratch = mkdtempSync(join(tmpdir(), 'release-guard-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

let counter = 0;
/** A repository whose package is at `version`, with its commit as `origin/main` unless `onMain` is false. */
function repo(version = '0.1.0', onMain = true): string {
  const dir = join(scratch, `r${counter++}`);
  mkdirSync(join(dir, 'packages/registry-client'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'work');
  writeFileSync(join(dir, 'packages/registry-client/package.json'), JSON.stringify({ name: '@amalit/registry-client', version }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  if (onMain) git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}
const run = (cwd: string, ...args: string[]) => spawnSync('bash', [guard, ...args], { cwd, encoding: 'utf8' });

describe('release-guard.sh', () => {
  it('passes a tag that is registry-client-v + the package version, on the tagged commit, on main (lightweight or annotated)', () => {
    const dir = repo();
    git(dir, 'tag', 'registry-client-v0.1.0');
    expect(run(dir, 'registry-client-v0.1.0').status).toBe(0);
    const annotated = repo('0.2.0');
    git(annotated, 'tag', '-a', 'registry-client-v0.2.0', '-m', 'release');
    expect(run(annotated, 'registry-client-v0.2.0').status).toBe(0);
  });

  it('accepts the tag of the version this commit holds, and refuses 0.1.0 there', () => {
    const current = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
    const dir = repo(current);
    git(dir, 'tag', `registry-client-v${current}`);
    expect(run(dir, `registry-client-v${current}`).status).toBe(0);
    git(dir, 'tag', 'registry-client-v0.1.0');
    expect(run(dir, 'registry-client-v0.1.0').status).toBe(current === '0.1.0' ? 0 : 1);
  });

  it('refuses a tag that is not registry-client-v and a plain X.Y.Z', () => {
    const dir = repo();
    for (const tag of ['v0.1.0', 'registry-client-v0.1', 'registry-client-v01.0.0', 'registry-client-v0.1.0-rc1', 'registry-client-0.1.0', 'registry-client-v0.1.0 ']) {
      git(dir, 'tag', '-f', tag.trim(), 'HEAD');
      const r = run(dir, tag);
      expect(r.status, tag).toBe(1);
      expect(r.stderr).toContain('is not registry-client-v');
    }
  });

  it('refuses a tag that does not equal the package version', () => {
    const dir = repo('0.1.0');
    git(dir, 'tag', 'registry-client-v0.2.0');
    const r = run(dir, 'registry-client-v0.2.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not match the package version');
  });

  it('refuses a commit that is not on origin/main, a missing origin/main, a checkout that is not the tagged commit, and no tag', () => {
    const off = repo('0.1.0');
    writeFileSync(join(off, 'packages/registry-client/note'), 'later');
    git(off, 'add', '-A');
    git(off, 'commit', '-q', '-m', 'two');
    git(off, 'tag', 'registry-client-v0.1.0');
    const notOnMain = run(off, 'registry-client-v0.1.0');
    expect([notOnMain.status, notOnMain.stderr]).toEqual([1, expect.stringContaining('is not on main')]);

    const bare = repo('0.1.0', false);
    git(bare, 'tag', 'registry-client-v0.1.0');
    const noMain = run(bare, 'registry-client-v0.1.0');
    expect([noMain.status, noMain.stderr]).toEqual([1, expect.stringContaining('origin/main is not fetched')]);

    const moved = repo('0.1.0');
    git(moved, 'tag', 'registry-client-v0.1.0');
    writeFileSync(join(moved, 'packages/registry-client/note'), 'later');
    git(moved, 'add', '-A');
    git(moved, 'commit', '-q', '-m', 'two');
    const other = run(moved, 'registry-client-v0.1.0');
    expect([other.status, other.stderr]).toEqual([1, expect.stringContaining('not the tagged commit')]);

    expect(run(moved).status).toBe(2);
  });
});

/** The text of one job: from its key to the next job key, or the end. */
function job(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, name).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe('publish.yml', () => {
  it('starts on a registry-client-v tag only, and is the file npm matches', () => {
    expect(workflow).toMatch(/^on:\n {2}push:\n {4}tags:\n {6}- 'registry-client-v\*'\n/m);
    expect(workflow).not.toMatch(/pull_request|branches:|workflow_dispatch|schedule:/);
  });

  it('verify holds contents: read and no id-token; it checks out, guards, installs by the lockfile, tests, builds and packs', () => {
    const verify = job('verify');
    expect(verify).toMatch(/permissions:\n {6}contents: read\n/);
    expect(verify).not.toContain('id-token');
    for (const step of ['release-guard.sh', 'pnpm install --frozen-lockfile', 'registry-client typecheck', 'registry-client test', 'registry-client build', 'npm pack', 'upload-artifact']) expect(verify, step).toContain(step);
    expect(verify).toContain('persist-credentials: false');
  });

  it('publish holds id-token: write and runs no repository code: no checkout, no pnpm, no install of the repository, no script of it', () => {
    const publish = job('publish');
    expect(publish).toMatch(/permissions:\n {6}contents: read\n {6}id-token: write\n/);
    expect(publish).toContain('environment: npm-publish');
    expect(publish).not.toMatch(/actions\/checkout|pnpm|npm ci|bash |scripts\//);
    expect(publish).not.toMatch(/npm install(?! -g --ignore-scripts npm@)/);
    expect(publish).toContain('needs: verify');
    // and the OIDC permission is in no other job
    expect(workflow.match(/^\s+id-token:/gm)).toHaveLength(1);
  });

  it('publish stages the tarball with npm stage publish and never publishes it directly (#163)', () => {
    const publish = job('publish');
    // The Trusted Publisher allows `npm stage publish` only: a direct publish is refused with E403 (QAUN, 2027-01-01).
    expect(publish).toMatch(/npm stage publish --ignore-scripts --provenance "\.\/\$tgz"/);
    expect(workflow).not.toMatch(/npm publish/);
    // every staging ignores scripts, the out-of-order one too
    const stages = publish.split('\n').filter((l) => /npm stage publish/.test(l) && !/^\s*#/.test(l) && !/npm stage publish --help/.test(l));
    expect(stages.length).toBeGreaterThanOrEqual(2);
    for (const line of stages) expect(line).toContain('--ignore-scripts');
    expect(publish).toMatch(/npm stage publish --ignore-scripts --provenance --tag older-than-latest "\.\/\$tgz"/);
  });

  it('every staging asks for provenance explicitly, and nothing turns it off (#163, Doris)', () => {
    const publish = job('publish');
    const stages = publish.split('\n').filter((l) => /npm stage publish/.test(l) && !/^\s*#/.test(l) && !/npm stage publish --help/.test(l));
    for (const line of stages) expect(line).toMatch(/ --provenance /);
    // flag, env, `--provenance false` / `=false` and `npm config set provenance false` alike (#167)
    expect(workflow).not.toMatch(/no-provenance|provenance[=:\s]\s*["']?false|NPM_CONFIG_PROVENANCE/i);
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { publishConfig?: Record<string, unknown> };
    expect(manifest.publishConfig?.provenance).not.toBe(false);
    expect(String(manifest.publishConfig?.provenance ?? '')).not.toMatch(/^false$/i);
  });

  it('publish shows in its own log that the installed npm can stage, before it stages (#163)', () => {
    const publish = job('publish');
    const check = publish.indexOf('npm stage publish --help');
    expect(check).toBeGreaterThan(-1);
    // the step's own script: strict, and npm's exit status is not swallowed (Doris, P3)
    const step = (publish.split('- name: Check npm can stage\n')[1] ?? '').split('\n      - ')[0]!;
    expect(step).not.toMatch(/^ +if:/m); // the check always runs (Rico, P3)
    expect(step).toMatch(/^ +set -euo pipefail$/m);
    expect(step).not.toMatch(/set \+[a-z]*[eo]|set -o +\S|\+o pipefail/); // nothing turns -e or pipefail back off (#167)
    expect(step).toMatch(/^ +usage=\$\(npm stage publish --help\)$/m);
    expect(step).not.toMatch(/\|\| *true|\|\| *:|continue-on-error|^\s*#.*npm stage publish --help/m);
    expect(check).toBeGreaterThan(publish.indexOf('npm install -g --ignore-scripts npm@'));
    expect(check).toBeLessThan(publish.indexOf('- name: Publish'));
  });

  it('RELEASING names no direct or by-hand publish: the only path is the tag and the staging (#167)', () => {
    const releasing = readFileSync(new URL('../../../docs/RELEASING.md', import.meta.url), 'utf8');
    // "Allow npm publish" is the name of npm's Trusted Publisher setting, which the page says to leave unticked
    expect(releasing).not.toMatch(/(?<!Allow )npm publish|publish by hand/i);
  });

  it('holds no npm token and no secret: trusted publishing (OIDC) is the only credential (#163)', () => {
    expect(workflow).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|registry-url/);
  });

  it('a failed publish names a refused trusted-publishing exchange, from the debug log, and never raises the console log level (#153)', () => {
    expect(workflow).not.toMatch(/loglevel|LOGLEVEL/i);
    const step = job('publish').split('- name: Name a refused trusted-publishing exchange\n')[1] ?? '';
    expect(step).toMatch(/^ +if: failure\(\)\n +run: /);
  });

  it('that step prints only the oidc failure lines, with no token and no url (Xan, #153)', () => {
    const run = (job('publish').split('- name: Name a refused trusted-publishing exchange\n')[1] ?? '').match(/ +run: (.*)\n/)![1]!;
    const home = mkdtempSync(join(tmpdir(), 'npmlog-'));
    mkdirSync(join(home, '.npm/_logs'), { recursive: true });
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvOmFtYWxpdGxhYiJ9.c2lnbmF0dXJl';
    writeFileSync(join(home, '.npm/_logs/2027-01-01T06_22_44_576Z-debug-0.log'), [
      '10 http fetch GET 200 https://pipelines.actions.githubusercontent.com/abc/idtoken?api-version=2.0&audience=npm%3Aregistry.npmjs.org 80ms',
      `11 verbose oidc Failed token exchange request with body message: No matching trusted publisher for ${jwt} at https://registry.npmjs.org/-/npm/v1/oidc`,
      `12 silly auth token ${jwt}`,
      '13 verbose oidc Successfully retrieved and set token',
      '',
    ].join('\n'));
    const out = spawnSync('bash', ['-c', run], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    rmSync(home, { recursive: true, force: true });
    expect(out.status).toBe(0);
    expect(out.stdout.trim().split('\n')).toEqual(['11 verbose oidc Failed token exchange request with body message: No matching trusted publisher for [masked] at [url]']);
    const empty = mkdtempSync(join(tmpdir(), 'npmlog-'));
    const none = spawnSync('bash', ['-c', run], { env: { ...process.env, HOME: empty }, encoding: 'utf8' });
    rmSync(empty, { recursive: true, force: true });
    expect(none.stdout.trim()).toBe('no oidc line in the npm debug log');
  });
});
