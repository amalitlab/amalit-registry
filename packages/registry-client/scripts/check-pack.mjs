#!/usr/bin/env node
// Refuses a tarball that lacks a file its own manifest names (amalit-registry#137). 0.1.0 reached npm with no dist/ because nothing
// looked inside the tarball. Refuses too a manifest whose `repository` is not this repository (amalit-registry#153): npm's
// trusted publishing compares `repository.url` with the repository the workflow's OIDC token comes from, and refuses the
// publish when it is missing or different.
//
//   node scripts/check-pack.mjs <tarball>   check that tarball
//   node scripts/check-pack.mjs --fresh      pack the current folder (scripts off) and check that tarball
//
// The files that must be present are read from the tarball's own package.json: `main`, `types`, `bin` and every target under
// `exports` (a string, or the strings of a condition object, at any depth), so the check cannot drift from the manifest. Exit 0 when
// all are listed and the repository matches; 1 with every missing path, and a repository problem, named on stderr;
// 2 on a wrong call. It reads the tarball with `tar` and writes nothing
// but a temporary folder for --fresh.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

const fail = (message, code = 1) => {
  console.error(`check-pack: ${message}`);
  process.exit(code);
};
const tar = (args) => {
  const r = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) return undefined;
  return r.stdout;
};

/** What `repository` must be, as npm's trusted publishing reads it. */
const REPOSITORY = {
  type: 'git',
  url: 'git+https://github.com/amalitlab/amalit-registry.git',
  directory: 'packages/registry-client',
};

/** Null when the manifest's `repository` is this repository; otherwise what is wrong with it. */
function repositoryProblem(repository) {
  if (repository === undefined) return 'the manifest has no `repository`';
  if (typeof repository !== 'object' || repository === null || Array.isArray(repository)) {
    return `the manifest's \`repository\` is not an object with a url (npm trusted publishing reads \`repository.url\`)`;
  }
  const wrong = Object.entries(REPOSITORY).filter(([key, value]) => repository[key] !== value);
  if (wrong.length === 0) return null;
  const each = wrong.map(([key, value]) => `${key} must be ${value} (is ${JSON.stringify(repository[key])})`);
  return `the manifest's \`repository\` does not match: ${each.join('; ')}`;
}

/** Every string a manifest value names as a file: a string, an array of them, or the values of a condition object. */
function targetsOf(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(targetsOf);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(targetsOf);
  return [];
}

function check(tarball) {
  const listing = tar(['tzf', tarball]);
  if (listing === undefined) fail(`${tarball} is not a readable tarball`);
  const listed = new Set(listing.split('\n').map((line) => line.replace(/^\.\//, '')).filter(Boolean));
  const text = tar(['xzOf', tarball, 'package/package.json']);
  if (text === undefined) fail('the tarball has no package/package.json');
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    fail('package/package.json in the tarball is not JSON');
  }
  const named = [manifest.main, manifest.types, manifest.bin, manifest.exports].flatMap(targetsOf)
    // a target that is not a path into the package (a `null` condition, a pattern) names no file
    .filter((target) => target.startsWith('./') && !target.includes('*'));
  const required = [...new Set(named.map((target) => posix.join('package', target)))].sort();
  const missing = required.filter((path) => !listed.has(path));
  const problems = [];
  if (required.length === 0) problems.push('the manifest names no file: main, types and exports are all empty');
  if (missing.length > 0) {
    problems.push(`the tarball lacks ${missing.length} file(s) its manifest names:\n  ${missing.join('\n  ')}`);
  }
  const repository = repositoryProblem(manifest.repository);
  if (repository !== null) problems.push(repository);
  if (problems.length > 0) fail(problems.join('\n'));
  console.log(
    `check-pack: ok, ${required.length} files named by the manifest are all in the tarball, and the repository is ${REPOSITORY.url}:` +
      `\n  ${required.join('\n  ')}`,
  );
}

const arg = process.argv[2];
if (process.argv.length !== 3 || arg === undefined || arg === '') fail('usage: check-pack.mjs <tarball> | --fresh', 2);
if (arg === '--fresh') {
  const out = mkdtempSync(join(tmpdir(), 'check-pack-'));
  try {
    const r = spawnSync('npm', ['pack', '--ignore-scripts', '--pack-destination', out], { encoding: 'utf8' });
    if (r.status !== 0) fail(`npm pack failed:\n${r.stderr}`);
    const [file] = readdirSync(out);
    if (file === undefined) fail('npm pack made no tarball');
    check(join(out, file));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
} else {
  check(arg);
}
