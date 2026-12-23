'use strict';

const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
const { HEAD, runGate, calls, withFixture } = require('./_lib/delivery-gate-fixture');

test('missing, pending, failed, stale, and wrong-app required checks block without merging', () => {
  for (const scenario of [
    'missing-check', 'pending-check', 'failed-check', 'stale-check', 'wrong-app', 'older-green-newer-pending',
    'pending-status', 'failed-status',
  ]) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture);
      assert.notStrictEqual(result.status, 0, `${scenario} should block`);
      assert.match(`${result.stdout}${result.stderr}`, /required|check|status/i, `${scenario}: ${result.stdout}${result.stderr}`);
      assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'), `${scenario} must not merge`);
    });
  }
});

test('without live develop rules the project baseline check and an up-to-date base still apply (#1275)', () => {
  for (const scenario of ['missing-rules', 'protection-404']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, scenario + result.stderr + result.stdout);
      const endpoints = calls(fixture).filter((args) => args[0] === 'api').map((args) => args[1]);
      assert.ok(endpoints.some((endpoint) => endpoint.includes(`/compare/develop...${HEAD}`)), `${scenario} must verify the branch is current with develop`);
      assert.ok(endpoints.some((endpoint) => endpoint.includes(`/commits/${HEAD}/check-runs`)), `${scenario} must still verify the baseline check`);
    });
  }
});

test('without live rules, a branch behind develop or a failing baseline check blocks', () => {
  for (const [scenario, reason] of [['no-rules-behind', /behind develop/], ['no-rules-failed-check', /required check not successful/]]) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture, ['--execute']);
      assert.notStrictEqual(result.status, 0, scenario);
      assert.match(`${result.stdout}${result.stderr}`, reason, scenario);
      assert.ok(!fs.existsSync(fixture.mergeMarker), `${scenario} must not merge`);
    });
  }
});

test('live rules that omit the harness check still block closed', () => withFixture({ scenario: 'modern-rules-other-check' }, (fixture) => {
  const result = runGate(fixture);
  assert.notStrictEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /Validate harness assets rule missing/);
  assert.ok(!fs.existsSync(fixture.mergeMarker));
}));

test('any live rule, even without a status check, disables the baseline and blocks closed', () => {
  for (const scenario of ['reviews-only-protection', 'rules-pull-request-only']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture, ['--execute']);
      assert.notStrictEqual(result.status, 0, scenario);
      assert.match(`${result.stdout}${result.stderr}`, /required|rule|protection/i, scenario);
      const endpoints = calls(fixture).filter((args) => args[0] === 'api').map((args) => args[1]);
      assert.ok(!endpoints.some((endpoint) => endpoint.includes('/compare/')), `${scenario} must not take the baseline path`);
      assert.ok(!fs.existsSync(fixture.mergeMarker), scenario);
    });
  }
});

test('a malformed develop comparison blocks in baseline mode', () => withFixture({ scenario: 'no-rules-bad-compare' }, (fixture) => {
  const result = runGate(fixture);
  assert.notStrictEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /develop comparison unavailable/);
}));

test('production check-run reruns, pagination, and effective modern rules are accepted', () => {
  for (const scenario of ['older-failed-newer-green', 'paginated-checks', 'modern-rules', 'empty-review']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, scenario + result.stderr);
    });
  }
});

run('maintainer-delivery-gate-required-checks');
