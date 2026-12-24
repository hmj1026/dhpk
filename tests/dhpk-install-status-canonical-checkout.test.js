'use strict';

require('./_lib/ungated-installer');

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function setupProject() {
  const root = makeTempDir('dhpk-status-canonical-');
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    CODEX_HOME: path.join(home, '.codex'),
    XDG_STATE_HOME: path.join(root, 'state'),
    PATH: '/usr/bin:/bin',
  };
  const install = spawnSync(process.execPath, [CLI, 'codex-sync', 'install', '--project-root', project, '--mode', 'copy', '--offline', '--yes', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    env,
  });
  assert.strictEqual(install.status, 0, `${install.stderr}\n${install.stdout}`);
  return { root, project, env };
}

function status(project, env) {
  const result = spawnSync(process.execPath, [CLI, 'codex-sync', 'status', '--project-root', project, '--offline', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    env,
  });
  assert.strictEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout).surfaces['codex-sync'];
}

test('only source checkout project drift is expected and remains actionable', () => {
  const { consumerVerifyReport, formatConsumerVerifyReport } = require('../scripts/lib/dhpk-install-consumer-verify');
  const root = makeTempDir('dhpk-verify-source-');
  const source = { root, version: '1.0.0' };
  const remediation = [{ kind: 'update', command: 'dhpk-install cursor update', summary: 'Update' }];
  const diagnostics = ['cursor', 'codex-sync'].flatMap(surface =>
    ['VERSION_DRIFT', 'SURFACE_STALE'].map(code => ({
      surface, scope: 'project', severity: 'drift', code, remediation, message: 'Stale',
    })));
  const report = { projectRoot: root, source, diagnostics, summary: { verdict: 'DRIFT', counts: { installed: 2 } } };
  const verify = consumerVerifyReport(report, { upgradePlan: true });
  assert.strictEqual(verify.exitCode, 0);
  assert.strictEqual(verify.structural.verdict, 'CURRENT');
  assert.ok(verify.structural.pass);
  assert.deepStrictEqual(verify.structural.driftReasons, []);
  assert.deepStrictEqual(verify.structural.reasonCodes, []);
  assert.strictEqual(verify.classified.expectedNotices.length, 4);
  for (const item of verify.classified.expectedNotices) {
    assert.strictEqual(item.expectedReason, 'CANONICAL_CHECKOUT');
    assert.deepStrictEqual(item.remediation, remediation);
  }
  assert.match(formatConsumerVerifyReport(verify), /CANONICAL_CHECKOUT/);
  assert.strictEqual(verify.upgradePlan.steps.filter(step => step.phase === 'project-sync').length, 2);
  for (const override of [{ projectRoot: makeTempDir('dhpk-other-') }, { source: { root } }]) {
    const other = consumerVerifyReport({ ...report, ...override });
    assert.strictEqual(other.exitCode, 1);
    assert.ok(other.classified.upgradeRequired.some(item => item.code === 'SURFACE_STALE'));
  }
  for (const extra of [{ code: 'COLLISION' }, { code: 'UNKNOWN_RECEIPT_PROFILE' }, { scope: 'user' },
    { surface: 'agy-plugin' }, { severity: 'blocked' }]) {
    const mixed = consumerVerifyReport({ ...report, diagnostics: [...diagnostics, { ...diagnostics[0], ...extra }] });
    assert.strictEqual(mixed.exitCode, extra.severity === 'blocked' ? 2 : 1);
  }
  assert.strictEqual(consumerVerifyReport({ source, projectRoot: root, diagnostics: [] }).exitCode, 0);
});

run('dhpk-install-status-canonical-checkout');
