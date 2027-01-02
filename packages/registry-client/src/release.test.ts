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

/**
 * The pins' patterns, named so that the last describe block can feed each one the spellings it must catch and the ones it must
 * let through (#173): a mutant run once by hand is lost at the next edit, these stay.
 */
/** npm reads a boolean config as false from `false`, `0`, `no`, `n` or `off`. */
const FALSE_WORD = String.raw`(?:false|0|no|n|off)\b`;
/**
 * Provenance turned off: the flag, the env var, `provenance` followed by `=` or `:` (spaces around it or not) or by spaces and a
 * false word, or an empty value after `=` (#167, #173).
 */
const PROVENANCE_OFF = new RegExp(
  String.raw`no-provenance|NPM_CONFIG_PROVENANCE|provenance(?:\s*[=:]\s*|\s+)["']?${FALSE_WORD}|provenance\s*=\s*(?:""|''|\s|$)`,
  'im',
);
/**
 * A `set` command anywhere on a line, after `&&`, `;`, `(` or `||` too, that switches -e or pipefail off: any `+` cluster holding
 * e or o (`set +e`, `set -u +e`, `set +o pipefail`), whatever the spacing (#173). `set -o pipefail` only switches the option on,
 * so it passes. Not anchored to a line start: `true && set +e` must fail (#174, LOCAL and BLIND F1).
 */
const STRICT_OFF = /\bset\b[^\n;&|)]*\s\+[a-z]*[eo]/;
/**
 * A backslash line continuation joins two lines into one for the shell, which removes the backslash and the newline and puts nothing in
 * their place (so `set +\` then `e` is `set +e`): join them the same way before testing (#177; #178 LOCAL P2).
 */
const joinContinuations = (text: string): string => text.replace(/\\\r?\n/g, '');
/** Does `text` switch -e or pipefail off anywhere, a command split over lines by `\` included (#174 SECURITY F1, #177)? */
const strictOff = (text: string): boolean => STRICT_OFF.test(joinContinuations(text));
/** A direct publish in the docs, whatever the spacing; "Allow npm publish" is npm's setting name (#167, #173). */
const DIRECT_PUBLISH = /(?<!Allow\s+)npm\s+publish|publish\s+by\s+hand/i;
/** The only keys publishConfig may hold (#173): another key (`registry`, `tag`) would change where or under what a release goes. */
const PUBLISH_CONFIG_KEYS = ['access', 'provenance'];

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
    expect(workflow).not.toMatch(/npm\s+publish/);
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
    // flag, env, and every false spelling after `--provenance`, `=` or `npm config set provenance` (#167, #173)
    expect(workflow).not.toMatch(PROVENANCE_OFF);
  });

  it('publishConfig holds access public and at most provenance, never a false one (#173)', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { publishConfig?: Record<string, unknown> };
    expect(publishConfigProblems(manifest.publishConfig)).toEqual([]);
  });

  it('publish shows in its own log that the installed npm can stage, before it stages (#163)', () => {
    const publish = job('publish');
    const check = publish.indexOf('npm stage publish --help');
    expect(check).toBeGreaterThan(-1);
    // the step's own script: strict, and npm's exit status is not swallowed (Doris, P3)
    const step = (publish.split('- name: Check npm can stage\n')[1] ?? '').split('\n      - ')[0]!;
    expect(step).not.toMatch(/^ +if:/m); // the check always runs (Rico, P3)
    expect(step).toMatch(/^ +set -euo pipefail$/m);
    expect(strictOff(step)).toBe(false); // nothing turns -e or pipefail back off, split over lines or not (#167, #173, #177)
    expect(step).toMatch(/^ +usage=\$\(npm stage publish --help\)$/m);
    expect(step).not.toMatch(/\|\| *true|\|\| *:|continue-on-error|^\s*#.*npm stage publish --help/m);
    expect(check).toBeGreaterThan(publish.indexOf('npm install -g --ignore-scripts npm@'));
    expect(check).toBeLessThan(publish.indexOf('- name: Publish'));
  });

  it('RELEASING names no direct or by-hand publish: the only path is the tag and the staging (#167)', () => {
    const releasing = readFileSync(new URL('../../../docs/RELEASING.md', import.meta.url), 'utf8');
    // "Allow npm publish" is the name of npm's Trusted Publisher setting, which the page says to leave unticked
    expect(releasing).not.toMatch(DIRECT_PUBLISH);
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

/** What is wrong with a publishConfig, empty when nothing is. */
function publishConfigProblems(config: Record<string, unknown> | undefined): string[] {
  const problems: string[] = [];
  const keys = Object.keys(config ?? {});
  for (const key of keys) if (!PUBLISH_CONFIG_KEYS.includes(key)) problems.push(`key ${key}`);
  if (config?.access !== 'public') problems.push('access is not public');
  // only `true` may stand there: null, '' and every false spelling fail (#174, LOCAL F3)
  if (config && 'provenance' in config && config.provenance !== true) problems.push('provenance is not true');
  return problems;
}

describe('the pins catch what they name (#173)', () => {
  it('PROVENANCE_OFF catches every false spelling and lets the explicit flag through', () => {
    for (const bad of ['--provenance false', '--provenance=false', '--provenance 0', '--provenance=no', '--provenance off', '--provenance "false"',
      'npm config set provenance false', 'npm config set provenance 0', 'npm config set provenance=off', 'provenance: no', '--no-provenance',
      'provenance = false', 'provenance : false', '--provenance=n', '--provenance= ', '--provenance=""', 'npm config set provenance=',
      'NPM_CONFIG_PROVENANCE: true']) expect(bad, bad).toMatch(PROVENANCE_OFF);
    for (const good of ['npm stage publish --ignore-scripts --provenance "./$tgz"', '--provenance --tag older-than-latest',
      '# provenance is explicit, so a run that', 'provenance nothing']) expect(good, good).not.toMatch(PROVENANCE_OFF);
  });

  it('STRICT_OFF catches -e or pipefail switched off, at any spacing and over a line continuation, and lets set -o pipefail through', () => {
    for (const bad of ['  set +e', '  set  +e', '  set +eu', '  set -u +e', '  set +o pipefail', '  set +o  pipefail', '  set\t+e',
      '  true && set +e', '  echo x; set +e', '  (set +o pipefail)', '  if true; then set +e; fi', '  cmd || set +e', '  (set +e; cmd)', '  bash -c "set +e; npm x"',
      // a command split by a backslash line continuation (#177)
      '  set \\\n    +e', '  set \\\n    +o pipefail', '  set -u \\\n    +e', '  true && set \\\r\n    +o  pipefail',
      // split inside a word: the shell joins it with nothing between (#178 LOCAL P2)
      '  set +\\\ne', '  set +\\\no pipefail', '  se\\\nt +e', '  set +o pipe\\\nfail'])
      expect(strictOff(bad), JSON.stringify(bad)).toBe(true);
    for (const good of ['  set -euo pipefail', '  set -o pipefail', '  set -e', '  set +u', '  usage=$(npm stage publish --help)',
      '  true && set -e', '  echo x; set -o pipefail', '  reset +e', '  set -e; echo +e', '  set -o \\\n    pipefail'])
      expect(strictOff(good), JSON.stringify(good)).toBe(false);
  });

  it('DIRECT_PUBLISH catches a by-hand publish at any spacing, not npm\'s setting name', () => {
    for (const bad of ['run npm publish', 'run npm  publish', 'A publish by hand also works.', 'a publish  by hand']) expect(bad, bad).toMatch(DIRECT_PUBLISH);
    for (const good of ['leave Allow npm publish unticked', 'leave Allow  npm publish unticked', 'npm stage publish']) expect(good, good).not.toMatch(DIRECT_PUBLISH);
  });

  it('publishConfig: a registry or tag key, a non-public access and every false provenance fail; access public with provenance true passes', () => {
    expect(publishConfigProblems({ access: 'public' })).toEqual([]);
    expect(publishConfigProblems({ access: 'public', provenance: true })).toEqual([]);
    expect(publishConfigProblems({ access: 'public', registry: 'https://example.test/' })).toEqual(['key registry']);
    expect(publishConfigProblems({ access: 'public', tag: 'next' })).toEqual(['key tag']);
    expect(publishConfigProblems({ access: 'restricted' })).toEqual(['access is not public']);
    expect(publishConfigProblems(undefined)).toEqual(['access is not public']);
    for (const off of [false, 'false', 'FALSE', 0, '0', 'no', 'off', null, '', 'true']) expect(publishConfigProblems({ access: 'public', provenance: off }), String(off)).toEqual(['provenance is not true']);
  });
});
