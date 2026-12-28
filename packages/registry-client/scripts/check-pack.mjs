#!/usr/bin/env node
// Refuses a tarball that lacks a file its own manifest names (amalit-registry#137). 0.1.0 reached npm with no dist/ because nothing
// looked inside the tarball.
//
//   node scripts/check-pack.mjs <tarball>   check that tarball
//   node scripts/check-pack.mjs --fresh      pack the current folder (scripts off) and check that tarball
//
// The files that must be present are read from the tarball's own package.json: `main`, `types`, `bin` and every target under
// `exports` (a string, or the strings of a condition object, at any depth), so the check cannot drift from the manifest. Exit 0 when
// all are listed; 1 with every missing path named on stderr; 2 on a wrong call. It reads the tarball with `tar` and writes nothing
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
  if (required.length === 0) fail('the manifest names no file: main, types and exports are all empty');
  const missing = required.filter((path) => !listed.has(path));
  if (missing.length > 0) fail(`the tarball lacks ${missing.length} file(s) its manifest names:\n  ${missing.join('\n  ')}`);
  console.log(`check-pack: ok, ${required.length} files named by the manifest are all in the tarball:\n  ${required.join('\n  ')}`);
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
