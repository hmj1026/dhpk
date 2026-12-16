'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const TESTS = __dirname;
const SKIPPED_DIRECTORIES = new Set(['fixtures', 'on-demand', 'node_modules']);

// A test file listed here reads HEAD or another history ref of the checkout for a reason that is not
// "what changed". The reason is the review record; a file that no longer needs its entry fails.
const ALLOWLIST = Object.freeze({
  'dhpk-distribution.test.js': 'adds detached worktrees of HEAD as copies of the source; HEAD is an opaque ref',
  'dhpk-install-consumer-verify.test.js': 'compares the commit the installer recorded with the checkout HEAD as an opaque id',
  'harness-operation-receipts.test.js': 'binds receipts to the checkout commit; HEAD is an opaque id',
  'projection-artifact-store.test.js': 'binds artifacts to the checkout commit and tree; HEAD is an opaque id',
  'release-artifact-manifest.test.js': 'the manifest records the checkout commit and tree; HEAD is an opaque id',
  'verify-platform-packages.test.js': 'adds a detached worktree of HEAD as a copy of the source',
  'workflow-package-closure.test.js': 'compares a short head with the checkout HEAD as an opaque id',
  '_lib/on-demand-packages-fixture.js': 'the generators resolve the source commit in the checkout, so the fixture reads its HEAD',
});

const MESSAGE = 'A test must not read the history of the checkout it runs in (HEAD, origin/ refs, git log): CI '
  + 'checkouts are shallow or merge commits and a local checkout holds other branches. Build a temporary repository '
  + 'and read that, or add an allowlist entry that says why the checkout is only an opaque source. A text check '
  + 'cannot see a root passed in as a default parameter, git clone of the root, or a script that reads history itself.';

// "@" stands for git so that this file holds no git call in text.
const sample = (body) => body.replaceAll('@', 'git');

const CALL_START = /\b(?:execFileSync|execFile|spawnSync|spawn)\(\s*['"`]git['"`]|\b(?:execSync|exec)\(\s*['"`]git\s|\bgit[A-Za-z]*\(/g;
const HISTORY_TOKEN = /\bHEAD\b|origin\/|\bgit log\b|(['"`])(?:log|rev-list|merge-base|describe|for-each-ref|reflog)\1/;

// The text between the parenthesis that opens at `open` and its partner, with quotes honored.
function argumentText(source, open) {
  let depth = 0;
  let quote = null;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
    } else if (char === '\'' || char === '"' || char === '`') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  return source.slice(open + 1);
}

// Names of the checkout root in this file: a top-level const built from __dirname and the parent directory.
function rootNames(source) {
  return [...source.matchAll(/^const (\w+) = path\.(?:join|resolve)\(__dirname, '\.\.'/gm)].map((match) => match[1]);
}

function violations(source) {
  const names = rootNames(source);
  const rootPattern = new RegExp(`__dirname|process\\.cwd\\(\\)${names.map((name) => `|\\b${name}\\b`).join('')}`);
  const found = [];
  for (const match of source.matchAll(CALL_START)) {
    const open = source.indexOf('(', match.index);
    const text = argumentText(source, open);
    if (rootPattern.test(text) && HISTORY_TOKEN.test(text)) found.push(source.slice(0, match.index).split('\n').length);
  }
  return found;
}

function testFiles(directory, prefix = '') {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : testFiles(path.join(directory, entry.name), `${prefix}${entry.name}/`);
    return entry.name.endsWith('.js') ? [`${prefix}${entry.name}`] : [];
  });
}

function readers(allowlist = ALLOWLIST) {
  const found = {};
  for (const file of testFiles(TESTS)) {
    const lines = violations(fs.readFileSync(path.join(TESTS, file), 'utf8'));
    if (lines.length > 0) found[file] = lines;
  }
  return {
    unlisted: Object.keys(found).filter((file) => !Object.hasOwn(allowlist, file)).map((file) => `${file}:${found[file].join(',')}`),
    stale: Object.keys(allowlist).filter((file) => !Object.hasOwn(found, file)),
    unexplained: Object.keys(allowlist).filter((file) => typeof allowlist[file] !== 'string' || allowlist[file].length < 10),
  };
}

test('no test file reads the history of the dhpk checkout unless its allowlist entry says why', () => {
  const { unlisted, stale, unexplained } = readers();
  assert.deepStrictEqual(unlisted, [], `${MESSAGE}\n${unlisted.join('\n')}`);
  assert.deepStrictEqual(stale, [], `allowlist entries no longer needed: ${stale.join(', ')}`);
  assert.deepStrictEqual(unexplained, [], 'every allowlist entry needs a reason');
});

test('an allowlist entry for a file that no longer reads history fails', () => {
  const { stale } = readers({ ...ALLOWLIST, 'platform-provenance.test.js': 'this file never reads history' });
  assert.deepStrictEqual(stale, ['platform-provenance.test.js']);
});

const ROOT_LINE = "const ROOT = path.join(__dirname, '..');\n";

test('each history form is flagged when the call reads the checkout root', () => {
  const calls = [
    "execFileSync('@', ['rev-parse', 'HEAD'], { cwd: ROOT })",
    "execFileSync('@', ['rev-parse', 'origin/develop'], { cwd: ROOT })",
    "execSync('@ log -1', { cwd: ROOT })",
    ...['log', 'rev-list', 'merge-base', 'describe', 'for-each-ref', 'reflog'].map((word) => `spawnSync('@', ['${word}'], { cwd: ROOT })`),
    "execFileSync('@', ['-C', process.cwd(), 'rev-parse', 'HEAD'])",
    "execFileSync('@', ['rev-parse', 'HEAD'], { cwd: __dirname })",
    "@(ROOT, 'rev-parse', 'HEAD^')",
  ];
  for (const call of calls) assert.strictEqual(violations(sample(`${ROOT_LINE}${call};\n`)).length, 1, call);
});

test('a temporary repository, a root that is not a top-level const, and plain text are not flagged', () => {
  const clean = [
    `${ROOT_LINE}execFileSync('@', ['rev-parse', 'HEAD'], { cwd: temporaryRepository });`,
    `${ROOT_LINE}execFileSync('@', ['-C', repo, 'log'], { encoding: 'utf8' });`,
    `function f() {\n  const ROOT = path.join(__dirname, '..');\n  execFileSync('@', ['rev-parse', 'HEAD'], { cwd: ROOT });\n}`,
    `${ROOT_LINE}execFileSync('@', ['status', '--short'], { cwd: ROOT });`,
    `${ROOT_LINE}fs.readFileSync(path.join(ROOT, 'HEAD'));`,
  ];
  for (const source of clean) assert.deepStrictEqual(violations(sample(source)), [], source);
});

run('test-history-reads');
