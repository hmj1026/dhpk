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

// A commit starts detached Git maintenance, which can write below .git/objects
// while the test removes the repository, and the run then fails at random with
// TMPDIR LEAK (#2435). Every Git process of a test inherits this setting, so a
// fixture does not repeat it. Git itself reports an invalid count.
function disableGitMaintenance() {
  const first = Number(process.env.GIT_CONFIG_COUNT || 0);
  if (!Number.isSafeInteger(first) || first < 0) return;
  const entries = [['maintenance.auto', 'false'], ['gc.auto', '0']];
  entries.forEach(([key, value], index) => {
    process.env[`GIT_CONFIG_KEY_${first + index}`] = key;
    process.env[`GIT_CONFIG_VALUE_${first + index}`] = value;
  });
  process.env.GIT_CONFIG_COUNT = String(first + entries.length);
}
disableGitMaintenance();
// No Credential Guard cache for tests (#2475): nothing can be made below /dev/null.
process.env.XDG_CACHE_HOME = '/dev/null';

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
// An installer that a test starts appends to its install history. Without this,
// a test that keeps the HOME of the user would write to the real one (#2656).
// Tests copy this file alone into other trees, so it requires no sibling.
const stateHome = path.join(os.tmpdir(), `dhpk-test-state-${process.pid}`);
process.env.XDG_STATE_HOME = stateHome;
delete process.env.DHPK_INSTALL_HISTORY_FILE;
process.on('exit', () => fs.rmSync(stateHome, { recursive: true, force: true }));
let leakCheckDone = false;

// Scan, report and remove the private directory exactly once. Exit-time work
// must stay synchronous.
function checkDirectLeaks(exitCode) {
  if (leakCheckDone) return;
  leakCheckDone = true;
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
  // process.exit(n) reads process.exitCode after the exit listeners return, so
  // this changes the final code; a non-zero code that is already set is kept.
  const current = process.exitCode === undefined ? exitCode : process.exitCode;
  if (!Number(current)) process.exitCode = 1;
}

// Wrap emit once so the check runs after the original emit of 'exit' returned,
// that is after every exit listener of the test file, whenever it registered,
// on every path that emits 'exit' (natural end, process.exit, uncaught error).
function installLeakCheck() {
  const originalEmit = process.emit;
  process.emit = function emit(event, ...args) {
    if (event !== 'exit') return originalEmit.call(this, event, ...args);
    try {
      return originalEmit.call(this, event, ...args);
    } finally {
      checkDirectLeaks(args[0]);
    }
  };
}

// SIGINT and SIGTERM skip 'exit' listeners. Only when the test file has no
// handler of its own for the signal: remove the directory and re-raise the
// signal with its default action. A file with its own handler keeps control.
function installSignalCleanup() {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      if (process.listenerCount(signal) > 1) return;
      leakCheckDone = true;
      fs.rmSync(directDir, { recursive: true, force: true });
      process.removeListener(signal, handler);
      process.kill(process.pid, signal);
    };
    process.on(signal, handler);
  }
}

if (directDir) {
  installLeakCheck();
  installSignalCleanup();
}

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

// tests/run-all.js hands its direct child a private file for the case times. The
// variables leave the environment here, and the parent check covers a child that
// copied them earlier, so a nested run cannot write over the outer report.
function takeCaseReportFile() {
  const { DHPK_TEST_CASE_REPORT: file, DHPK_TEST_CASE_RUNNER: runner } = process.env;
  delete process.env.DHPK_TEST_CASE_REPORT;
  delete process.env.DHPK_TEST_CASE_RUNNER;
  return file && Number(runner) === process.ppid ? file : null;
}

const caseReportFile = takeCaseReportFile();
let slowestCase = null;
let batchNs = 0n;

// A batch that many cases share is not time of the case that happens to start it.
function timeBatch(fn) {
  const startedAt = process.hrtime.bigint();
  try {
    return fn();
  } finally {
    batchNs += process.hrtime.bigint() - startedAt;
  }
}

function writeCaseReport() {
  if (!caseReportFile) return;
  const report = {
    ...(slowestCase ? { slowest_case: slowestCase } : {}),
    ...(batchNs > 0n ? { batch_duration_ms: Math.round(Number(batchNs) / 1e6) } : {}),
  };
  try {
    fs.writeFileSync(caseReportFile, JSON.stringify(report));
  } catch (e) {
    console.error(`tinytest: cannot write the case report '${caseReportFile}': ${e.message}`);
  }
}

async function run(suite) {
  if (typeof suite !== 'string' || suite.trim() === '') {
    throw new TypeError('tinytest.run requires a non-empty suite name');
  }
  let failed = 0;
  for (const [name, fn] of tests) {
    const batchBefore = batchNs;
    const startedAt = process.hrtime.bigint();
    try {
      await fn();
      console.log(`  ok   - ${name}`);
    } catch (e) {
      failed += 1;
      console.error(`  FAIL - ${name}\n    ${e.message}`);
    }
    const ownNs = process.hrtime.bigint() - startedAt - (batchNs - batchBefore);
    const durationMs = Math.round(Number(ownNs) / 1e6);
    if (!slowestCase || durationMs > slowestCase.duration_ms) slowestCase = { name: String(name), duration_ms: durationMs };
  }
  writeCaseReport();
  const passed = tests.length - failed;
  console.log(`${suite}: ${passed}/${tests.length} passed`);
  if (failed > 0) process.exitCode = 1;
}

module.exports = { test, run, assert, timeBatch, leakPrefix, scanLeaks, formatLeakReport };
