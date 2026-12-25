#!/usr/bin/env node
'use strict';

// Fails when a spec in openspec/specs/ names, in backticks, a repository path
// that is neither a tracked file nor a tracked directory.
//
// A word of a backtick text is such a path when it has a "/" and starts with a
// top-level directory of the repository, present or removed. Globs and
// placeholders are not paths. A path ends before the first ":" or "#".
// Not seen: a path after "=" or an unspaced shell operator, behind a variable,
// placeholder or "..", or in a fenced block.
//
// spec-paths-allowed.json gives a reason for each path that exists only at run
// time, in a consumer project or in a built package; a key that ends in "/"
// also allows what is below it, and an entry can name the only specs it applies
// to. An entry that allows nothing fails. spec-paths-baseline.json lists the
// other known cases by spec and path, and it only shrinks. Spec text is only matched: no
// path from it is opened or run.
//
// Usage:
//   node scripts/ci/validate-spec-paths.js [--repo-root <dir>]

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SPECS = 'openspec/specs';
const BASELINE = 'scripts/ci/spec-paths-baseline.json';
const ALLOWED = 'scripts/ci/spec-paths-allowed.json';
// A spec that still names a path below one of these is stale.
const REMOVED_TOP_LEVEL = ['commands', 'cursor', 'plugins'];
const CODE_SPAN = /`([^`]+)`/g;
const PATTERN = /[*?{}<>[\]$|…]|\.\.\./;

function toPath(word) {
  return word
    .replace(/^["'(]+|["'.,;)]+$/g, '')
    .replace(/[:#].*$/, '')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

/** Paths that the backtick texts of one spec name, with their line numbers. */
function namedPaths(text, topLevel) {
  return text.split('\n').flatMap((content, index) => [...content.matchAll(CODE_SPAN)]
    .flatMap(([, span]) => span.split(/\s+/))
    .filter((word) => word.includes('/'))
    .map(toPath)
    .filter((name) => topLevel.has(name.split('/')[0]) && !PATTERN.test(name))
    .map((name) => ({ name, line: index + 1 })));
}

/** Tracked files and their directories. */
function trackedPaths(root) {
  let output;
  try {
    output = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(`cannot list the tracked files of ${root}: ${String(error.stderr || error.message).trim()}`);
  }
  const tracked = new Set();
  const topLevel = new Set(REMOVED_TOP_LEVEL);
  for (const file of output.split('\0').filter(Boolean)) {
    const parts = file.split('/');
    if (parts.length > 1) topLevel.add(parts[0]);
    parts.forEach((_, index) => tracked.add(parts.slice(0, index + 1).join('/')));
  }
  return { tracked, topLevel };
}

function readJson(root, file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error.message}`);
  }
}

function specFiles(root) {
  const base = path.join(root, SPECS);
  const files = fs.existsSync(base)
    ? fs.readdirSync(base, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.md'))
    : [];
  if (files.length === 0) throw new Error(`${SPECS} is missing or has no spec file under ${root}`);
  return files.map((file) => `${SPECS}/${file.split(path.sep).join('/')}`).sort();
}

// A value is the reason, or { reason, specs } to allow the path in those specs only.
function allowingEntries(spec, name, allowed) {
  return Object.keys(allowed).filter((entry) => (
    (entry.endsWith('/') ? `${name}/`.startsWith(entry) : name === entry)
      && (!allowed[entry].specs || allowed[entry].specs.includes(spec))
  ));
}

/** @param {string} root */
function checkSpecPaths(root) {
  const files = specFiles(root);
  const baseline = readJson(root, BASELINE);
  const allowed = readJson(root, ALLOWED);
  const { tracked, topLevel } = trackedPaths(root);
  const untracked = files.flatMap((spec) => namedPaths(fs.readFileSync(path.join(root, spec), 'utf8'), topLevel)
    .filter(({ name }) => !tracked.has(name))
    .map(({ name, line }) => ({
      spec, name, line, key: `${spec} ${name}`, entries: allowingEntries(spec, name, allowed),
    })));
  const unknown = untracked.filter(({ entries }) => entries.length === 0);
  const used = new Set(untracked.flatMap(({ entries }) => entries));
  const known = new Set(baseline);
  const current = new Set(unknown.map(({ key }) => key));
  return [
    ...Object.entries(allowed).filter(([, value]) => !(typeof value === 'string' ? value : value.reason))
      .map(([entry]) => `${ALLOWED}: '${entry}' has no reason`),
    ...Object.keys(allowed).filter((entry) => !used.has(entry))
      .map((entry) => `${ALLOWED}: '${entry}' allows nothing; remove the entry`),
    ...unknown.filter(({ key }) => !known.has(key)).map(({ spec, name, line }) => (
      `${spec}:${line}: '${name}' is not a tracked file or directory; correct the spec, or add a path that exists only outside the repository to ${ALLOWED} with its reason`
    )),
    ...baseline.filter((key) => !current.has(key))
      .map((key) => `${BASELINE}: '${key}' no longer occurs; remove the entry`),
  ];
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length > 0 && !(argv.length === 2 && argv[0] === '--repo-root')) {
    console.error('usage: node scripts/ci/validate-spec-paths.js [--repo-root <dir>]');
    process.exit(2);
  }
  let errors;
  try {
    errors = checkSpecPaths(path.resolve(argv[1] || path.join(__dirname, '..', '..')));
  } catch (error) {
    errors = [error.message];
  }
  for (const error of errors) console.error(`FAIL [spec-paths]: ${error}`);
  if (errors.length > 0) process.exit(1);
  console.log('PASS [spec-paths]: the specs name no new unknown path');
}

main();
