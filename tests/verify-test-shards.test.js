'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { verifyShardReports, main, parseArgs } = require('../scripts/ci/verify-test-shards');

const withTmp = (prefix, body) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return body(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
};
const put = (root, file, content) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
};

const SHARD_COUNT = 4;
const RUN_ID = '123';
const RUN_ATTEMPT = '1';
const CHECKOUT_SHA = '0123456789abcdef0123456789abcdef01234567';
const HEAD_SHA = '89abcdef0123456789abcdef0123456789abcdef';
const TREE_SHA = '5555555555555555555555555555555555555555';
const SHARD_FILES = [['alpha.test.js'], ['nested/beta.test.js'], ['gamma.test.js'], ['nested/delta.test.js']];
const WRONG_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const SHARD_DURATIONS = [900, 1700, 1100, 1200];
const FIXTURE_TABLE = { 'alpha.test.js': 100, 'gamma.test.js': 40, 'nested/beta.test.js': 0.1, 'nested/delta.test.js': 0.1 };

const FIXTURE_ALLOWLIST = { 'alpha.test.js': 'Issue #2106: fixture', 'gamma.test.js': 'Issue #2106: fixture' };

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-test-shards-'));
  const testsDir = path.join(root, 'tests');
  const directory = path.join(root, 'artifacts');
  fs.mkdirSync(directory, { recursive: true });
  for (const file of SHARD_FILES.flat()) put(testsDir, file, '// fixture test file\n');
  // Mirrors tests/run-all.js discovery: this nested test file is excluded.
  put(testsDir, '_lib/ignored.test.js', '// ignored\n');
  put(testsDir, 'notes.txt', 'not a test\n');
  put(testsDir, '_lib/test-durations.json', `${JSON.stringify(FIXTURE_TABLE)}\n`);
  put(testsDir, '_lib/slow-test-allowlist.json', `${JSON.stringify(FIXTURE_ALLOWLIST)}\n`);
  SHARD_FILES.forEach((files, shardIndex) => writeShardReport({ root, directory, shardIndex, files }));
  return { root, testsDir, directory };
}

function artifactPath(directory, shardIndex) {
  return path.join(directory, `dhpk-test-timing-${RUN_ID}-${RUN_ATTEMPT}-shard-${shardIndex}`, 'dhpk-test-timing.json');
}

function fileTiming(file, index) {
  return { file, duration_ms: 100 + index, status: 'PASS', assertions: { status: 'OBSERVED', total: 3, passed: 3, failed: 0, skipped: 0 } };
}

function createReport(shardIndex, files) {
  const fileTimings = files.map(fileTiming);
  return {
    schema: 'dhpk.test-timing.v1',
    generated_at: '2026-09-29T00:00:00.000Z',
    source_commit: CHECKOUT_SHA,
    source_tree: TREE_SHA,
    ci: { run_id: RUN_ID, run_attempt: RUN_ATTEMPT, head_sha: HEAD_SHA },
    runner: {
      command: 'node tests/run-all.js', node: 'v24.21.0', platform: 'linux', jobs: 4, mode: 'parallel', shard_index: shardIndex,
      shard_count: SHARD_COUNT,
    },
    duration_ms: SHARD_DURATIONS[shardIndex] || 1300,
    totals: { files: files.length, failed: 0 },
    suites: {
      smoke: { status: 'OBSERVED', files: 0, assertions: { total: 0, passed: 0, failed: 0, skipped: 0 } },
      full_suite: { status: 'OBSERVED', files: files.length, assertions: { total: files.length * 3, passed: files.length * 3, failed: 0, skipped: 0 } },
    },
    files: fileTimings,
    jobs: [{ worker_index: 0, duration_ms: 100, status: 'PASS', files: fileTimings }],
  };
}

function writeShardReport({ directory, shardIndex, files, report }) {
  const target = artifactPath(directory, shardIndex);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(report || createReport(shardIndex, files), null, 2));
  return target;
}

function readShardReport(directory, shardIndex) {
  return JSON.parse(fs.readFileSync(artifactPath(directory, shardIndex), 'utf8'));
}

function writeChangedReport(directory, shardIndex, change) {
  const report = readShardReport(directory, shardIndex);
  change(report);
  fs.writeFileSync(artifactPath(directory, shardIndex), JSON.stringify(report, null, 2));
}

function syncReportFileAggregates(report) {
  const files = report.files;
  const assertions = files.reduce((summary, file) => {
    summary.total += file.assertions.total;
    summary.passed += file.assertions.passed;
    summary.failed += file.assertions.failed;
    summary.skipped += file.assertions.skipped;
    return summary;
  }, { total: 0, passed: 0, failed: 0, skipped: 0 });
  report.totals.files = files.length;
  report.totals.failed = files.filter((file) => file.status === 'FAIL').length;
  report.suites.full_suite.files = files.length;
  report.suites.full_suite.assertions = assertions;
  report.jobs = report.jobs.map((job) => ({
    ...job,
    duration_ms: files.reduce((sum, file) => sum + file.duration_ms, 0),
    status: report.totals.failed === 0 ? 'PASS' : 'FAIL',
    files: files.map((file) => ({ ...file, assertions: { ...file.assertions } })),
  }));
}

function verify({ root, directory, overrides = {} }) {
  return verifyShardReports({
    root, directory, shardCount: SHARD_COUNT, runId: RUN_ID, runAttempt: RUN_ATTEMPT, checkoutSha: CHECKOUT_SHA, headSha: HEAD_SHA, ...overrides,
  });
}

function setShardDurations(directory, durations) {
  durations.forEach((durationMs, shardIndex) => {
    writeChangedReport(directory, shardIndex, (report) => { report.duration_ms = durationMs; });
  });
}

function writePlan(root, files) {
  const file = path.join(root, 'ci-plan.json');
  fs.writeFileSync(file, JSON.stringify({
    schema: 'dhpk.ci-plan.v2', mode: 'full', reason: 'fixture', files, requiredJobs: [], skippedJobs: [], testFiles: [], shardCount: SHARD_COUNT,
    identities: { baseSha: CHECKOUT_SHA, headSha: HEAD_SHA, checkoutSha: CHECKOUT_SHA, baseRef: 'develop' },
  }));
  return file;
}

// The pull request mode reads a plan; `planPath` null leaves the option out.
function runMainSummary({ root, directory, identity = ['--head-sha', HEAD_SHA], shardCount = SHARD_COUNT, changed = [], planPath }) {
  const plan = planPath === undefined && identity[0] === '--head-sha' ? writePlan(root, changed) : planPath;
  const summaryPath = path.join(root, 'summary.md');
  const previousDirectory = process.cwd();
  try {
    process.chdir(root);
    const exitCode = main([
      '--directory', directory,
      '--count', String(shardCount),
      '--run-id', RUN_ID,
      '--run-attempt', RUN_ATTEMPT,
      '--checkout-sha', CHECKOUT_SHA,
      '--tree', TREE_SHA,
      ...identity,
      ...(plan ? ['--plan', plan] : []),
      '--summary', summaryPath,
    ]);
    return { exitCode, summary: fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, 'utf8') : '' };
  } finally {
    process.chdir(previousDirectory);
  }
}

function runMainCapturingStderr(fixture) {
  const original = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk) => { stderr += chunk; return true; };
  try {
    return { ...runMainSummary(fixture), stderr };
  } finally {
    process.stderr.write = original;
  }
}

function setDurationOf(directory, shardIndex, durationMs) {
  writeChangedReport(directory, shardIndex, (report) => {
    report.files[0].duration_ms = durationMs;
    syncReportFileAggregates(report);
  });
}

const tablePath = (root) => path.join(root, 'tests', '_lib', 'test-durations.json');
const REGENERATE_PATTERN = /regenerate-test-durations\.js --run <run-id>/;

// Assert every listed property of `actual` against its expected value.
function fields(actual, expected) {
  for (const [key, value] of Object.entries(expected)) assert.deepStrictEqual(actual[key], value, key);
}

function assertRejected(result) {
  assert.strictEqual(result.ok, false);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, 'rejection must include an error');
}

function withFixture(callback) {
  const fixture = makeFixture();
  try {
    callback(fixture);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
}

const fixtureTest = (name, body) => test(name, () => withFixture(body));

function rejectChange(args, change) {
  writeChangedReport(args.directory, 0, change);
  assertRejected(verify(args));
}

function verifyAccepted(args) {
  const result = verify(args);
  assert.strictEqual(result.ok, true, (result.errors || []).join('\n'));
  return result;
}

fixtureTest('valid four-shard reports aggregate files, assertions, and parallel wall time', ({ root, directory }) => {
  const result = verifyAccepted({ root, directory });
  fields(result, { errors: [], durationMs: 1700, files: 4, assertions: { total: 12, passed: 12, failed: 0, skipped: 0 } });
});

const withoutHead = (directory) => SHARD_FILES.forEach((_, shardIndex) => writeChangedReport(directory, shardIndex, (report) => { report.ci.head_sha = null; }));
const RELEASE = { headSha: undefined, release: true };

fixtureTest('a report that records another tree, or none, fails when a tree is required', ({ root, directory }) => {
  verifyAccepted({ root, directory, overrides: { treeSha: TREE_SHA } });
  for (const change of [(report) => { report.source_tree = WRONG_SHA; }, (report) => { delete report.source_tree; }]) {
    writeChangedReport(directory, 2, change);
    const result = verify({ root, directory, overrides: { treeSha: TREE_SHA } });
    assertRejected(result);
    assert.ok(result.errors.some((error) => /shard 2 .*tree/.test(error)), result.errors.join('; '));
    writeChangedReport(directory, 2, (report) => { report.source_tree = TREE_SHA; });
  }
});

fixtureTest('release mode needs no PR head, and refuses a report that names one', ({ root, directory }) => {
  withoutHead(directory);
  verifyAccepted({ root, directory, overrides: { ...RELEASE, treeSha: TREE_SHA } });
  assertRejected(verify({ root, directory, overrides: { headSha: undefined, treeSha: TREE_SHA } }));
  writeChangedReport(directory, 1, (report) => { report.ci.head_sha = HEAD_SHA; });
  assertRejected(verify({ root, directory, overrides: { ...RELEASE, treeSha: TREE_SHA } }));
});

fixtureTest('a slow file warns in release mode and fails without it', ({ root, directory }) => {
  setDurationOf(directory, 0, 150000);
  const strict = verify({ root, directory, overrides: { treeSha: TREE_SHA } });
  assertRejected(strict);
  assert.ok(strict.errors.some((error) => /alpha\.test\.js.*150\.0 s.*90 s/.test(error)), strict.errors.join('; '));
  withoutHead(directory);
  const result = verifyAccepted({ root, directory, overrides: { ...RELEASE, treeSha: TREE_SHA } });
  assert.ok(result.headroomWarnings.some((warning) => /alpha\.test\.js.*150\.0 s.*90 s/.test(warning)), result.headroomWarnings.join('; '));
});

fixtureTest('the command line refuses a missing tree and anything but exactly one of --head-sha and --release', () => {
  const base = ['--directory', 'd', '--count', '4', '--run-id', RUN_ID, '--run-attempt', RUN_ATTEMPT, '--checkout-sha', CHECKOUT_SHA];
  assert.strictEqual(parseArgs([...base, '--tree', TREE_SHA, '--release']).release, true);
  assert.strictEqual(parseArgs([...base, '--tree', TREE_SHA, '--head-sha', HEAD_SHA]).headSha, HEAD_SHA);
  assert.throws(() => parseArgs([...base, '--head-sha', HEAD_SHA]), /--tree is required/);
  assert.throws(() => parseArgs([...base, '--tree', TREE_SHA]), /exactly one of --head-sha and --release/);
  assert.throws(() => parseArgs([...base, '--tree', TREE_SHA, '--release', '--head-sha', HEAD_SHA]), /exactly one of --head-sha and --release/);
});

fixtureTest('the command line turns duration-table problems into warnings in release mode only', ({ root, directory }) => {
  fs.writeFileSync(tablePath(root), JSON.stringify({ ...FIXTURE_TABLE, 'gamma.test.js': undefined }));
  setDurationOf(directory, 2, 31000);
  const strict = runMainCapturingStderr({ root, directory });
  assert.strictEqual(strict.exitCode, 1);
  assert.match(strict.stderr, /gamma\.test\.js/);
  withoutHead(directory);
  const release = runMainCapturingStderr({ root, directory, identity: ['--release'] });
  assert.strictEqual(release.exitCode, 0, release.stderr);
  assert.match(release.summary, /WARNING: .*gamma\.test\.js/);
});

fixtureTest('validated shard summary warns above a max/min ratio of 2.0 without failing verification', ({ root, directory }) => {
  setShardDurations(directory, [43.3, 86.7, 43.3, 43.3]);
  verifyAccepted({ root, directory });
  const { exitCode, summary } = runMainSummary({ root, directory });
  assert.strictEqual(exitCode, 0);
  assert.match(summary, /imbalance/i);
});

fixtureTest('validated shard summary does not warn when max/min ratio is exactly 2.0', ({ root, directory }) => {
  const durations = [43.3, 86.6, 43.3, 43.3];
  setShardDurations(directory, durations);
  assert.strictEqual(Math.max(...durations) / Math.min(...durations), 2.0);
  verifyAccepted({ root, directory });
  const { exitCode, summary } = runMainSummary({ root, directory });
  assert.strictEqual(exitCode, 0);
  assert.ok(!/imbalance/i.test(summary), 'a ratio equal to 2.0 must not warn');
});

fixtureTest('validated shard summary warns when a positive duration has a zero minimum', ({ root, directory }) => {
  setShardDurations(directory, [0, 10, 3, 4]);
  verifyAccepted({ root, directory });
  const { exitCode, summary } = runMainSummary({ root, directory });
  assert.strictEqual(exitCode, 0);
  assert.match(summary, /imbalance/i);
});

fixtureTest('a file over 30 s that is absent from the duration table fails shard verification', ({ root, directory }) => {
  fs.writeFileSync(tablePath(root), JSON.stringify({ ...FIXTURE_TABLE, 'gamma.test.js': undefined }));
  setDurationOf(directory, 2, 31000);
  const { exitCode, stderr } = runMainCapturingStderr({ root, directory });
  assert.strictEqual(exitCode, 1);
  assert.match(stderr, /gamma\.test\.js/);
  assert.match(stderr, REGENERATE_PATTERN);
});

fixtureTest('a file under the 10 s budget that is absent from the duration table passes', ({ root, directory }) => {
  fs.writeFileSync(tablePath(root), JSON.stringify({ ...FIXTURE_TABLE, 'gamma.test.js': undefined }));
  setDurationOf(directory, 2, 9000);
  assert.strictEqual(runMainCapturingStderr({ root, directory }).exitCode, 0);
});

fixtureTest('an absent 12 s file that is not allowlisted fails, and only warns with --release', ({ root, directory }) => {
  fs.writeFileSync(tablePath(root), JSON.stringify({ ...FIXTURE_TABLE, 'gamma.test.js': undefined }));
  fs.writeFileSync(path.join(root, 'tests', '_lib', 'slow-test-allowlist.json'), JSON.stringify({ 'alpha.test.js': 'Issue #2106: fixture' }));
  setDurationOf(directory, 2, 12000);
  const strict = runMainCapturingStderr({ root, directory });
  assert.strictEqual(strict.exitCode, 1);
  assert.match(strict.stderr, /gamma\.test\.js.*over the 10 s per-file budget/);
  assert.match(strict.stderr, /docs\/maintainer\/ci-test-selection\.md/);
  withoutHead(directory);
  const release = runMainCapturingStderr({ root, directory, identity: ['--release'] });
  assert.strictEqual(release.exitCode, 0, release.stderr);
  assert.match(release.summary, /WARNING: .*gamma\.test\.js.*over the 10 s per-file budget/);
});

fixtureTest('a file over 30 s that drifts beyond a factor of two warns without failing', ({ root, directory }) => {
  setDurationOf(directory, 2, 85000);
  const { exitCode, summary } = runMainCapturingStderr({ root, directory });
  assert.strictEqual(exitCode, 0);
  assert.match(summary, /WARNING: .*gamma\.test\.js.*records 40 s/);
  assert.match(summary, REGENERATE_PATTERN);
});

fixtureTest('a table entry for a test file that no longer exists fails shard verification', ({ root, directory }) => {
  fs.writeFileSync(tablePath(root), JSON.stringify({ ...FIXTURE_TABLE, 'gone.test.js': 5 }));
  const { exitCode, stderr } = runMainCapturingStderr({ root, directory });
  assert.strictEqual(exitCode, 1);
  assert.match(stderr, /gone\.test\.js/);
  assert.match(stderr, REGENERATE_PATTERN);
});

fixtureTest('a missing or malformed duration table fails shard verification', ({ root, directory }) => {
  for (const content of [null, '{oops', '{"alpha.test.js": 0}']) {
    if (content === null) fs.rmSync(tablePath(root)); else fs.writeFileSync(tablePath(root), content);
    const { exitCode, stderr } = runMainCapturingStderr({ root, directory });
    assert.strictEqual(exitCode, 1, String(content));
    assert.match(stderr, REGENERATE_PATTERN);
  }
});

// The limits are written out as numbers on purpose: they are what the failure message tells an author.
// A pull request fails when one file takes over 90 s; a shard over 150 s only warns.
function setFileDuration(directory, durationMs) {
  writeChangedReport(directory, 0, (report) => {
    report.files[0].duration_ms = durationMs;
    syncReportFileAggregates(report);
  });
}

fixtureTest('a file of exactly 90 s passes without a warning', ({ root, directory }) => {
  setFileDuration(directory, 90000);
  const result = verifyAccepted({ root, directory });
  assert.deepStrictEqual(result.headroomWarnings, []);
  const { exitCode, summary } = runMainSummary({ root, directory });
  assert.strictEqual(exitCode, 0);
  assert.ok(!/WARNING/.test(summary), summary);
});

fixtureTest('a file just over 90 s fails with its name, duration and the fix, and does not advise raising a timeout', ({ root, directory }) => {
  setFileDuration(directory, 90001);
  const result = verify({ root, directory });
  assertRejected(result);
  assert.strictEqual(result.errors.length, 1, result.errors.join('\n'));
  assert.match(result.errors[0], /alpha\.test\.js took 90\.0 s, over the 90 s limit for one test file/);
  assert.match(result.errors[0], /split the file or make its cases cheaper/);
  assert.doesNotMatch(result.errors[0], /TIMEOUT_HINTS|Raise|75%/);
  const { exitCode, stderr } = runMainCapturingStderr({ root, directory });
  assert.strictEqual(exitCode, 1);
  assert.match(stderr, /alpha\.test\.js took 90\.0 s/);
});

fixtureTest('a file under 90 s that used to pass the 75% rule no longer warns about headroom', ({ root, directory }) => {
  setFileDuration(directory, 80000);
  verifyAccepted({ root, directory });
  const { exitCode, summary } = runMainSummary({ root, directory });
  assert.strictEqual(exitCode, 0);
  assert.ok(!/headroom|per-file timeout/i.test(summary), summary);
});

fixtureTest('a negative, non-numeric or missing file duration fails verification', ({ root, directory }) => {
  for (const value of [-1, 'fast', null]) {
    rejectChange({ root, directory }, (report) => { report.files[0].duration_ms = value; });
    writeChangedReport(directory, 0, (report) => { report.files[0].duration_ms = 100; });
  }
});

fixtureTest('a shard of exactly 150 s passes without a warning', ({ root, directory }) => {
  setShardDurations(directory, [100000, 150000, 100000, 100000]);
  verifyAccepted({ root, directory });
  const { exitCode, summary } = runMainSummary({ root, directory });
  assert.strictEqual(exitCode, 0);
  assert.ok(!/WARNING/.test(summary), summary);
});

fixtureTest('a shard just over 150 s warns in the summary and does not fail the run', ({ root, directory }) => {
  setShardDurations(directory, [100000, 150001, 100000, 100000]);
  verifyAccepted({ root, directory });
  const { exitCode, summary } = runMainSummary({ root, directory });
  assert.strictEqual(exitCode, 0);
  assert.match(summary, /WARNING: shard 1 took 150\.0 s, over the 150 s shard budget/);
  assert.strictEqual(summary.split('\n').filter((line) => line.startsWith('WARNING')).length, 1, summary);
});

const RUN_49694571727 = require('./fixtures/ci-timing-run-49694571727.json');
const RUN_49742238595 = require('./fixtures/ci-timing-run-49742238595.json');

// shards: [{ duration_ms, files: { name: ms } }]. table: an object, a raw string, or null for no table file.
function withShards(shards, table, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-test-shards-run-'));
  try {
    const directory = path.join(root, 'artifacts');
    if (table !== null) put(root, 'tests/_lib/test-durations.json', typeof table === 'string' ? table : JSON.stringify(table));
    shards.forEach((shard, shardIndex) => {
      const files = Object.keys(shard.files);
      files.forEach((file) => put(path.join(root, 'tests'), file, '// fixture test file\n'));
      const report = createReport(shardIndex, files);
      report.runner.shard_count = shards.length;
      report.duration_ms = shard.duration_ms || 1000;
      report.files.forEach((entry) => { entry.duration_ms = shard.files[entry.file]; });
      syncReportFileAggregates(report);
      const workers = Math.min(report.runner.jobs, files.length);
      report.jobs = Array.from({ length: workers }, (_, worker) => {
        const own = report.files.filter((_entry, index) => index % workers === worker);
        return { worker_index: worker, duration_ms: own.reduce((sum, entry) => sum + entry.duration_ms, 0), status: 'PASS', files: own };
      });
      writeShardReport({ directory, shardIndex, files, report });
    });
    return body({ root, directory, overrides: { shardCount: shards.length } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// The table records each file at its measured time, so no shard of this run is slow.
const usualAsMeasured = (shards) => Object.fromEntries(shards.flatMap((shard) => (
  Object.entries(shard.files).map(([file, ms]) => [file, ms / 1000])
)));
const withRunFixture = (body) => withShards(RUN_49694571727.shards, usualAsMeasured(RUN_49694571727.shards), body);

// The table values below belong to this test and do not follow the committed duration table.
const RUN_49742238595_TABLE = {
  'install-codex-adapter-journal.test.js': 24.6,
  'install-consumer-gitignore.test.js': 29.9,
  'codex-runtime-contract.test.js': 30,
  'dispatch-telemetry-report.test.js': 20,
  'hook-pipefail-sigpipe.test.js': 15,
  'dirty-tree-precondition.test.js': 10,
  'heredoc-data-message.test.js': 10,
  'test-value.test.js': 8,
  'maintainer-ci-watch.test.js': 6,
  'dhpk-cli.test.js': 5,
};

test('the stalled shard of run 49742238595 warns for its two slow files and fails for none', () => (
  withShards(RUN_49742238595.shards, RUN_49742238595_TABLE, ({ root, directory, overrides }) => {
    const result = verify({ root, directory, overrides });
    assert.strictEqual(result.ok, true, (result.errors || []).join('\n'));
    const warnings = result.headroomWarnings.filter((warning) => /over the 90 s limit/.test(warning));
    assert.strictEqual(warnings.length, 2, result.headroomWarnings.join('\n'));
    assert.match(warnings[0], /^install-codex-adapter-journal\.test\.js took 164\.2 s, over the 90 s limit.*shard 0.*2\.5 times/);
    assert.match(warnings[1], /^install-consumer-gitignore\.test\.js took 154\.2 s, over the 90 s limit.*shard 0.*2\.7 times/);
  })
));

const RUN_51081374833 = require('./fixtures/ci-timing-run-51081374833.json');

// The table values below belong to this test and do not follow the committed duration table.
const RUN_51081374833_TABLE = {
  'release-rehearsal-upgrade.test.js': 44.6,
  'maintainer-delivery-gate-generate.test.js': 7.5,
  'dhpk-install-status-agy-legacy-cursor-cache.test.js': 3.6,
  'dhpk-install-status-canonical-checkout.test.js': 2.1,
  'codex-native-probe-timeout.test.js': 1.4,
  'property-path.test.js': 1,
  'pre-route.test.js': 0.5,
  'runtime-config-csv.test.js': 0.2,
  'host-package-pipeline.test.js': 0.1,
  'pytest-marker-guidance.test.js': 0.1,
  'validate-plugin-root-resolution.test.js': 0.1,
  'dhpk-install-dry-run-parity.test.js': 31.4,
  'consumer-platform-probe.test.js': 11.6,
  'install-codex-project-metadata.test.js': 5.4,
  'cli-adapter-fixture.test.js': 2.7,
  'install-codex-skills-data-source.test.js': 2,
  'gen-cursor-sync.test.js': 0.6,
  'installer-modules.test.js': 0.4,
  'dhpk-install-codex-query-identity.test.js': 0.2,
  'cli-role-resolver.test.js': 0.1,
  'manual-procedure-drift.test.js': 0.1,
  'receipt-json-primitives.test.js': 0.1,
  'dhpk-distribution.test.js': 32.1,
  'credential-read-policy-exclusion-hints.test.js': 18.1,
  'precommit-runner.test.js': 4.7,
  'maintainer-journey-required.test.js': 2.7,
  'subagent-stop-verify.test.js': 1.6,
  'validate-agent-guidance.test.js': 0.9,
  'reachability-arms.test.js': 0.6,
  'agent-safety-policy.test.js': 0.1,
  'deploy-list-help.test.js': 0.1,
  'package-reduction.test.js': 0.1,
  'simplification-pass.test.js': 0.1,
  'install-cursor-adapter-journal.test.js': 23.9,
  'heredoc-data-message.test.js': 20.5,
  'install-codex-skills-uninstall.test.js': 10.2,
  'marketplace-host-catalog.test.js': 3.5,
  'library-doc-family-contract.test.js': 1.4,
  'validate-directory-plugin.test.js': 0.8,
  'cross-cli-parity.test.js': 0.3,
  'plugin-root.test.js': 0.3,
  'file-tree.test.js': 0.1,
  'portable-core-cursor-probe.test.js': 0.1,
  'sync-codex-supporting.test.js': 0.1,
};

const PARITY = 'dhpk-install-dry-run-parity.test.js';

// Run the command on fixture shards and keep what it prints. A file that the table records over
// the 10 s budget needs an allowlist entry.
function runCommand(shards, table, options = {}) {
  return withShards(shards, table, ({ root, directory }) => {
    put(root, 'tests/_lib/slow-test-allowlist.json', JSON.stringify(
      Object.fromEntries(Object.keys(table).filter((file) => table[file] > 10).map((file) => [file, 'Issue #2442: fixture'])),
    ));
    if (options.identity && options.identity[0] === '--release') {
      shards.forEach((_, shardIndex) => writeChangedReport(directory, shardIndex, (report) => { report.ci.head_sha = null; }));
    }
    const original = process.stdout.write;
    let stdout = '';
    process.stdout.write = (chunk) => { stdout += chunk; return true; };
    try {
      const result = runMainCapturingStderr({ root, directory, shardCount: shards.length, ...options });
      return { ...result, annotations: stdout.split('\n').filter((line) => line.startsWith('::')) };
    } finally {
      process.stdout.write = original;
    }
  });
}

test('a changed file over 90 s fails on a slow shard, and an unchanged one there only warns', () => {
  const { exitCode, stderr, annotations } = runCommand(RUN_51081374833.shards, RUN_51081374833_TABLE, { changed: [`tests/${PARITY}`] });
  assert.strictEqual(exitCode, 1);
  const failures = stderr.split('\n').filter(Boolean);
  assert.strictEqual(failures.length, 1, stderr);
  assert.match(failures[0], /dhpk-install-dry-run-parity\.test\.js took 100\.6 s, over the 90 s limit.*part of the change/);
  assert.strictEqual(failures[0], `FAIL: ${PARITY} took 100.6 s, over the 90 s limit for one test file, and the file is part of the change; shard 0 was slow (its other files took 1.9 times their usual time), so rerun all jobs if the file is usually far below the limit, and split it otherwise.`);
  assert.strictEqual(annotations.length, 1, annotations.join('\n'));
  assert.match(annotations[0], /^::warning::release-rehearsal-upgrade\.test\.js took 99\.7 s.*2\.0 times/);
});

test('with no changed file the same run passes and prints one warning annotation for each slow file', () => {
  const { exitCode, stderr, summary, annotations } = runCommand(RUN_51081374833.shards, RUN_51081374833_TABLE);
  assert.strictEqual(exitCode, 0, stderr);
  assert.strictEqual(annotations.length, 2, annotations.join('\n'));
  assert.match(annotations[0], /^::warning::release-rehearsal-upgrade\.test\.js took 99\.7 s/);
  assert.match(annotations[1], /^::warning::dhpk-install-dry-run-parity\.test\.js took 100\.6 s.*1\.9 times/);
  assert.match(summary, new RegExp(`WARNING: ${PARITY.replace(/\./g, '\\.')} took 100\\.6 s`));
  assert.ok(!summary.includes('::warning'), summary);
});

test('the release mode takes no plan, never fails on the file limit and annotates each slow file', () => {
  const { exitCode, stderr, annotations } = runCommand(RUN_51081374833.shards, RUN_51081374833_TABLE, { identity: ['--release'] });
  assert.strictEqual(exitCode, 0, stderr);
  assert.strictEqual(annotations.length, 2, annotations.join('\n'));
  assert.throws(() => parseArgs(['--directory', 'd', '--count', '4', '--run-id', RUN_ID, '--run-attempt', RUN_ATTEMPT,
    '--checkout-sha', CHECKOUT_SHA, '--tree', TREE_SHA, '--release', '--plan', 'p']), /--plan .*--release/);
});

test('a percent sign or a line break in a file name is escaped in the annotation', () => {
  const name = 'a%b\r\n::error::x.test.js';
  const { exitCode, stderr, annotations } = runCommand(
    [{ files: { [name]: 100000, 'peer.test.js': 35000 } }],
    { [name]: 30, 'peer.test.js': 20 },
  );
  assert.strictEqual(exitCode, 0, stderr);
  assert.strictEqual(annotations.length, 1, annotations.join('\n'));
  assert.ok(annotations[0].startsWith('::warning::a%25b%0D%0A::error::x.test.js took 100.0 s'), annotations[0]);
});

fixtureTest('the pull request mode stops when the plan is missing or unusable', ({ root, directory }) => {
  assert.throws(() => runMainSummary({ root, directory, planPath: null }), /--plan is required/);
  const planPath = path.join(root, 'ci-plan.json');
  assert.throws(() => runMainSummary({ root, directory, planPath }), /CI plan .*ci-plan\.json/);
  fs.writeFileSync(planPath, '{not json');
  assert.throws(() => runMainSummary({ root, directory, planPath }), /CI plan .*ci-plan\.json/);
  const plan = JSON.parse(fs.readFileSync(writePlan(root, []), 'utf8'));
  for (const files of [undefined, 'alpha.test.js', [1]]) {
    fs.writeFileSync(planPath, JSON.stringify({ ...plan, files }));
    assert.throws(() => runMainSummary({ root, directory, planPath }), /CI plan .*ci-plan\.json/);
  }
  const script = path.join(__dirname, '..', 'scripts', 'ci', 'verify-test-shards.js');
  const child = spawnSync(process.execPath, [script, '--directory', directory, '--count', String(SHARD_COUNT), '--run-id', RUN_ID,
    '--run-attempt', RUN_ATTEMPT, '--checkout-sha', CHECKOUT_SHA, '--head-sha', HEAD_SHA, '--tree', TREE_SHA], { cwd: root, encoding: 'utf8' });
  assert.notStrictEqual(child.status, 0);
  assert.match(child.stderr, /--plan is required/);
});

const PAIR = { 'big.test.js': 100000, 'peer.test.js': 35000 };
const pairTable = (peerSeconds) => ({ 'big.test.js': 30, 'peer.test.js': peerSeconds });
const verifyPair = (table, shards = [{ files: PAIR }], extra = {}) => withShards(shards, table, ({ root, directory, overrides }) => (
  verify({ root, directory, overrides: { ...overrides, ...extra } })
));

test('a changed file on a shard that was not slow, or of unknown speed, is told to split', () => {
  for (const table of [pairTable(20.01), { 'big.test.js': 30 }]) {
    const result = verifyPair(table, undefined, { changedFiles: ['tests/big.test.js'] });
    assertRejected(result);
    assert.strictEqual(result.errors[0], 'big.test.js took 100.0 s, over the 90 s limit for one test file, and the file is part of the change; split the file or make its cases cheaper.');
  }
});

test('a line break in a file name does not start a new line on standard error', () => {
  const name = 'a\n::error::y.test.js';
  const { exitCode, stderr } = runCommand(
    [{ files: { [name]: 100000, 'peer.test.js': 35000 } }],
    { [name]: 30, 'peer.test.js': 35 },
    { changed: [`tests/${name}`] },
  );
  assert.strictEqual(exitCode, 1);
  const lines = stderr.split(/[\r\n]+/).filter(Boolean);
  assert.strictEqual(lines.length, 1, stderr);
  assert.ok(lines[0].startsWith('FAIL: a ::error::y.test.js took 100.0 s'), lines[0]);
});

fixtureTest('a plan whose diff was not available stops the pull request mode', ({ root, directory }) => {
  const planPath = writePlan(root, []);
  fs.writeFileSync(planPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(planPath, 'utf8')), diffError: 'git diff failed' }));
  assert.throws(() => runMainSummary({ root, directory, planPath }), /no list of changed files because the diff was not available.*rerun all jobs/);
});

test('a file over 90 s fails when its peers ran just under 1.75 times their usual time', () => {
  const result = verifyPair(pairTable(20.01));
  assertRejected(result);
  assert.match(result.errors[0], /^big\.test\.js took 100\.0 s, over the 90 s limit/);
});

test('a file over 90 s only warns when its peers ran exactly 1.75 times their usual time', () => {
  const result = verifyPair(pairTable(20));
  assert.strictEqual(result.ok, true, (result.errors || []).join('\n'));
  assert.strictEqual(result.headroomWarnings.length, 1, result.headroomWarnings.join('\n'));
  assert.match(result.headroomWarnings[0], /^big\.test\.js took 100\.0 s, over the 90 s limit.*shard 0.*1\.8 times/);
});

test('a file over 90 s fails when no peer has a table entry', () => {
  assertRejected(verifyPair({ 'big.test.js': 30 }));
});

test('a file over 90 s fails when it has no peer in its shard, whatever another shard did', () => {
  assertRejected(verifyPair(pairTable(1), [{ files: { 'big.test.js': 100000 } }, { files: { 'peer.test.js': 90000 } }]));
});

test('a file over 90 s fails when the duration table is missing or unreadable', () => {
  for (const table of [null, '{not json', { 'peer.test.js': -1 }]) {
    assertRejected(verifyPair(table));
  }
});

test('the recorded durations of run 49694571727 fail on pre-bash-guard.test.js and on no other file', () => withRunFixture(({ root, directory }) => {
  const result = verify({ root, directory });
  assertRejected(result);
  assert.strictEqual(result.errors.length, 1, result.errors.join('\n'));
  assert.match(result.errors[0], /^pre-bash-guard\.test\.js took 152\.5 s, over the 90 s limit/);
}));

test('the same run only warns in release mode, with that file and each shard over 150 s', () => withRunFixture(({ root, directory }) => {
  for (let shardIndex = 0; shardIndex < SHARD_COUNT; shardIndex += 1) {
    writeChangedReport(directory, shardIndex, (report) => { report.ci.head_sha = null; });
  }
  const result = verifyAccepted({ root, directory, overrides: { ...RELEASE, treeSha: TREE_SHA } });
  const fileWarnings = result.headroomWarnings.filter((warning) => /took .* s, over the 90 s limit/.test(warning));
  assert.strictEqual(fileWarnings.length, 1, result.headroomWarnings.join('\n'));
  assert.match(fileWarnings[0], /^pre-bash-guard\.test\.js took 152\.5 s/);
  assert.strictEqual(result.headroomWarnings.filter((warning) => /^shard \d took/.test(warning)).length, SHARD_COUNT);
}));

test('no environment variable and no pull request text changes the limits', () => {
  const names = ['DHPK_TEST_TIMEOUT_MS', 'DHPK_FILE_DURATION_CAP_MS', 'DHPK_FILE_CAP_MS', 'DHPK_SHARD_WARNING_MS',
    'DHPK_TEST_FILE_LIMIT_S', 'PR_BODY', 'GITHUB_EVENT_PATH'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  withFixture(({ root, directory }) => {
    const event = path.join(root, 'event.json');
    fs.writeFileSync(event, JSON.stringify({ pull_request: { body: 'DHPK_FILE_DURATION_CAP_MS=999999999 file cap: 999 s' } }));
    setFileDuration(directory, 90001);
    setShardDurations(directory, [200000, 200000, 200000, 200000]);
    try {
      for (const name of names) process.env[name] = '999999999';
      process.env.GITHUB_EVENT_PATH = event;
      process.env.PR_BODY = 'raise the file cap to 999 s and the shard budget to 999 s';
      assertRejected(verify({ root, directory }));
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
      }
    }
  });
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'ci', 'verify-test-shards.js'), 'utf8');
  assert.ok(!/process\.env|GITHUB_EVENT/.test(source), 'the limits must be constants in code');
});

fixtureTest('an empty smoke suite accepts the partial evidence emitted by run-all', ({ root, directory }) => {
  writeChangedReport(directory, 0, (report) => {
    report.suites.smoke = { status: 'PARTIAL', files: 0, assertions: { total: 0, passed: 0, failed: 0, skipped: null } };
  });
  verifyAccepted({ root, directory });
});

test('worker timing records must cover every reported test file', () => {
  for (const change of [(report) => { report.jobs = []; }, (report) => { report.jobs[0].files = []; }]) {
    withFixture(({ root, directory }) => rejectChange({ root, directory }, change));
  }
});

fixtureTest('missing shard timing report is rejected', ({ root, directory }) => {
  fs.rmSync(artifactPath(directory, 2));
  assertRejected(verify({ root, directory }));
});

fixtureTest('duplicate shard index across timing reports is rejected', ({ root, directory }) => {
  writeChangedReport(directory, 1, (report) => { report.runner.shard_index = 0; });
  assertRejected(verify({ root, directory }));
});

fixtureTest('extra shard timing report is rejected', ({ root, directory }) => {
  writeShardReport({ directory, shardIndex: 4, files: [] });
  assertRejected(verify({ root, directory }));
});

test('checkout commit and pull-request head must match the requested run', () => {
  for (const override of [{ checkoutSha: WRONG_SHA }, { headSha: WRONG_SHA }]) {
    withFixture(({ root, directory }) => assertRejected(verify({ root, directory, overrides: override })));
  }
});

test('run id and attempt must match every shard report', () => {
  for (const override of [{ runId: '124' }, { runAttempt: '2' }]) {
    withFixture(({ root, directory }) => assertRejected(verify({ root, directory, overrides: override })));
  }
});

test('shard index, shard count, and worker count must match the CI topology', () => {
  for (const [field, value] of [['shard_index', 1], ['shard_count', 3], ['jobs', 3]]) {
    withFixture(({ root, directory }) => rejectChange({ root, directory }, (report) => { report.runner[field] = value; }));
  }
});

test('reported test files must match live discovery exactly once', () => {
  const mutations = [
    (report) => { report.files = []; },
    (report) => { report.files.push({ ...report.files[0], assertions: { ...report.files[0].assertions } }); },
    (report) => { report.files[0].file = 'unlisted.test.js'; },
  ];
  for (const mutate of mutations) {
    withFixture(({ root, directory }) => rejectChange({ root, directory }, (report) => { mutate(report); syncReportFileAggregates(report); }));
  }
});

fixtureTest('a newly discovered test without a shard result is rejected', ({ root, testsDir, directory }) => {
  fs.writeFileSync(path.join(testsDir, 'newly-added.test.js'), '// newly discovered\n');
  assertRejected(verify({ root, directory }));
});

fixtureTest('a failed test-file status is rejected', ({ root, directory }) => {
  rejectChange({ root, directory }, (report) => { report.files[0].status = 'FAIL'; syncReportFileAggregates(report); });
});

fixtureTest('failed test assertions are rejected even when the file status says pass', ({ root, directory }) => {
  rejectChange({ root, directory }, (report) => {
    report.files[0].assertions.passed = 2;
    report.files[0].assertions.failed = 1;
    syncReportFileAggregates(report);
  });
});

fixtureTest('missing shard duration is rejected as absent timing evidence', ({ root, directory }) => {
  rejectChange({ root, directory }, (report) => { delete report.duration_ms; });
});

fixtureTest('missing per-file duration is rejected as incomplete timing evidence', ({ root, directory }) => {
  rejectChange({ root, directory }, (report) => { delete report.files[0].duration_ms; });
});

fixtureTest('malformed shard timing JSON is rejected', ({ root, directory }) => {
  fs.writeFileSync(artifactPath(directory, 0), '{');
  assertRejected(verify({ root, directory }));
});

{
  // Collected cases from tests/run-all.test.js.
  // Contract coverage for the aggregate test runner's bounded scheduling.  The
  // runner must remain usable as a CLI while exposing deterministic planning
  // helpers so CI can prove that every test file is assigned exactly once.

  const { parseOptions, assignShard, findTests, fileTimeoutMs, createTimingReport, parseTimingPayload } = require('./run-all');

  function isolatedRunnerFixture(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-all-progress-'));
    const testsDir = path.join(root, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'run-all.js'), path.join(testsDir, 'run-all.js'));
    fs.cpSync(path.join(__dirname, '..', 'scripts', 'lib'), path.join(root, 'scripts', 'lib'), { recursive: true });
    const testFiles = Object.entries(files).map(([name, source]) => {
      const file = path.join(testsDir, name);
      fs.writeFileSync(file, source);
      return file;
    });
    return { root, testsDir, runner: path.join(testsDir, 'run-all.js'), testFiles };
  }

  const withRunner = (files, body) => {
    const fixture = isolatedRunnerFixture(files);
    try {
      return body(fixture);
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  };

  function isolatedRunnerEnv(overrides = {}) {
    const env = { ...process.env, DHPK_TEST_JOBS: '2' };
    for (const key of ['DHPK_TEST_PROGRESS', 'DHPK_TEST_TIMING_FILE', 'DHPK_TEST_TIMING_CHILD', 'DHPK_TEST_SHARD_INDEX', 'DHPK_TEST_SHARD_COUNT']) {
      delete env[key];
    }
    return { ...env, ...overrides };
  }

  function assertProgressTranscript(stderr, expectedStatuses) {
    const progressLines = stderr.split(/\r?\n/).filter((line) => line.startsWith('[test-progress]'));
    const startedFiles = [];
    const completedStatuses = {};
    let completed = 0;

    for (const line of progressLines) {
      const started = line.match(/^\[test-progress\] started ([^ ]+) \(completed (\d+)\/(\d+)\)$/);
      if (started) {
        assert.strictEqual(Number(started[2]), completed, line);
        assert.strictEqual(Number(started[3]), Object.keys(expectedStatuses).length, line);
        startedFiles.push(started[1]);
        continue;
      }

      const done = line.match(/^\[test-progress\] completed ([^ ]+) status=(PASS|FAIL) \(completed (\d+)\/(\d+)\)$/);
      assert.ok(done, `unexpected progress line: ${line}`);
      assert.strictEqual(Number(done[3]), completed + 1, line);
      assert.strictEqual(Number(done[4]), Object.keys(expectedStatuses).length, line);
      assert.strictEqual(done[2], expectedStatuses[done[1]], line);
      completedStatuses[done[1]] = done[2];
      completed += 1;
    }

    assert.deepStrictEqual(startedFiles.sort(), Object.keys(expectedStatuses).sort());
    assert.deepStrictEqual(
      Object.entries(completedStatuses).sort(([left], [right]) => left.localeCompare(right)),
      Object.entries(expectedStatuses).sort(([left], [right]) => left.localeCompare(right)),
    );
    assert.strictEqual(completed, Object.keys(expectedStatuses).length);
  }

  test('default options preserve the complete sequential runner contract', () => {
    assert.deepStrictEqual(parseOptions([], {}), {
      shardIndex: 0,
      shardCount: 1,
      jobs: Math.max(1, Math.min(typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length, 4)),
      worker: false,
      files: [],
    });
  });

  test('CLI options accept a bounded shard and worker-pool configuration', () => {
    assert.deepStrictEqual(parseOptions(['--shard-index', '2', '--shard-count', '4', '--jobs', '3']), { shardIndex: 2, shardCount: 4, jobs: 3, worker: false, files: [] });
    assert.strictEqual(parseOptions(['--shard-index', '0', '--shard-count', '4']).shardIndex, 0);
  });

  test('invalid shard and job values fail closed before scheduling', () => {
    for (const argv of [
      ['--shard-index', '-1', '--shard-count', '4'], ['--shard-index', '4', '--shard-count', '4'], ['--shard-index', '0', '--shard-count', '0'],
      ['--jobs', '0'], ['--jobs', '9'],
    ]) {
      assert.throws(() => parseOptions(argv), /invalid|must be|range/i, argv.join(' '));
    }
  });

  test('installer and harness-release files keep a longer timeout than the default 180s budget', () => {
    for (const [file, budget, expected] of [
      ['install-codex-skills', 180000, 180000], ['install-codex-skills-reconciliation', 180000, 300000], ['macos-installer-darwin', 180000, 240000],
      ['harness-facade-cli', 180000, 240000], ['alpha', 180000, 180000], ['install-codex-skills-reconciliation', 400000, 400000],
    ]) assert.strictEqual(fileTimeoutMs(`tests/${file}.test.js`, budget), expected);
  });

  test('shard assignment is deterministic and covers every shard', () => {
    const files = Array.from({ length: 20 }, (_, i) => `/repo/tests/${i}.test.js`);
    const assignments = files.map((file) => assignShard(file, 4));
    assert.deepStrictEqual(assignments, files.map((file) => assignShard(file, 4)));
    assert.deepStrictEqual([...new Set(assignments)].sort((a, b) => a - b), [0, 1, 2, 3]);
  });

  test('worker mode accepts an explicit file list without rediscovering the tree', () => {
    const parsed = parseOptions(['--worker', '/repo/tests/a.test.js', '/repo/tests/b.test.js']);
    assert.deepStrictEqual(parsed, { shardIndex: 0, shardCount: 1, jobs: 1, worker: true, files: ['/repo/tests/a.test.js', '/repo/tests/b.test.js'] });
    assert.throws(() => parseOptions(['--worker']), /requires at least one test file/i);
  });

  test('timing reports preserve per-file and worker evidence without changing scheduling options', () => {
    const report = createTimingReport({
      options: parseOptions(['--jobs', '2']),
      result: {
        failed: 1,
        total: 2,
        fileTimings: [
          { file: 'alpha.test.js', duration_ms: 12, status: 'PASS', assertions: { status: 'OBSERVED', total: 2, passed: 2, failed: 0, skipped: 0 } },
          { file: 'beta.test.js', duration_ms: 34, status: 'FAIL', assertions: { status: 'OBSERVED', total: 3, passed: 2, failed: 1, skipped: 0 } },
        ],
        jobTimings: [{ worker_index: 0, duration_ms: 35, files: [] }],
      },
      durationMs: 42,
      sourceEnv: { DHPK_TEST_SOURCE_COMMIT: 'abc123' },
    });

    fields(report, {
      schema: 'dhpk.test-timing.v1', source_commit: 'abc123',
      ci: { run_id: null, run_attempt: null, event: null, ref: null, head_sha: null, base_ref: null, base_sha: null },
    });
    assert.strictEqual(report.runner.jobs, 2);
    assert.strictEqual(report.totals.failed, 1);
    assert.deepStrictEqual(report.suites.full_suite.assertions, { total: 5, passed: 4, failed: 1, skipped: 0 });
    assert.strictEqual(report.suites.smoke.files, 0);
    assert.deepStrictEqual(report.files.map((entry) => entry.file), ['alpha.test.js', 'beta.test.js']);
    assert.strictEqual(report.jobs[0].duration_ms, 35);
  });

  test('timing reports record the tested tree, and null when the runner was not told one', () => {
    const base = { options: parseOptions(['--jobs', '2']), result: { failed: 0, total: 0, fileTimings: [], jobTimings: [] }, durationMs: 5 };
    const tree = 'b'.repeat(40);
    assert.strictEqual(createTimingReport({ ...base, sourceEnv: { DHPK_TEST_SOURCE_TREE: tree } }).source_tree, tree);
    assert.strictEqual(createTimingReport({ ...base, sourceEnv: {} }).source_tree, null);
  });

  test('timing reports preserve CI run identity without changing test scheduling', () => {
    const report = createTimingReport({
      options: parseOptions(['--jobs', '2']),
      result: { failed: 0, total: 0, fileTimings: [], jobTimings: [] },
      durationMs: 5,
      sourceEnv: {
        DHPK_TEST_SOURCE_COMMIT: 'head123', DHPK_TEST_RUN_ID: '99', DHPK_TEST_RUN_ATTEMPT: '3', DHPK_TEST_EVENT: 'pull_request',
        DHPK_TEST_REF: 'refs/pull/1/merge', DHPK_TEST_HEAD_SHA: 'head123', DHPK_TEST_BASE_REF: 'develop', DHPK_TEST_BASE_SHA: 'base456',
      },
    });
    fields(report, {
      ci: {
      run_id: '99', run_attempt: '3', event: 'pull_request', ref: 'refs/pull/1/merge', head_sha: 'head123', base_ref: 'develop', base_sha: 'base456',
    },
      suites: {
      smoke: { status: 'PARTIAL', files: 0, assertions: { total: 0, passed: 0, failed: 0, skipped: null } },
      full_suite: { status: 'PARTIAL', files: 0, assertions: { total: 0, passed: 0, failed: 0, skipped: null } },
    },
    });
  });

  test('timing report write failures do not replace the aggregate test result', () => {
    withTmp('dhpk-timing-directory-', (directory) => {
      const oneTestFile = path.join(directory, 'one-test.test.js');
      const tinytestPath = path.join(__dirname, '_lib', 'tinytest');
      fs.writeFileSync(oneTestFile, [
        "'use strict';",
        'const { test, run, assert } = require(' + JSON.stringify(tinytestPath) + ');',
        "test('external fixture registers one assertion through tinytest', () => {",
        '  assert.strictEqual(true, true);',
        '});',
        "run('external-one-test');",
        '',
      ].join('\n'));
      const childEnv = { ...process.env, DHPK_TEST_TIMING_FILE: directory, DHPK_TEST_JOBS: '1' };
      delete childEnv.DHPK_TEST_TIMING_CHILD;
      const result = spawnSync(process.execPath, [path.join(__dirname, 'run-all.js'), oneTestFile], {
        cwd: path.join(__dirname, '..'),
        env: childEnv,
        encoding: 'utf8',
    });
    assert.strictEqual(result.status, 0, result.stdout + '\n' + result.stderr);
    assert.match(result.stdout, /external-one-test: 1\/1 passed/);
    assert.match(result.stderr, /unable to write test timing report/i);
    assert.match(result.stdout, /PASS: 1\/1 test file/);
    });
  });

  for (const mode of ['selected', 'discovered']) {
    for (const jobs of [1, 2]) {
      for (const scenario of [
        { name: 'missing summary', output: 'ordinary output', exit: 0, succeeds: false, evidence: 'UNAVAILABLE', counts: [null, null, null] },
        { name: 'unparseable summary', output: 'fixture: unknown/unknown passed', exit: 0, succeeds: false, evidence: 'UNAVAILABLE', counts: [null, null, null] },
        { name: 'observed pass', output: 'fixture: 1/1 passed', exit: 0, succeeds: true, evidence: 'OBSERVED', counts: [1, 1, 0] },
        { name: 'observed zero assertions', output: 'fixture: 0/0 passed', exit: 0, succeeds: true, evidence: 'OBSERVED', counts: [0, 0, 0] },
        { name: 'failed assertions with zero exit', output: 'fixture: 1/2 passed', exit: 0, succeeds: false, evidence: 'OBSERVED', counts: [2, 1, 1] },
        { name: 'invalid assertion counts', output: 'fixture: 2/1 passed', exit: 0, succeeds: false, evidence: 'OBSERVED', counts: [1, 2, -1] },
        { name: 'failed process with passing assertions', output: 'fixture: 1/1 passed', exit: 7, succeeds: false, evidence: 'OBSERVED', counts: [1, 1, 0] },
      ]) {
        test(`${mode} runner with ${jobs} jobs enforces ${scenario.name} and preserves timing evidence`, () => {
          withTmp('dhpk-local-assertions-', (directory) => {
            const testsDir = path.join(directory, 'tests');
            fs.mkdirSync(testsDir);
            // Run the unchanged CLI in an isolated discovery tree, never the
            // repository's recursive suite from inside this suite.
            fs.copyFileSync(path.join(__dirname, 'run-all.js'), path.join(testsDir, 'run-all.js'));
            fs.cpSync(path.join(__dirname, '..', 'scripts', 'lib'), path.join(directory, 'scripts', 'lib'), { recursive: true });
            const fixture = path.join(testsDir, 'fixture.test.js');
            const companion = path.join(testsDir, 'companion.test.js');
            fs.writeFileSync(fixture, `console.log(${JSON.stringify(scenario.output)}); process.exitCode = ${scenario.exit};\n`);
            fs.writeFileSync(companion, "console.log('companion: 1/1 passed');\n");
            const timingFile = path.join(directory, 'timing.json');
            const childEnv = { ...process.env, DHPK_TEST_TIMING_FILE: timingFile, DHPK_TEST_JOBS: String(jobs) };
            delete childEnv.DHPK_TEST_TIMING_CHILD;
            delete childEnv.DHPK_TEST_SHARD_INDEX;
            delete childEnv.DHPK_TEST_SHARD_COUNT;
            const args = [path.join(testsDir, 'run-all.js')];
            if (mode === 'selected') args.push(fixture, companion);
            const result = spawnSync(process.execPath, args, { cwd: directory, env: childEnv, encoding: 'utf8', timeout: 30000 });
            const output = result.stdout + '\n' + result.stderr;
            assert.strictEqual(result.error, undefined, output);
            if (scenario.succeeds) assert.strictEqual(result.status, 0, output);
            else assert.notStrictEqual(result.status, 0, `runner accepted ${scenario.name}:\n${output}`);
            const report = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
            fields(report.totals, { files: 2, failed: scenario.succeeds ? 0 : 1 });
            assert.strictEqual(report.files.length, 2, 'retain every completed file, including failures');
            const timing = report.files.find((entry) => entry.file === 'fixture.test.js');
            assert.strictEqual(timing.status, scenario.succeeds ? 'PASS' : 'FAIL');
            assert.strictEqual(timing.assertions.status, scenario.evidence);
            assert.deepStrictEqual([timing.assertions.total, timing.assertions.passed, timing.assertions.failed], scenario.counts);
            assert(Number.isFinite(timing.duration_ms) && timing.duration_ms >= 0);
            if (!scenario.succeeds) assert.doesNotMatch(result.stdout, /PASS: 2\/2 test file/);
            if (!scenario.succeeds && scenario.exit === 0) assert.match(result.stderr, /ASSERTION EVIDENCE:/);
          });
        });
      }
    }
  }

  test('worker timing payloads are machine-readable and tolerate ordinary test output', () => {
    const payload = { duration_ms: 17, file_timings: [{ file: 'a.test.js', duration_ms: 17, status: 'PASS' }] };
    assert.deepStrictEqual(parseTimingPayload(`ordinary output\nDHPK_TEST_TIMING_PAYLOAD=${JSON.stringify(payload)}\n`), payload);
    assert.strictEqual(parseTimingPayload('ordinary output\n'), null);
    assert.strictEqual(parseTimingPayload('DHPK_TEST_TIMING_PAYLOAD={invalid}\n'), null);
  });

  test('progress is opt-in on stderr and preserves file outcomes across sequential and parallel jobs', () => {
    withRunner({
      'quick.test.js': "console.log('quick.test.js: 1/1 passed');\n",
      'fail.test.js': "console.log('fail.test.js: 0/1 passed');\nprocess.exitCode = 1;\n",
      'timeout.test.js': "console.log('timeout.test.js: 1/1 passed');\nsetInterval(() => {}, 1000);\n",
    }, (fixture) => {
      const args = [fixture.runner, ...fixture.testFiles];
      const expectedStatuses = { 'quick.test.js': 'PASS', 'fail.test.js': 'FAIL', 'timeout.test.js': 'FAIL' };
      const withoutProgress = (stderr) => stderr.split(/\r?\n/).filter((line) => !line.startsWith('[test-progress]')).join('\n');

      for (const jobs of [1, 2]) {
        // Allow for Node startup on slower hosts while the hanging fixture still times out.
        const baseline = spawnSync(process.execPath, args, {
          cwd: fixture.root,
          env: isolatedRunnerEnv({ DHPK_TEST_JOBS: String(jobs), DHPK_TEST_TIMEOUT_MS: '2000' }),
          encoding: 'utf8',
          timeout: 30000,
        });
        const progress = spawnSync(process.execPath, args, {
          cwd: fixture.root,
          env: isolatedRunnerEnv({ DHPK_TEST_JOBS: String(jobs), DHPK_TEST_TIMEOUT_MS: '2000', DHPK_TEST_PROGRESS: '1' }),
          encoding: 'utf8',
          timeout: 30000,
        });
        const baselineOutput = baseline.stdout + '\n' + baseline.stderr;
        const progressOutput = progress.stdout + '\n' + progress.stderr;

        assert.strictEqual(baseline.error, undefined, baselineOutput);
        assert.strictEqual(progress.error, undefined, progressOutput);
        assert.strictEqual(baseline.status, 1, baselineOutput);
        assert.strictEqual(progress.status, 1, progressOutput);
        assert.strictEqual(progress.stdout, baseline.stdout, `jobs=${jobs}: progress must preserve stdout`);
        assert.doesNotMatch(baseline.stderr, /\[test-progress\]/i);
        assert.doesNotMatch(progress.stdout, /\[test-progress\]/i);
        assert.strictEqual(withoutProgress(progress.stderr), withoutProgress(baseline.stderr));
        assert.match(progress.stdout, /quick\.test\.js: 1\/1 passed/);
        assert.match(progress.stdout, /fail\.test\.js: 0\/1 passed/);
        assert.match(progress.stdout, /timeout\.test\.js: 1\/1 passed/);
        assert.match(progress.stderr, /ASSERTION EVIDENCE: fail\.test\.js contains failed assertions\./);
        assert.match(progressOutput, /FAIL: 2\/3 test file\(s\) failed/);
        assertProgressTranscript(progress.stderr, expectedStatuses);
      }
    });
  });

  test('the final FAIL summary names every failed file in sequential and parallel runs', () => {
    withRunner({
      'alpha.test.js': "console.log('alpha.test.js: 1/1 passed');\n",
      'broken.test.js': "console.log('broken.test.js: 0/1 passed');\nprocess.exitCode = 1;\n",
      'crashed.test.js': "throw new Error('boom');\n",
    }, (fixture) => {
      for (const jobs of [1, 2]) {
        const result = spawnSync(process.execPath, [fixture.runner, ...fixture.testFiles], {
          cwd: fixture.root, env: isolatedRunnerEnv({ DHPK_TEST_JOBS: String(jobs) }), encoding: 'utf8', timeout: 30000,
        });
        const output = result.stdout + '\n' + result.stderr;
        assert.strictEqual(result.status, 1, output);
        const lastLine = result.stderr.trim().split('\n').pop();
        assert.match(lastLine, /^FAIL: 2\/3 test file\(s\) failed: /, `jobs=${jobs}: ${output}`);
        assert.match(lastLine, /\bbroken\.test\.js\b/, `jobs=${jobs}: ${lastLine}`);
        assert.match(lastLine, /\bcrashed\.test\.js\b/, `jobs=${jobs}: ${lastLine}`);
        assert.doesNotMatch(lastLine, /\balpha\.test\.js\b/, `jobs=${jobs}: ${lastLine}`);
      }
    });
  });

  test('the FAIL summary bounds a long failed-file list and reports the remainder', () => {
    const { formatFailSummary } = require('./run-all');
    const names = Array.from({ length: 12 }, (_value, index) => `f${index}.test.js`);
    assert.strictEqual(
      formatFailSummary(12, 40, names),
      'FAIL: 12/40 test file(s) failed: f0.test.js, f1.test.js, f2.test.js, f3.test.js, f4.test.js, '
        + 'f5.test.js, f6.test.js, f7.test.js, f8.test.js, f9.test.js (+2 more)'
    );
    assert.strictEqual(formatFailSummary(1, 3, []), 'FAIL: 1/3 test file(s) failed');
  });

  test('parallel completion progress waits for child results and failed workers remain failures', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-all-progress-held-'));
    const startedFile = path.join(root, 'slow-started');
    const releaseFile = path.join(root, 'slow-release');
    const slowSource = [
      "const fs = require('node:fs');", "console.log('slow.test.js: 1/1 passed');",
      'fs.writeFileSync(' + JSON.stringify(startedFile) + ", 'started');", 'const timer = setInterval(() => {',
      '  if (fs.existsSync(' + JSON.stringify(releaseFile) + ')) {', '    clearInterval(timer);', '    process.exitCode = 1;', '  }', '}, 10);', '',
    ].join('\n');
    const fixture = isolatedRunnerFixture({ 'quick.test.js': "console.log('quick: 1/1 passed');\n", 'slow.test.js': slowSource });
    let child;
    let closed = false;
    let stdout = '';
    let stderr = '';
    let result;
    let resolveEarlyCompletion;
    const earlyCompletionPromise = new Promise((resolve) => { resolveEarlyCompletion = resolve; });
    try {
      child = spawn(process.execPath, [fixture.runner, ...fixture.testFiles], {
        cwd: fixture.root,
        env: isolatedRunnerEnv({ DHPK_TEST_PROGRESS: '1' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finished = new Promise((resolve) => {
        child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
          const completionLine = stderr.split(/\r?\n/).find((line) => (/^\[test-progress\] completed quick\.test\.js status=PASS\b/.test(line)));
          if (completionLine && resolveEarlyCompletion) {
            resolveEarlyCompletion({ line: completionLine, beforeClose: !closed, stderrAtEvent: stderr });
            resolveEarlyCompletion = null;
          }
        });
        child.once('error', (error) => {
          closed = true;
          resolve({ error, status: null, stdout, stderr });
        });
        child.once('close', (status) => {
          closed = true;
          resolve({ status, stdout, stderr });
        });
      });
      let earlyTimeout;
      const earlyCompletion = await Promise.race([
        earlyCompletionPromise,
        new Promise((resolve) => { earlyTimeout = setTimeout(() => resolve(null), 5000); }),
      ]);
      clearTimeout(earlyTimeout);
      fs.writeFileSync(releaseFile, 'release');
      result = await finished;
      assert.ok(fs.existsSync(startedFile), 'the held test worker must start before the runner exits');
      assert.ok(earlyCompletion, 'a worker completion must be reported before the held worker is released');
      assert.strictEqual(earlyCompletion.beforeClose, true, 'progress must arrive before the aggregate runner closes');
      assert.match(stderr, /\[test-progress\]/i, stderr);
      const progressCounters = stderr.split(/\r?\n/).filter((line) => line.includes('[test-progress]'))
        .flatMap((line) => [...line.matchAll(/\bcompleted\s+(\d+)\s*\/\s*(\d+)\b/gi)])
        .map((match) => ({ completed: Number(match[1]), total: Number(match[2]) }));
      assert.ok(progressCounters.some(({ completed, total }) => completed === 2 && total === 2), stderr);
      assert.ok(
        progressCounters.every(({ completed, total }) => completed <= total),
        `progress must not report more completed files than the global total:\n${stderr}`,
      );
      const prematureSlowPass = earlyCompletion.stderrAtEvent.split(/\r?\n/).some((line) => (/slow\.test\.js/i.test(line) && /\bPASS\b/i.test(line)));
      assert.strictEqual(prematureSlowPass, false, 'a running child must not be reported as passed before its result');
      assert.strictEqual(result.status, 1, stdout + '\n' + stderr);
      assert.match(stderr, /FAIL: 1\/2 test file\(s\) failed/);
      assert.doesNotMatch(stdout, /PASS: 2\/2 test file\(s\) passed/);
    } finally {
      if (child && !closed) {
        fs.writeFileSync(releaseFile, 'release');
        await new Promise((resolve) => child.once('close', resolve));
      }
      fs.rmSync(fixture.root, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('discovered tests stay flat except skipped _lib', () => {
    const files = findTests(__dirname);
    const nested = files.filter((file) => path.relative(__dirname, file).split(path.sep).length > 1);
    assert.deepStrictEqual(nested, [], `nested *.test.js must not exist: ${nested.join(', ')}`);
    const libDir = path.join(__dirname, '_lib');
    const libNested = fs.existsSync(libDir)
      ? fs.readdirSync(libDir).filter((name) => name.endsWith('.test.js'))
      : [];
    assert.deepStrictEqual(libNested, [], '_lib must not hold discovered *.test.js files');
  });
}

{
  // Collected cases from tests/render-test-timing.test.js.
  const { readTimingFile, summarizeTiming } = require('../scripts/ci/render-test-timing');

  function summarizeFiles(files, overrides = {}) {
    return withTmp('dhpk-timing-summary-', (root) => {
      const file = path.join(root, 'timing.json');
      const assertions = (total, passed, failed) => ({ total, passed, failed, skipped: 0 });
      fs.writeFileSync(file, JSON.stringify({
        schema: 'dhpk.test-timing.v1',
        source_commit: 'abc123',
        ci: { run_id: '42', run_attempt: '2', event: 'pull_request', ref: 'refs/pull/1/merge', base_ref: 'develop', base_sha: 'base456' },
        runner: { node: 'v20.1.0', platform: 'linux', command: 'node tests/run-all.js', jobs: 4, shard_index: 0, shard_count: 1 },
        duration_ms: files.reduce((sum, entry) => sum + entry.duration_ms, 0),
        totals: { files: files.length, failed: 0 },
        suites: {
          smoke: { status: 'OBSERVED', files: 0, assertions: assertions(0, 0, 0) },
          full_suite: { status: 'OBSERVED', files: files.length, assertions: assertions(files.length, files.length, 0) },
        },
        files,
        ...overrides,
      }));
      const observed = readTimingFile(file);
      assert.strictEqual(observed.status, 'OBSERVED');
      return summarizeTiming(observed);
    });
  }

  test('valid timing evidence renders identity, runtime, slowest, and failed files', () => {
    const output = summarizeFiles([{ file: 'fast.test.js', duration_ms: 20, status: 'PASS' }, { file: 'slow.test.js', duration_ms: 1000, status: 'FAIL' }], {
      duration_ms: 1200,
      totals: { files: 2, failed: 1 },
      suites: {
        smoke: { status: 'OBSERVED', files: 1, assertions: { total: 2, passed: 2, failed: 0, skipped: 0 } },
        full_suite: { status: 'OBSERVED', files: 2, assertions: { total: 5, passed: 4, failed: 1, skipped: 0 } },
      },
    });
    for (const pattern of [/abc123/, /42/, /base456/, /Suite assertion evidence/, /full suite: OBSERVED; files=2; assertions=5; skipped=0/, /slow\.test\.js/, /Failed files/]) {
      assert.match(output, pattern);
    }
  });

  test('missing and malformed timing evidence remain explicit without becoming a test failure', () => {
    withTmp('dhpk-timing-summary-', (root) => {
      const missing = readTimingFile(path.join(root, 'missing.json'));
      assert.strictEqual(missing.status, 'NOT_RUN');
      assert.match(summarizeTiming(missing), /not produced/);
      const malformed = path.join(root, 'malformed.json');
      fs.writeFileSync(malformed, '{');
      const unavailable = readTimingFile(malformed);
      assert.strictEqual(unavailable.status, 'UNAVAILABLE');
      assert.match(summarizeTiming(unavailable), /not valid JSON/);
    });
  });

  test('valid timing summary warns when a file duration exceeds 180000ms', () => {
    const output = summarizeFiles([{ file: 'over-threshold.test.js', duration_ms: 180001, status: 'PASS' }]);
    assert.match(output, /warning/i);
    assert.match(output, /over-threshold\.test\.js/);
  });

  test('valid timing summary omits per-file warnings at and below 180000ms', () => {
    const output = summarizeFiles([
      { file: 'at-threshold.test.js', duration_ms: 180000, status: 'PASS' },
      { file: 'under-threshold.test.js', duration_ms: 179999, status: 'PASS' },
    ]);
    assert.ok(!/warning/i.test(output), 'files at or under the threshold must not warn');
  });
}


fixtureTest('shard verification uses the supplied file list exactly', ({ root, directory }) => {
  const selected = verify({ root, directory, overrides: { expectedFiles: ['alpha.test.js'] } });
  assertRejected(selected);
  assert.ok(selected.errors.some((error) => /undiscovered|multiple|no shard result/i.test(error)));
  const complete = verify({ root, directory, overrides: { expectedFiles: SHARD_FILES.flat() } });
  assert.strictEqual(complete.ok, true, complete.errors.join('\n'));
});

run('verify-test-shards');
