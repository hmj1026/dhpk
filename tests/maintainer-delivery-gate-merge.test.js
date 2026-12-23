'use strict';

const fs = require('node:fs');
const { test, run, assert } = require('./_lib/tinytest');
const { OWNER_REPO, PR, HEAD, runGate, calls, withFixture } = require('./_lib/delivery-gate-fixture');

test('valid current evidence and required checks pass without merging by default', () => withFixture({}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /PASS/);
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
  assert.ok(!fs.existsSync(fixture.mergeMarker), 'default check must not mutate the remote PR');
}));

test('draft PR passes read-only validation and reports its draft status', () => withFixture({ scenario: 'draft' }, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /PASS/);
  assert.match(result.stdout, /draft/i);
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
  assert.ok(!fs.existsSync(fixture.mergeMarker), 'read-only draft validation must not merge');
}));

test('draft PR blocks execute with a ready instruction and never merges', () => withFixture({ scenario: 'draft' }, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /draft/i);
  assert.match(`${result.stdout}${result.stderr}`, /ready/i);
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
  assert.ok(!fs.existsSync(fixture.mergeMarker), 'a draft PR must not merge');
}));

test('draft PR still blocks read-only validation when another gate fails', () => withFixture({
  scenario: 'draft-conflict',
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /mergeability|conflict/i);
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
}));

test('baseline execute rechecks the base before merging and merges the exact head', () => withFixture({ scenario: 'no-rules-merge' }, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const all = calls(fixture);
  const compares = all.filter((args) => args[0] === 'api' && args[1].includes(`/compare/develop...${HEAD}`));
  assert.strictEqual(compares.length, 2, 'the pre-merge recheck must compare again');
  const mergeIndex = all.findIndex((args) => args[0] === 'pr' && args[1] === 'merge');
  assert.ok(mergeIndex > all.lastIndexOf(compares[1]), 'merge must follow the second compare');
  assert.ok(all[mergeIndex].includes('--match-head-commit'));
}));

test('execute rechecks gates, uses only the exact normal merge command, then verifies merged head', () => withFixture({ scenario: 'merge-readback' }, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const mergeCalls = calls(fixture).filter((args) => args[0] === 'pr' && args[1] === 'merge');
  assert.deepStrictEqual(mergeCalls, [[
    'pr', 'merge', String(PR), '--repo', OWNER_REPO, '--merge', '--match-head-commit', HEAD,
  ]]);
  assert.ok(fs.existsSync(fixture.mergeMarker));
  assert.ok(calls(fixture).filter((args) => args[0] === 'api' && args[1].includes(`/pulls/${PR}`)).length >= 2,
    'execution must refresh PR state and independently read it back');
}));

test('execute blocks if the PR head changes during its immediate pre-merge refresh', () => withFixture({
  scenario: 'head-changes-before-merge',
}, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.notStrictEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /head|sha|commit/i);
  assert.ok(!fs.existsSync(fixture.mergeMarker));
}));

test('execute blocks if the PR becomes draft during its immediate pre-merge refresh', () => withFixture({
  scenario: 'draft-before-merge',
}, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(`${result.stdout}${result.stderr}`, /draft/i);
  const pullReads = calls(fixture).filter((args) => args[0] === 'api' && args[1].includes(`/pulls/${PR}`));
  assert.strictEqual(pullReads.length, 2, 'execute must validate the initial state and pre-merge refresh');
  assert.ok(!calls(fixture).some((args) => args[0] === 'pr' && args[1] === 'merge'));
}));

test('conflicting, unapproved, unavailable API, and unprotected PRs block', () => {
  for (const scenario of ['conflict', 'review-needed', 'gh-error', 'classic-review-required', 'modern-review-required']) {
    withFixture({ scenario }, (fixture) => {
      const result = runGate(fixture, ['--execute']);
      assert.notStrictEqual(result.status, 0, scenario);
      assert.ok(!fs.existsSync(fixture.mergeMarker), scenario);
    });
  }
});

test('merge command success without independently observed merged state stays blocked', () => withFixture({}, (fixture) => {
  const result = runGate(fixture, ['--execute']);
  assert.notStrictEqual(result.status, 0);
  assert.match(result.stderr, /readback pending/);
  assert.ok(fs.existsSync(fixture.mergeMarker));
}));

run('maintainer-delivery-gate-merge');
