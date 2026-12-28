'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CLI, HEAD } = require('./_lib/delivery-gate-fixture');
const { passes, BIG, THREE_FILES, blocks, pass, BRANCH, REPORT, BODY } = require('./_lib/simplification-pass-gate');

test('a diff below both thresholds passes without a simplificationPass record', () => passes({ numstat: [['20', '29', 'scripts/lib/a.js']] }));

test('two source files below the line threshold pass without it', () => passes({ numstat: [['1', '0', 'scripts/lib/a.js'], ['1', '0', 'scripts/lib/b.js']] }));

test('v1 evidence (release, sync, Brief-exempt) is never asked for it', () =>
  passes({ legacy: true, branch: 'release/x', numstat: [['30', '30', 'scripts/lib/example.js']] }));

test('--help documents the field and prints both constants and the source', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 0, result.stderr);
  for (const text of ['simplificationPass', 'SIMPLIFICATION_PASS_MIN_LINES = 50', 'SIMPLIFICATION_PASS_MIN_SOURCE_FILES = 3', 'scripts/lib/simplification-pass.js']) {
    assert.ok(result.stdout.includes(text), `help missing ${text}`);
  }
  assert.ok(!/cleanup/i.test(result.stdout), 'help must not use the avoided term');
});

// --- required ---

test('absent: 50 changed lines block and the message names counts and both constants', () => {
  blocks({ numstat: BIG }, /Simplification Pass required: 60 changed line\(s\) and 1 changed source file\(s\) \(SIMPLIFICATION_PASS_MIN_LINES = 50, SIMPLIFICATION_PASS_MIN_SOURCE_FILES = 3\)/);
});

test('absent: 3 source files block even with few lines', () => blocks({ numstat: THREE_FILES }, /3 changed source file\(s\)/));

test('absent: a binary source path blocks as unmeasurable', () =>
  blocks({ numstat: [['-', '-', 'scripts/blob.bin']] }, /unmeasurable number of changed line\(s\) and 1 changed source file\(s\)/));

test('unavailable: commits missing from the object store block with the fetch instruction', () =>
  blocks({ realGit: true, numstat: [] }, /git fetch origin pull\/41\/head/));

// --- thresholds ---

test('prose-only, generated-only and test-only diffs pass without it', () => {
  passes({ numstat: [['900', '0', 'docs/a.md']] });
  passes({ numstat: [['900', '0', 'dist/plugin/a.js']] });
  passes({ numstat: [['900', '0', 'tests/a.test.js']] });
});

// --- record ---

test('a valid record bound to the head passes at and above the threshold', () => {
  passes({ numstat: BIG, simplificationPass: pass() });
  passes({ numstat: THREE_FILES, simplificationPass: pass() });
});

test('invalid: a record headSha that differs from --head blocks', () =>
  blocks({ numstat: BIG, simplificationPass: pass({ evidence: { headSha: 'b'.repeat(40) } }) }, /simplificationPass: headSha differs from head/));

test('invalid: a missing or outside report pointer blocks', () => {
  blocks({ numstat: BIG, simplificationPass: { report: undefined } }, /simplificationPass: missing reportPath/);
  blocks({ numstat: BIG, simplificationPass: pass({ evidence: { reportPath: '/etc/hostname' } }) }, /simplificationPass: reportPath outside evidence directory/);
});

// --- report ---

const ROOT = path.join(__dirname, '..');
const REPORT_CLI = path.join(ROOT, 'scripts', 'maintainer', 'delivery-gate.js');

function checkSimplification(file, overrides = {}, env = process.env) {
  const args = [REPORT_CLI, '--check-simplification', file, '--branch', overrides.branch || BRANCH,
    '--head', overrides.head || HEAD];
  if (overrides.prBody) args.push('--pr-body', overrides.prBody);
  return spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 10000, env });
}

function withOfflineGateFixture(runCase) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-gate-simplification-offline-'));
  try {
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(bin);
    const ghCalls = path.join(directory, 'gh-calls');
    fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(ghCalls)}, 'called\\n');\n`, { mode: 0o755 });
    runCase({ directory, ghCalls, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('invalid: each report defect blocks and names the failed check', () => {
  const cases = [
    [REPORT.replace(HEAD, 'b'.repeat(40)), /sha .* differs from head/],
    [REPORT.replace(`· ${BRANCH} ·`, '· other/branch ·'), /branch other\/branch differs/],
    [REPORT.replace('- Reuse: reviewed\n', ''), /angle Reuse is missing/],
  ];
  for (const [report, pattern] of cases) blocks({ numstat: BIG, simplificationPass: pass({ report }) }, pattern, String(pattern));
});

test('invalid: a behavior change finding missing from the PR body blocks', () =>
  blocks({ numstat: BIG, pullBody: BODY, simplificationPass: pass() }, /behavior change finding is not in the PR body: Rename the flag/));

test('offline check: rejects unsupported skipped reason and accepts the corrected reason without gh', () => withOfflineGateFixture(({ directory, ghCalls, env }) => {
  const unsupported = path.join(directory, 'unsupported.md');
  fs.writeFileSync(unsupported, REPORT.replace('Reason: behavior change', 'Reason: out of scope, follow-up issue'));
  const rejected = checkSimplification(unsupported, {}, env);
  assert.strictEqual(rejected.status, 2, rejected.stderr + rejected.stdout);
  assert.match(rejected.stderr, /Reason: out of scope, follow-up issue/);

  const corrected = path.join(directory, 'corrected.md');
  fs.writeFileSync(corrected, REPORT.replace('Reason: behavior change', 'Reason: out of scope'));
  const accepted = checkSimplification(corrected, {}, env);
  assert.strictEqual(accepted.status, 0, accepted.stderr + accepted.stdout);
  assert.match(accepted.stdout, /^PASS: simplification pass report /);
  assert.strictEqual(fs.existsSync(ghCalls), false, 'offline report checks must not call gh');
}));

test('offline check: behavior change needs the optional PR body', () => withOfflineGateFixture(({ directory, ghCalls, env }) => {
  const report = path.join(directory, 'behavior-change.md');
  fs.writeFileSync(report, REPORT);
  const rejected = checkSimplification(report, {}, env);
  assert.strictEqual(rejected.status, 2, rejected.stderr + rejected.stdout);
  assert.match(rejected.stderr, /behavior change finding is not in the PR body: Rename the flag/);

  const body = path.join(directory, 'pr-body.md');
  fs.writeFileSync(body, `${BODY}\nRename the flag\n`);
  const accepted = checkSimplification(report, { prBody: body }, env);
  assert.strictEqual(accepted.status, 0, accepted.stderr + accepted.stdout);
  assert.strictEqual(fs.existsSync(ghCalls), false, 'offline report checks must not call gh');
}));

// --- defects ---

test('invalid: an unreviewed angle, a failed final test and a bad skip reason each block', () => {
  const cases = [
    [REPORT.replace('- Altitude: reviewed', '- Altitude: pending'), /angle Altitude is not reviewed/],
    [REPORT.replace('- Final: PASS', '- Final: FAIL'), /missing "Final: PASS"/],
    [REPORT.replace('Reason: behavior change', 'Reason: nope'), /skipped bullet needs/],
  ];
  for (const [report, pattern] of cases) blocks({ numstat: BIG, simplificationPass: pass({ report }) }, pattern, String(pattern));
});

run('maintainer-delivery-gate-simplification-pass');
