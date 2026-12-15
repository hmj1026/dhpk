#!/usr/bin/env node
'use strict';

// Discover and run every tests/**/*.test.js in its own Node process, aggregate
// results, and optionally schedule the files across a bounded worker pool.
// Git env vars are stripped so test subprocesses never accidentally operate on
// the harness's own repo state. Every worker still uses runNodeTest, retaining
// the per-file timeout/process-group boundary that protects the legacy suite.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runNodeTest } = require('../scripts/lib/bounded-child-process');
const { validateAssertionSummary } = require('../scripts/lib/assertion-evidence');
const { acquireTestRunLock, registerLockCleanup } = require('../scripts/lib/test-run-lock');

const TESTS_DIR = __dirname;

// These suites invoke the pinned Markdown linter through the repository
// validator and cannot run in a fresh worktree until its tooling workspace is
// installed. Keep this dependency list here so run-all checks the final shard
// selection before starting any affected test file.
const MARKDOWNLINT_DEPENDENT_TESTS = Object.freeze([
  'validate-markdown.test.js',
  'validate-frontmatter-yaml.test.js',
]);

// Leak detection for issue #1322, kept inline because tests copy this runner
// into fixture trees that have no sibling _lib. The runner hands each test file
// a private TMPDIR; whatever is still inside it after the file exits leaked.
// fs.mkdtemp appends six random [A-Za-z0-9] characters.
function leakPrefix(name) {
  const match = /^(.*-)[A-Za-z0-9]{6}$/.exec(name);
  return match ? match[1] : name;
}

// Created by a runtime itself, not by a test: the Node compile cache
// (NODE_COMPILE_CACHE) and the Claude CLI's per-user temp directory, which an
// installed `claude` creates whenever a test file invokes it.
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

const MAX_JOBS = 8;

// A small, intentionally conservative size-derived weight keeps the largest
// fixture-heavy files from landing in the same worker. The fallback weight is
// deterministic for synthetic paths used by unit tests and future shards.
const WEIGHT_HINTS = Object.freeze({
  // Slow-file weights were calibrated at roughly one unit per two seconds
  // from a four-worker, 2 GiB cgroup release-gate run.
  'hook-bypass.test.js': 124,
  'hook-bypass-git-gate.test.js': 106,
  'credential-read-policy.test.js': 92,
  'gen-agents-skills.test.js': 10,
  'project-agent-projection-journal-crash.test.js': 60,
  'install-codex-adapter-journal.test.js': 54,
  'dhpk-install-lifecycle.test.js': 45,
  'credential-code-strings.test.js': 42,
  'install-cursor-adapter-journal.test.js': 32,
  'hook-differential.test.js': 32,
  'install-codex-skills.test.js': 20,
  'macos-installer-darwin.test.js': 30,
  'install-codex-skills-reconciliation.test.js': 60,
  'install-codex-skills-planning.test.js': 60,
  'install-codex-skills-uninstall.test.js': 20,
  'consumer-gate-cli.test.js': 87,
  'gen-cursor-plugin-package.test.js': 70,
  'harness-facade-cli.test.js': 55,
  'subagent-stop-verify-autoclear.test.js': 45,
  'run-codex.test.js': 40,
  'resumed-review-reconcile.test.js': 25,
});

// Per-file timeout floors. The default 180s budget is enough for most files,
// but installer copy-mode hashing and harness `release` (seven sequential
// consumer-gate children with a 120s inner cap) overrun that under four-way
// CI contention inside a 2G cgroup.
const TIMEOUT_HINTS = Object.freeze({
  'install-codex-skills-reconciliation.test.js': 300000,
  'macos-installer-darwin.test.js': 240000,
  'harness-facade-cli.test.js': 240000,
  // About 120s of consumer-gate children alone; 180s overran twice under the
  // four-way local portable publish gate for 0.72.0.
  'consumer-gate-cli.test.js': 300000,
  // About 208s alone at load average 3.6 (2026-12-14); 180s overran twice under the
  // local SOURCE gate for v0.95.0 and once in the local full run for #1982.
  'install-consumer-gitignore.test.js': 420000,
  // About 160s alone after #1468: every case spawns the real Bash hooks. 300s overran
  // twice in CI shard 1, next to hook-bypass and the other credential suites, for #1482.
  'credential-read-policy.test.js': 480000,
  // About 18s alone (598 cases spawning the real Bash hooks); 180s overran in the
  // single-job Release workflow test step for v0.87.0 (run 47013556505).
  'credential-code-strings.test.js': 300000,
  // 818 cases that each spawn the real Bash hooks after #1422; 180s overran in
  // CI shard 1 for #1426, and 300s overran there after #1457.
  'hook-bypass.test.js': 480000,
  // Split from hook-bypass.test.js for #1468: about 500 Git Gate cases that each spawn the real
  // Bash hooks. The single file hit 480s (ETIMEDOUT) in CI against the 10-minute job limit, so the
  // hint cannot grow; each half now needs about half of the former runtime.
  'hook-bypass-git-gate.test.js': 480000,
  // About 48s alone; after #1506 it shares CI shard 1 with xargs-batched hook suites and ran
  // 158-180s there, timing out three times against the 180s default.
  'hook-differential.test.js': 300000,
  // About 169s in the single CI harness run for #1751 (94% of the default floor);
  // the suite invokes both Bash guard entry points across its adversarial matrix and
  // needs headroom when the Release step shares a constrained runner.
  'pre-bash-guard.test.js': 300000,
  // Crash and failure sweeps re-run the installer once per step: 130-155s
  // alone; 180s overran under the four-way local publish gate for 0.73.0.
  'install-codex-adapter-journal.test.js': 300000,
  'install-cursor-adapter-journal.test.js': 300000,
});

function findTests(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const filePath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '_lib') continue;
      if (entry.name === 'on-demand') continue;
      out.push(...findTests(filePath));
    } else if (entry.name.endsWith('.test.js')) {
      out.push(filePath);
    }
  }
  return out;
}

function parsePositiveInteger(value, label, { maximum = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^\d+$/.test(String(value))) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maximum) {
    throw new RangeError(`${label} must be in the range 1-${maximum}`);
  }
  return parsed;
}

function parseNonNegativeInteger(value, label, { maximum = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^\d+$/.test(String(value))) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum) {
    throw new RangeError(`${label} must be in the range 0-${maximum}`);
  }
  return parsed;
}

// Local default: parallel up to four workers. CI pins DHPK_TEST_JOBS explicitly.
function defaultJobs() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(cpus, 4));
}

// Each run-all worker runs batched hook suites that fan out through xargs -P
// (tests/_lib/hookbatch.js). Split the cpus across the workers so the fan-out
// does not nest on top of them; a user-set DHPK_HOOK_BATCH_JOBS is kept.
function hookBatchJobsFor(cpus, workerCount, env = process.env) {
  if (env.DHPK_HOOK_BATCH_JOBS) return env.DHPK_HOOK_BATCH_JOBS;
  return String(Math.max(1, Math.floor(cpus / Math.max(1, workerCount))));
}

function splitHookBatchLane(files, workerCount) {
  const batchLane = path.join(__dirname, '_lib', 'batch-lane.js');
  if (!fs.existsSync(batchLane)) return { lane: [], pooled: files };
  return require(batchLane).splitHookBatchLane(files, workerCount);
}

function parseOptions(argv = process.argv.slice(2), sourceEnv = process.env) {
  const options = {
    shardIndex: 0,
    shardCount: 1,
    jobs: parsePositiveInteger(sourceEnv.DHPK_TEST_JOBS || String(defaultJobs()), 'jobs', { maximum: MAX_JOBS }),
    worker: false,
    files: [],
  };
  let positionalOnly = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (positionalOnly) {
      options.files.push(argument);
      continue;
    }
    if (argument === '--') {
      positionalOnly = true;
      continue;
    }
    if (argument === '--worker') {
      options.worker = true;
      continue;
    }

    const match = argument.match(/^--(shard-index|shard-count|jobs)(?:=(.*))?$/);
    if (match) {
      const name = match[1];
      const value = match[2] === undefined ? argv[++index] : match[2];
      if (value === undefined) throw new RangeError(`missing value for --${name}`);
      const key = name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      const maximum = key === 'jobs' ? MAX_JOBS : Number.MAX_SAFE_INTEGER;
      options[key] = key === 'shardIndex'
        ? parseNonNegativeInteger(value, key, { maximum })
        : parsePositiveInteger(value, key, { maximum });
      continue;
    }
    if (argument.startsWith('-')) {
      throw new RangeError(`unknown option: ${argument}`);
    }
    options.files.push(argument);
  }

  if (options.shardIndex >= options.shardCount) {
    throw new RangeError('shardIndex must be within the shardCount range');
  }
  // A worker receives an explicit file list and must not recursively create a
  // worker pool of its own.
  if (options.worker) {
    if (options.files.length === 0) throw new RangeError('--worker requires at least one test file');
    options.jobs = 1;
  }
  return options;
}

// Scratch dirs that tests create inside the checkout (non-relocatable mode).
// Sessions and worktrees can share one checkout, so a sweep must never delete a
// dir a live run owns. The longest per-file timeout is 480 s, so a live run
// touches its scratch dir well inside this window; anything older is stale.
const SCRATCH_PREFIX = '.dhpk-test-scratch-';
const SCRATCH_MAX_AGE_MS = 60 * 60 * 1000;

function sweepStaleScratch(root, { now = Date.now(), maxAgeMs = SCRATCH_MAX_AGE_MS } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const removed = [];
  for (const name of entries) {
    if (!name.startsWith(SCRATCH_PREFIX)) continue;
    const target = path.join(root, name);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isDirectory() || now - stat.mtimeMs < maxAgeMs) continue;
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Best effort: a concurrent run may remove or reuse the entry.
    }
  }
  return removed;
}

function assignShard(file, shardCount) {
  const count = parsePositiveInteger(shardCount, 'shardCount');
  // FNV-1a provides a stable, dependency-free assignment for callers that
  // need a file-level shard key. Weighted scheduling below is used by the CLI.
  let hash = 2166136261;
  for (const character of String(file)) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % count;
}

function fileWeight(file) {
  const hint = WEIGHT_HINTS[path.basename(file)];
  if (hint) return hint;
  try {
    // Scale bytes into a modest integer so a very large generated fixture does
    // not overwhelm the static hints while still influencing placement.
    return Math.max(1, Math.ceil(fs.statSync(file).size / 2048));
  } catch (_error) {
    return 1;
  }
}

function fileTimeoutMs(file, defaultTimeoutMs) {
  const timeoutMs = Number(defaultTimeoutMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('defaultTimeoutMs must be a positive integer');
  }
  const hint = TIMEOUT_HINTS[path.basename(file)];
  return hint ? Math.max(timeoutMs, hint) : timeoutMs;
}

function partitionFiles(files, bucketCount) {
  const count = parsePositiveInteger(bucketCount, 'bucketCount');
  const buckets = Array.from({ length: count }, () => []);
  const weights = Array.from({ length: count }, () => 0);
  const entries = files.map((file, originalIndex) => ({
    file,
    originalIndex,
    weight: fileWeight(file),
  }));

  // Place expensive files first, breaking ties by their original discovery
  // order. This makes plans reproducible while minimizing the largest bucket.
  entries.sort((left, right) => (
    right.weight - left.weight || left.originalIndex - right.originalIndex
  ));
  for (const entry of entries) {
    let target = 0;
    for (let index = 1; index < count; index += 1) {
      if (weights[index] < weights[target]) target = index;
    }
    buckets[target].push(entry.file);
    weights[target] += entry.weight;
  }
  return buckets;
}

const GIT_ENV_OVERRIDES = Object.freeze(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']);

function stripGitEnv(sourceEnv = process.env) {
  const env = { ...sourceEnv };
  for (const key of GIT_ENV_OVERRIDES) {
    delete env[key];
  }
  return env;
}

function prepareEnv(sourceEnv = process.env) {
  const env = stripGitEnv(sourceEnv);
  if (!env.NODE_OPTIONS || !env.NODE_OPTIONS.includes('--max-old-space-size')) {
    env.NODE_OPTIONS = `--max-old-space-size=2048 ${env.NODE_OPTIONS || ''}`.trim();
  }
  return env;
}

function readTimeoutMs(env) {
  const timeoutMs = Number(env.DHPK_TEST_TIMEOUT_MS || 180000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`Invalid DHPK_TEST_TIMEOUT_MS: ${env.DHPK_TEST_TIMEOUT_MS}`);
  }
  return timeoutMs;
}

function elapsedMilliseconds(startedAt) {
  return Number(process.hrtime.bigint() - startedAt) / 1e6;
}

function relativeTestFile(file) {
  return path.relative(TESTS_DIR, file) || path.basename(file);
}

function summarizeTestOutput(output) {
  const summaries = [];
  for (const line of String(output || '').split('\n')) {
    const match = line.match(/^\s*[^:\n]+:\s+(\d+)\/(\d+)\s+passed\b/i);
    if (match) summaries.push({ passed: Number(match[1]), total: Number(match[2]) });
  }
  const skipped = String(output || '').split('\n').filter((line) => (
    /^\s*(?:SKIP|SKIPPED)\b/i.test(line) || /\(skipped\)\s*$/i.test(line)
  )).length;
  if (summaries.length === 0 && skipped === 0) {
    return { status: 'UNAVAILABLE', total: null, passed: null, failed: null, skipped: null };
  }
  const passed = summaries.reduce((total, summary) => total + summary.passed, 0);
  const total = summaries.reduce((sum, summary) => sum + summary.total, 0);
  return {
    status: 'OBSERVED',
    total,
    passed,
    failed: total - passed,
    skipped,
  };
}

function createFileTiming(file, result, durationMs) {
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  const assertions = summarizeTestOutput(output);
  const assertionErrors = validateAssertionSummary(assertions, relativeTestFile(file));
  return {
    file: relativeTestFile(file),
    duration_ms: Math.round(durationMs),
    status: result.error || result.status !== 0 || assertionErrors.length > 0 ? 'FAIL' : 'PASS',
    assertions,
  };
}

function sendWorkerProgress(event, file, status) {
  if (typeof process.send !== 'function') return Promise.resolve();
  const message = {
    type: 'dhpk-test-progress',
    event,
    file: path.basename(file),
    ...(status ? { status } : {}),
  };
  return new Promise((resolve) => {
    try {
      process.send(message, () => resolve());
    } catch (_error) {
      // Progress is advisory and must not replace the test result.
      resolve();
    }
  });
}

function writeTestProgress(event, file, status, progress) {
  const name = path.basename(file);
  if (event === 'start') {
    process.stderr.write(`[test-progress] started ${name} (completed ${progress.completed}/${progress.total})\n`);
    return;
  }
  progress.completed += 1;
  const result = status === 'PASS' ? 'PASS' : 'FAIL';
  process.stderr.write(`[test-progress] completed ${name} status=${result} (completed ${progress.completed}/${progress.total})\n`);
}

const FAIL_SUMMARY_NAME_LIMIT = 10;

// The FAIL line is the last line a gate keeps from a failed run, so it carries
// the failed file names; a long list stays bounded with a remainder count.
function formatFailSummary(failed, total, failedFiles) {
  const base = `FAIL: ${failed}/${total} test file(s) failed`;
  if (!failedFiles.length) return base;
  const shown = failedFiles.slice(0, FAIL_SUMMARY_NAME_LIMIT);
  // Count the remainder from `failed`: a worker's own summary may already be bounded.
  const remainder = failed - shown.length;
  return `${base}: ${shown.join(', ')}${remainder > 0 ? ` (+${remainder} more)` : ''}`;
}

function parseFailedFileNames(output) {
  const match = output.match(/FAIL:\s+\d+\/\d+ test file\(s\) failed: (.+)$/m);
  if (!match) return [];
  return match[1].replace(/ \(\+\d+ more\)$/, '').split(', ').filter(Boolean);
}

// Issue #1322: every test file runs with a private TMPDIR under one per-run
// root, so a leaked directory is attributed to the file that made it (even when
// workers run in parallel) and never accumulates in the shared temp root.
// Without DHPK_TEST_TMP_ROOT (a bare call) the file runs in the ambient TMPDIR.
function beginFileTmpdir(env, index) {
  const root = env.DHPK_TEST_TMP_ROOT;
  if (!root) return { env, dir: null };
  const dir = path.join(root, `${process.pid}-${index}`);
  fs.mkdirSync(dir, { recursive: true });
  return { env: { ...env, TMPDIR: dir }, dir };
}

function endFileTmpdir(isolation) {
  if (!isolation.dir) return {};
  const leaks = scanLeaks(isolation.dir);
  fs.rmSync(isolation.dir, { recursive: true, force: true });
  return leaks;
}

async function runSequential(files, env, timeoutMs) {
  let failed = 0;
  const failedFiles = [];
  const fileTimings = [];
  const startedAt = process.hrtime.bigint();
  const progressEnabled = env.DHPK_TEST_PROGRESS === '1';
  const progress = { completed: 0, total: files.length };
  let tmpCounter = 0;
  for (const file of files) {
    const relative = path.relative(TESTS_DIR, file);
    console.log(`\n# ${relative}`);
    if (progressEnabled) {
      if (typeof process.send === 'function') await sendWorkerProgress('start', file);
      else writeTestProgress('start', file, undefined, progress);
    }
    const fileStartedAt = process.hrtime.bigint();
    const isolation = beginFileTmpdir(env, tmpCounter++);
    const result = runNodeTest(file, { env: isolation.env, timeoutMs: fileTimeoutMs(file, timeoutMs), captureOutput: true });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    const leaks = endFileTmpdir(isolation);
    const leakReport = formatLeakReport(relative, leaks);
    if (leakReport) {
      console.error(leakReport);
      result.status = result.status || 1;
    }
    const timing = createFileTiming(file, result, elapsedMilliseconds(fileStartedAt));
    if (leakReport) timing.leaks = leaks;
    fileTimings.push(timing);
    if (progressEnabled) {
      if (typeof process.send === 'function') await sendWorkerProgress('complete', file, timing.status);
      else writeTestProgress('complete', file, timing.status, progress);
    }
    if (timing.status !== 'PASS') {
      failed += 1;
      failedFiles.push(relative);
      if (result.error) console.error(`ERROR in ${relative}: ${result.error.message}`);
      for (const error of validateAssertionSummary(timing.assertions, relative)) {
        console.error(`ASSERTION EVIDENCE: ${error}`);
      }
    }
  }
  return {
    failed,
    failedFiles,
    total: files.length,
    durationMs: elapsedMilliseconds(startedAt),
    fileTimings,
    jobTimings: [{ worker_index: 0, duration_ms: Math.round(elapsedMilliseconds(startedAt)), files: fileTimings }],
  };
}

function parseWorkerSummary(output, fallbackTotal) {
  const match = output.match(/(PASS|FAIL):\s+(\d+)\/(\d+) test file\(s\) (?:passed|failed)/);
  if (!match) return { failed: fallbackTotal, total: fallbackTotal };
  return {
    failed: match[1] === 'FAIL' ? Number(match[2]) : 0,
    total: Number(match[3]),
  };
}

function parseTimingPayload(output) {
  const lines = String(output).split('\n');
  const line = lines.find((entry) => entry.startsWith('DHPK_TEST_TIMING_PAYLOAD='));
  if (!line) return null;
  try {
    return JSON.parse(line.slice('DHPK_TEST_TIMING_PAYLOAD='.length));
  } catch (_error) {
    return null;
  }
}

function runWorker(files, workerIndex, workerCount, env, progress) {
  return new Promise((resolve) => {
    const timingRequested = Boolean(env.DHPK_TEST_TIMING_FILE);
    const progressEnabled = env.DHPK_TEST_PROGRESS === '1';
    const childEnv = {
      ...env,
      DHPK_TEST_JOBS: '1',
      DHPK_HOOK_BATCH_JOBS: hookBatchJobsFor(
        typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length,
        workerCount,
        env,
      ),
      ...(timingRequested ? { DHPK_TEST_TIMING_CHILD: '1' } : {}),
    };
    const startedAt = process.hrtime.bigint();
    const child = spawn(process.execPath, [__filename, '--worker', ...files], {
      cwd: process.cwd(),
      env: childEnv,
      stdio: progressEnabled ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({
        workerIndex,
        workerCount,
        files,
        stdout,
        stderr,
        durationMs: elapsedMilliseconds(startedAt),
        timing: timingRequested ? parseTimingPayload(stdout) : null,
        ...result,
      });
    };
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    if (progressEnabled) {
      child.on('message', (message) => {
        if (!message || message.type !== 'dhpk-test-progress'
          || !['start', 'complete'].includes(message.event)
          || typeof message.file !== 'string'
          || path.basename(message.file) !== message.file
          || !message.file.endsWith('.test.js')) return;
        if (message.event === 'start') {
          writeTestProgress('start', message.file, undefined, progress);
          return;
        }
        writeTestProgress('complete', message.file, message.status, progress);
      });
    }
    child.once('error', (error) => finish({ status: null, error }));
    child.once('close', (status, signal) => finish({ status, signal }));
  });
}

function workerFileTimings(result) {
  return result.timing && Array.isArray(result.timing.file_timings)
    ? result.timing.file_timings
    : result.files.map((file) => ({
      file: relativeTestFile(file),
      duration_ms: null,
      status: result.status === 0 ? 'PASS' : 'FAIL',
      assertions: { status: 'UNAVAILABLE', total: null, passed: null, failed: null, skipped: null },
    }));
}

function workerDurationMs(result) {
  return Math.round(result.timing && Number.isFinite(result.timing.duration_ms)
    ? result.timing.duration_ms
    : result.durationMs);
}

function workerPassStatus(result) {
  return result.status === 0 && !result.error ? 'PASS' : 'FAIL';
}

function writeWorkerOutput(result) {
  const visibleStdout = result.stdout
    ? result.stdout.replace(/^DHPK_TEST_TIMING_PAYLOAD=.*\n?/m, '')
    : '';
  if (visibleStdout) process.stdout.write(visibleStdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

function accumulateWorkerSummary(result, totals, failureLabel) {
  const summary = parseWorkerSummary(
    `${result.stdout}\n${result.stderr}`,
    result.files.length
  );
  totals.failed += summary.failed;
  totals.total += summary.total;
  if (summary.failed > 0) {
    const names = parseFailedFileNames(`${result.stdout}\n${result.stderr}`);
    totals.failedFiles.push(...(names.length ? names : [failureLabel]));
  }
}

async function runParallel(files, jobs, env) {
  if (files.length === 0) {
    return { failed: 0, failedFiles: [], total: 0, durationMs: 0, fileTimings: [], jobTimings: [] };
  }
  const startedAt = process.hrtime.bigint();
  const workerCount = Math.min(jobs, files.length);
  const { lane, pooled } = splitHookBatchLane(files, workerCount);
  const scheduleFiles = lane.length > 0 ? pooled : files;
  const progress = { completed: 0, total: files.length };
  let laneResult = null;
  if (lane.length > 0) {
    laneResult = await runWorker(lane, 0, 1, env, progress);
  }
  const results = await Promise.all(
    partitionFiles(scheduleFiles, workerCount).map((bucket, index) => runWorker(bucket, index, workerCount, env, progress))
  );
  const totals = { failed: 0, total: 0, failedFiles: [] };
  const fileTimings = [];
  const jobTimings = [];
  let laneWorkerFiles = [];
  let laneDurationMs = 0;
  let laneStatus = 'PASS';
  if (laneResult) {
    console.log('\n# hook batch lane');
    writeWorkerOutput(laneResult);
    accumulateWorkerSummary(laneResult, totals, 'hook batch lane (no file summary)');
    laneWorkerFiles = workerFileTimings(laneResult);
    laneDurationMs = workerDurationMs(laneResult);
    laneStatus = workerPassStatus(laneResult);
    fileTimings.push(...laneWorkerFiles);
    if (laneResult.error) {
      console.error(`ERROR in hook batch lane: ${laneResult.error.message}`);
    }
  }
  for (const result of results.sort((left, right) => left.workerIndex - right.workerIndex)) {
    console.log(`\n# worker ${result.workerIndex + 1}/${result.workerCount}`);
    writeWorkerOutput(result);
    accumulateWorkerSummary(result, totals, `worker ${result.workerIndex + 1} (no file summary)`);
    const poolWorkerFiles = workerFileTimings(result);
    fileTimings.push(...poolWorkerFiles);
    const poolStatus = workerPassStatus(result);
    const mergedFiles = result.workerIndex === 0 && laneResult
      ? [...laneWorkerFiles, ...poolWorkerFiles]
      : poolWorkerFiles;
    const mergedDuration = result.workerIndex === 0 && laneResult
      ? laneDurationMs + workerDurationMs(result)
      : workerDurationMs(result);
    const mergedStatus = result.workerIndex === 0 && laneResult
      ? (laneStatus === 'PASS' && poolStatus === 'PASS' ? 'PASS' : 'FAIL')
      : poolStatus;
    jobTimings.push({
      worker_index: result.workerIndex,
      duration_ms: mergedDuration,
      status: mergedStatus,
      files: mergedFiles,
    });
    if (result.error) {
      console.error(`ERROR in worker ${result.workerIndex + 1}: ${result.error.message}`);
    }
  }
  return {
    failed: totals.failed,
    failedFiles: totals.failedFiles,
    total: totals.total,
    durationMs: elapsedMilliseconds(startedAt),
    fileTimings,
    jobTimings,
  };
}

function summarizeSuite(fileTimings, predicate = () => true) {
  const files = fileTimings.filter(predicate);
  const observed = files.map((file) => file.assertions).filter((assertions) => assertions && assertions.status === 'OBSERVED');
  const skipObserved = observed.some((assertions) => assertions.skipped != null);
  return {
    status: observed.length === files.length && skipObserved ? 'OBSERVED' : 'PARTIAL',
    files: files.length,
    assertions: {
      total: observed.every((assertions) => assertions.total != null) ? observed.reduce((sum, assertions) => sum + assertions.total, 0) : null,
      passed: observed.every((assertions) => assertions.passed != null) ? observed.reduce((sum, assertions) => sum + assertions.passed, 0) : null,
      failed: observed.every((assertions) => assertions.failed != null) ? observed.reduce((sum, assertions) => sum + assertions.failed, 0) : null,
      skipped: skipObserved ? observed.reduce((sum, assertions) => sum + (assertions.skipped || 0), 0) : null,
    },
  };
}

function isSmokeFile(file) {
  return /(?:^|[-_.])smoke(?:[-_.]|$)/i.test(path.basename(file.file || ''));
}

function createTimingReport({ options, result, durationMs, sourceEnv, notRunFiles = [], prebuild = null }) {
  return {
    schema: 'dhpk.test-timing.v1',
    generated_at: new Date().toISOString(),
    source_commit: sourceEnv.DHPK_TEST_SOURCE_COMMIT || null,
    ci: {
      run_id: sourceEnv.DHPK_TEST_RUN_ID || null,
      run_attempt: sourceEnv.DHPK_TEST_RUN_ATTEMPT || null,
      event: sourceEnv.DHPK_TEST_EVENT || null,
      ref: sourceEnv.DHPK_TEST_REF || null,
      head_sha: sourceEnv.DHPK_TEST_HEAD_SHA || null,
      base_ref: sourceEnv.DHPK_TEST_BASE_REF || null,
      base_sha: sourceEnv.DHPK_TEST_BASE_SHA || null,
    },
    runner: {
      command: 'node tests/run-all.js',
      node: process.version,
      platform: process.platform,
      jobs: options.jobs,
      mode: options.worker ? 'worker' : options.jobs === 1 ? 'sequential' : 'parallel',
      shard_index: options.shardIndex,
      shard_count: options.shardCount,
    },
    duration_ms: Math.round(durationMs),
    totals: { files: result.total, failed: result.failed },
    suites: {
      smoke: summarizeSuite(result.fileTimings || [], isSmokeFile),
      full_suite: summarizeSuite(result.fileTimings || []),
    },
    files: result.fileTimings || [],
    jobs: result.jobTimings || [],
    ...(notRunFiles.length > 0 ? {
      precondition_skipped: {
        reason: 'dirty-working-tree',
        dirty_paths: prebuild && Array.isArray(prebuild.dirtyPaths) ? prebuild.dirtyPaths : [],
        skipped_surfaces: prebuild && Array.isArray(prebuild.skippedSurfaces) ? prebuild.skippedSurfaces : [],
        files: notRunFiles.map((file) => relativeTestFile(file)),
      },
    } : {}),
  };
}

function writeTimingReport(file, report) {
  const target = path.resolve(process.cwd(), file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
}

const EMPTY_PREBUILD = Object.freeze({
  dirty: false,
  dirtyPaths: Object.freeze([]),
  skippedSurfaces: Object.freeze([]),
});

function loadOnDemandPrebuild() {
  const prebuild = path.join(__dirname, '_lib', 'on-demand-prebuild.js');
  return fs.existsSync(prebuild) ? require(prebuild) : null;
}

// The prebuild lives in tests/_lib/on-demand-prebuild.js. Fixture trees that
// copy only this runner have no sibling _lib and skip the prebuild.
function ensureOnDemandPackages(root, env, options) {
  const helper = loadOnDemandPrebuild();
  if (!helper) return EMPTY_PREBUILD;
  return helper.ensureOnDemandPackages(root, stripGitEnv(env), options);
}

// Same fixture-tree rule: skip when tests/_lib/hook-bytecode.js is absent.
function ensureHookBytecode(root, env) {
  const precompile = path.join(__dirname, '_lib', 'hook-bytecode.js');
  if (!fs.existsSync(precompile)) return;
  require(precompile).ensureHookBytecode(root, env);
}

async function main(argv = process.argv.slice(2), sourceEnv = process.env) {
  const options = parseOptions(argv, sourceEnv);
  const root = path.resolve(TESTS_DIR, '..');
  const selectedFiles = selectTestFiles(options);
  const markdownlintErrors = markdownlintPreflightErrors(selectedFiles, root);
  if (markdownlintErrors.length > 0) {
    for (const error of markdownlintErrors) console.error(`run-all markdownlint preflight: ${error}`);
    return 1;
  }

  const holdsCheckoutLock = !options.worker && options.files.length === 0;
  const cleanupLock = holdsCheckoutLock
    ? registerLockCleanup(acquireTestRunLock(root))
    : () => {};
  let ownedTmpRoot = null;
  try {
    const env = prepareEnv(sourceEnv);
    const timeoutMs = readTimeoutMs(env);
    if (!options.worker) sweepStaleScratch(root);
    const prebuild = (!options.worker && options.files.length === 0)
      ? ensureOnDemandPackages(root, env)
      : EMPTY_PREBUILD;
    if (!options.worker) ensureHookBytecode(root, env);
    if (!env.DHPK_TEST_TMP_ROOT) {
      ownedTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-test-run-'));
      env.DHPK_TEST_TMP_ROOT = ownedTmpRoot;
      // An interrupted run must not strand the root either.
      process.once('exit', () => fs.rmSync(ownedTmpRoot, { recursive: true, force: true }));
    }
    return await runSelected(options, env, sourceEnv, timeoutMs, prebuild, selectedFiles);
  } finally {
    cleanupLock();
    if (ownedTmpRoot) fs.rmSync(ownedTmpRoot, { recursive: true, force: true });
  }
}

function selectTestFiles(options) {
  let files = options.files.length ? options.files.slice() : findTests(TESTS_DIR).sort();

  if (!options.files.length && options.shardCount > 1) {
    files = partitionFiles(files, options.shardCount)[options.shardIndex] || [];
  }
  return files;
}

function markdownlintPreflightErrors(files, root) {
  const markdownlintTests = new Set(MARKDOWNLINT_DEPENDENT_TESTS);
  const hasMarkdownlintDependentTest = files.some((file) => {
    const selectedPath = path.relative(TESTS_DIR, path.resolve(file));
    return markdownlintTests.has(selectedPath.split(path.sep).join('/'));
  });
  if (!hasMarkdownlintDependentTest) return [];

  try {
    const { checkMarkdownlintInstallation } = require('../scripts/ci/validate-markdown');
    const installation = checkMarkdownlintInstallation(root);
    return installation.status === 'PASS' ? [] : installation.errors;
  } catch (error) {
    return [error.message];
  }
}

// Only the top-level process reports the head (#1826). It is read before any test
// runs, so a head that moves mid-run (a rebase) still labels the log with the
// commit the run started on. The dirty state is read at that same point, so
// changes made during the run are not reflected. Fixture trees without the sibling _lib report none.
function readStartHeadLine(options, env) {
  const helper = options.worker ? null : loadOnDemandPrebuild();
  return helper ? helper.readHeadLine(path.resolve(TESTS_DIR, '..'), stripGitEnv(env)) : null;
}

async function runSelected(options, env, sourceEnv, timeoutMs, prebuild = EMPTY_PREBUILD, selectedFiles = selectTestFiles(options)) {
  const headLine = readStartHeadLine(options, env);
  let files = selectedFiles.slice();
  let notRunFiles = [];
  const prebuildHelper = loadOnDemandPrebuild();
  if (!options.worker && prebuild && Array.isArray(prebuild.skippedSurfaces) && prebuild.skippedSurfaces.length > 0
    && prebuildHelper && typeof prebuildHelper.partitionOnDemandDependentFiles === 'function') {
    const partitioned = prebuildHelper.partitionOnDemandDependentFiles(files, prebuild.skippedSurfaces);
    files = partitioned.runnable;
    notRunFiles = partitioned.skipped;
  }

  const result = options.worker || options.jobs === 1
    ? await runSequential(files, env, timeoutMs)
    : await runParallel(files, options.jobs, env);

  const timingFile = sourceEnv.DHPK_TEST_TIMING_FILE;
  if (timingFile && sourceEnv.DHPK_TEST_TIMING_CHILD === '1') {
    console.log(`DHPK_TEST_TIMING_PAYLOAD=${JSON.stringify({
      duration_ms: Math.round(result.durationMs),
      file_timings: result.fileTimings || [],
      job_timings: result.jobTimings || [],
    })}`);
  } else if (timingFile) {
    try {
      writeTimingReport(timingFile, createTimingReport({
        options,
        result,
        durationMs: result.durationMs,
        sourceEnv,
        notRunFiles,
        prebuild,
      }));
    } catch (error) {
      // Timing is diagnostic evidence. A broken artifact destination must not
      // replace the authoritative aggregate test result.
      console.error(`WARNING: unable to write test timing report: ${error.message}`);
    }
  }

  const notRunSummary = notRunFiles.length > 0 && prebuildHelper && typeof prebuildHelper.formatDirtyTreeSkipSummary === 'function'
    ? prebuildHelper.formatDirtyTreeSkipSummary(notRunFiles, prebuild, { relativeFile: relativeTestFile })
    : '';

  if (headLine) console.log(`\n${headLine}`);
  console.log('\n========================================');
  if (result.failed > 0) {
    console.error(formatFailSummary(result.failed, result.total, result.failedFiles || []));
    if (notRunSummary) console.log(notRunSummary);
    return 1;
  }
  if (notRunFiles.length > 0) {
    console.log(`PASS: ${result.total}/${result.total} executed test file(s) passed (0 failed; ${notRunFiles.length} NOT RUN due to dirty-tree precondition)`);
    if (notRunSummary) console.log(notRunSummary);
    return 0;
  }
  console.log(`PASS: ${result.total}/${result.total} test file(s) passed`);
  return 0;
}

if (require.main === module) {
  main().then((status) => process.exitCode = status).catch((error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}

module.exports = {
  assignShard,
  findTests,
  parseOptions,
  defaultJobs,
  hookBatchJobsFor,
  sweepStaleScratch,
  ensureOnDemandPackages,
  partitionFiles,
  fileTimeoutMs,
  createTimingReport,
  parseTimingPayload,
  formatFailSummary,
  leakPrefix,
  scanLeaks,
  formatLeakReport,
  beginFileTmpdir,
  endFileTmpdir,
};
