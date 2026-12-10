'use strict';

// Minimal zero-dep test harness for dhpk (Node built-in assert only).
//   const { test, run, assert } = require('./_lib/tinytest');
//   test('does X', () => assert.ok(...));
//   run('suite-name');   // prints results, exits 1 on any failure

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Hand every test process a physical temp root. On macOS os.tmpdir() resolves
// to /var/folders/... (and /tmp), both of which reach the real directory
// through a symlink. The package generators deliberately refuse symlinked
// ancestors so provenance binds to a real path, which made package and
// consumer suites fail locally on macOS while passing on Linux CI. Resolving
// TMPDIR here fixes the harness instead of weakening that guard, and covers
// both `node tests/x.test.js` and tests/run-all.js children because every test
// file requires this module.
function usePhysicalTmpdir() {
  const current = os.tmpdir();
  let real;
  try {
    real = fs.realpathSync(current);
  } catch (e) {
    console.error(`tinytest: cannot resolve temp root '${current}': ${e.message}`);
    return;
  }
  if (real !== current) process.env.TMPDIR = real;
}
usePhysicalTmpdir();

// Leak rule for issue #1841, a copy of the one in tests/run-all.js (which keeps
// its own inline because tests copy that runner into trees with no sibling
// _lib); tests/tinytest-tmpdir-leak.test.js asserts the two agree.
// fs.mkdtemp appends six random [A-Za-z0-9] characters.
function leakPrefix(name) {
  const match = /^(.*-)[A-Za-z0-9]{6}$/.exec(name);
  return match ? match[1] : name;
}

const RUNTIME_ENTRIES = new Set([
  'node-compile-cache',
  `claude-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`,
]);

function scanLeaks(root) {
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const byPrefix = {};
  for (const name of entries) {
    if (RUNTIME_ENTRIES.has(name)) continue;
    const prefix = leakPrefix(name);
    byPrefix[prefix] = (byPrefix[prefix] || 0) + 1;
  }
  return byPrefix;
}

function formatLeakReport(file, leaks) {
  const parts = Object.entries(leaks).map(([prefix, count]) => `${prefix} x${count}`);
  if (parts.length === 0) return '';
  return `TMPDIR LEAK in ${file}: ${parts.join(', ')}`;
}

// tests/run-all.js hands each child a private TMPDIR that is a direct child of
// DHPK_TEST_TMP_ROOT and owns the leak report. Seeing that layout means the
// runner is in charge, so the harness stays passive and nothing is reported twice.
function runnerOwnsTmpdir() {
  const root = process.env.DHPK_TEST_TMP_ROOT;
  const current = process.env.TMPDIR;
  if (!root || !current) return false;
  try {
    return path.dirname(fs.realpathSync(current)) === fs.realpathSync(root);
  } catch (e) {
    return false;
  }
}

// A direct run (node tests/x.test.js) gets its own private TMPDIR so a leak is
// attributable to this file. Children inherit it through the environment.
function beginDirectTmpdir() {
  if (runnerOwnsTmpdir()) return null;
  try {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-test-direct-'));
    process.env.TMPDIR = dir;
    return dir;
  } catch (e) {
    console.error(`tinytest: cannot create a private temp directory: ${e.message}`);
    return null;
  }
}

function describeTestFile() {
  const main = process.argv[1];
  if (!main) return 'test file';
  const relative = path.relative(path.join(__dirname, '..'), main);
  return relative.startsWith('..') || path.isAbsolute(relative) ? main : relative;
}

const directDir = beginDirectTmpdir();
let leakCheckArmed = false;

// Runs first (registered at load). When run() never armed the late check, for
// example the file threw at load or called process.exit, only remove the dir.
if (directDir) {
  process.on('exit', () => {
    if (!leakCheckArmed) fs.rmSync(directDir, { recursive: true, force: true });
  });
}

// Registered once the tests finished, so it runs after every exit handler the
// test file added. Exit-time work must stay synchronous.
function armLeakCheck() {
  if (!directDir) return;
  leakCheckArmed = true;
  process.on('exit', () => {
    let leaks = {};
    try {
      leaks = scanLeaks(directDir);
    } catch (e) {
      console.error(`tinytest: cannot scan '${directDir}': ${e.message}`);
    }
    fs.rmSync(directDir, { recursive: true, force: true });
    const report = formatLeakReport(describeTestFile(), leaks);
    if (!report) return;
    console.error(report);
    process.exitCode = process.exitCode || 1;
  });
}

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

async function run(suite) {
  if (typeof suite !== 'string' || suite.trim() === '') {
    throw new TypeError('tinytest.run requires a non-empty suite name');
  }
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ok   - ${name}`);
    } catch (e) {
      failed += 1;
      console.error(`  FAIL - ${name}\n    ${e.message}`);
    }
  }
  const passed = tests.length - failed;
  console.log(`${suite}: ${passed}/${tests.length} passed`);
  if (failed > 0) process.exitCode = 1;
  armLeakCheck();
}

module.exports = { test, run, assert, leakPrefix, scanLeaks, formatLeakReport };
