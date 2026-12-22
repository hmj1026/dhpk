'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
process.env.HOME = makeTempDir('upgrade-home-');
const { consumerVerifyReport } = require('../scripts/lib/dhpk-install-consumer-verify');
const { REMEDIATION_BY_CODE } = require('../scripts/lib/dhpk-install-status-remediation');

const projectRoot = makeTempDir('upgrade-project-');
const drift = { surface: 'claude', severity: 'drift' };

function verify(diagnostics, options = {}, source) {
  return consumerVerifyReport({ projectRoot, diagnostics, source }, { upgradePlan: true, ...options });
}

for (const code of Object.keys(REMEDIATION_BY_CODE)) {
  test(`failing verify cannot yield READY for ${code}`, () => {
    const { exitCode, upgradePlan } = verify([{ ...drift, code }]);
    assert.ok(exitCode === 0 || upgradePlan.verdict !== 'READY', code);
  });
}

test('empty status is ready unless a required surface is missing', () => {
  assert.deepStrictEqual(verify([]).upgradePlan, { verdict: 'READY', steps: [], blockers: [] });
  const report = verify([], { expectProjectSurfaces: ['cursor'] });
  assert.strictEqual(report.exitCode, 1);
  assert.strictEqual(report.upgradePlan.verdict, 'BLOCKED');
  assert.deepStrictEqual(report.upgradePlan.blockers[0].codes, ['EXPECTED_PROJECT_SURFACE_ABSENT']);
});

test('unknown drift identifies the blocker even without remediation', () => {
  const { upgradePlan } = verify([{ ...drift, code: 'NEW_DRIFT' }]);
  assert.strictEqual(upgradePlan.verdict, 'BLOCKED');
  assert.deepStrictEqual(upgradePlan.blockers, [{ surface: 'claude', codes: ['NEW_DRIFT'], remediation: [] }]);
});

test('a blocker keeps its advice and suppresses updates on its surface', () => {
  const remediation = [{ summary: 'Inspect the link.' }];
  const { upgradePlan } = verify([
    { ...drift, code: 'BROKEN_LINK', remediation },
    { ...drift, code: 'VERSION_DRIFT', remediation: [{ command: 'dhpk-install claude update' }] },
  ]);
  assert.deepStrictEqual(upgradePlan.steps, []);
  assert.deepStrictEqual(upgradePlan.blockers, [{ surface: 'claude', remediation }]);
});

test('exempt drift still previews changes', () => {
  const registry = { ...drift, code: 'VERSION_DRIFT', driftKind: 'REGISTRY_BEHIND_FOLDER' };
  const stale = { ...drift, code: 'SURFACE_STALE', surface: 'cursor', scope: 'project' };
  for (const report of [verify([registry]), verify([stale], {}, { root: projectRoot, version: '1.0.0' })]) {
    assert.strictEqual(report.exitCode, 0);
    assert.strictEqual(report.upgradePlan.verdict, 'CHANGES_PENDING');
  }
});

test('summary-only drift cannot yield READY', () => {
  const report = consumerVerifyReport({ projectRoot, summary: { verdict: 'DRIFT' } }, { upgradePlan: true });
  assert.strictEqual(report.exitCode, 1);
  assert.notStrictEqual(report.upgradePlan.verdict, 'READY');
});

run('dhpk-install-upgrade-plan-invariant');
