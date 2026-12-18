'use strict';

const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { CLI, HEAD, BODY, runGate, withFixture, blockedOutput } = require('./_lib/delivery-gate-fixture');

const BRANCH = 'feature/501-test';
const REPORT = [
  'Simplification pass: PASS',
  `Simplification pass · ${BRANCH} · ${HEAD}`,
  '',
  '## Angles',
  '- Reuse: reviewed',
  '- Simplification: reviewed',
  '- Efficiency: reviewed',
  '- Altitude: reviewed',
  '',
  '### Skipped',
  '- [a.js:3] Rename the flag — Reason: behavior change',
  '',
  '## Test Results',
  '- Final: PASS — `npm test`',
  '',
].join('\n');
const BIG = [['30', '30', 'scripts/lib/example.js']];
const THREE_FILES = ['a', 'b', 'c'].map((name) => ['1', '0', `scripts/lib/${name}.js`]);
const PR_BODY = `${BODY}\nRename the flag\n`;
const pass = (overrides = {}) => ({ report: REPORT, ...overrides });

const blocks = (options, pattern, label) => withFixture({ branch: BRANCH, pullBody: PR_BODY, ...options }, (fixture) =>
  assert.match(blockedOutput(runGate(fixture)), pattern, label));
const passes = (options) => withFixture({ branch: BRANCH, pullBody: PR_BODY, ...options }, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
});

test('a diff below both thresholds passes without a simplificationPass record', () => passes({ numstat: [['20', '29', 'scripts/lib/a.js']] }));

test('two source files below the line threshold pass without it', () => passes({ numstat: THREE_FILES.slice(0, 2) }));

test('prose-only, generated-only and test-only diffs pass without it', () => {
  passes({ numstat: [['900', '0', 'docs/a.md']] });
  passes({ numstat: [['900', '0', 'dist/plugin/a.js']] });
  passes({ numstat: [['900', '0', 'tests/a.test.js']] });
});

test('absent: 50 changed lines block and the message names counts and both constants', () => {
  blocks({ numstat: BIG }, /Simplification Pass required: 60 changed line\(s\) and 1 changed source file\(s\)/);
  blocks({ numstat: BIG }, /SIMPLIFICATION_PASS_MIN_LINES = 50, SIMPLIFICATION_PASS_MIN_SOURCE_FILES = 3/);
});

test('absent: 3 source files block even with few lines', () => blocks({ numstat: THREE_FILES }, /3 changed source file\(s\)/));

test('absent: a binary source path blocks as unmeasurable', () =>
  blocks({ numstat: [['-', '-', 'scripts/blob.bin']] }, /unmeasurable number of changed line\(s\) and 1 changed source file\(s\)/));

test('a valid record bound to the head passes at and above the threshold', () => {
  passes({ numstat: BIG, simplificationPass: pass() });
  passes({ numstat: THREE_FILES, simplificationPass: pass() });
});

test('v1 evidence (release, sync, Brief-exempt) is never asked for it', () =>
  passes({ legacy: true, branch: 'release/x', numstat: BIG }));

test('invalid: a record headSha that differs from --head blocks', () =>
  blocks({ numstat: BIG, simplificationPass: pass({ evidence: { headSha: 'b'.repeat(40) } }) }, /simplificationPass: headSha differs from head/));

test('invalid: each report defect blocks and names the failed check', () => {
  const cases = [
    [REPORT.replace(HEAD, 'b'.repeat(40)), /sha .* differs from head/],
    [REPORT.replace(`· ${BRANCH} ·`, '· other/branch ·'), /branch other\/branch differs/],
    [REPORT.replace('- Reuse: reviewed\n', ''), /angle Reuse is missing/],
    [REPORT.replace('- Altitude: reviewed', '- Altitude: pending'), /angle Altitude is not reviewed/],
    [REPORT.replace('- Final: PASS', '- Final: FAIL'), /missing "Final: PASS"/],
    [REPORT.replace('Reason: behavior change', 'Reason: nope'), /skipped bullet needs/],
  ];
  for (const [report, pattern] of cases) blocks({ numstat: BIG, simplificationPass: pass({ report }) }, pattern, String(pattern));
});

test('invalid: a behavior change finding missing from the PR body blocks', () =>
  blocks({ numstat: BIG, pullBody: BODY, simplificationPass: pass() }, /behavior change finding is not in the PR body: Rename the flag/));

test('invalid: a missing or outside report pointer blocks', () => {
  blocks({ numstat: BIG, simplificationPass: { report: undefined } }, /simplificationPass: missing reportPath/);
  blocks({ numstat: BIG, simplificationPass: pass({ evidence: { reportPath: '/etc/hostname' } }) }, /simplificationPass: reportPath outside evidence directory/);
});

test('unavailable: commits missing from the object store block with the fetch instruction', () =>
  blocks({ realGit: true, numstat: [] }, /git fetch origin pull\/41\/head/));

test('--help documents the field and prints both constants and the source', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 0, result.stderr);
  for (const text of ['simplificationPass', 'SIMPLIFICATION_PASS_MIN_LINES = 50', 'SIMPLIFICATION_PASS_MIN_SOURCE_FILES = 3', 'scripts/lib/simplification-pass.js']) {
    assert.ok(result.stdout.includes(text), `help missing ${text}`);
  }
  assert.ok(!/cleanup/i.test(result.stdout), 'help must not use the avoided term');
});

run('maintainer-delivery-gate-simplification-pass');
