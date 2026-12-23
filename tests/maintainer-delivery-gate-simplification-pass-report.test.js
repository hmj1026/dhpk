'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { HEAD } = require('./_lib/delivery-gate-fixture');
const { BRANCH, REPORT, BIG, BODY, pass, blocks } = require('./_lib/simplification-pass-gate');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'maintainer', 'delivery-gate.js');

function checkSimplification(file, overrides = {}, env = process.env) {
  const args = [CLI, '--check-simplification', file, '--branch', overrides.branch || BRANCH,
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

run('maintainer-delivery-gate-simplification-pass-report');
