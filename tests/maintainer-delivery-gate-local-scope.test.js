'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const {
  OWNER_REPO, HEAD_LINE, OTHER_HEAD, PLAN_NAME,
  planJson, runGate, calls, withFixture, blockedOutput,
} = require('./_lib/delivery-gate-fixture');

const RELATED_LOG = `${HEAD_LINE}PASS: 12/12 test file(s) passed\n`;

test('related scope passes when the CI plan at the head ran the full suite', () => withFixture({
  scope: 'related', plan: 'ok', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
  const artifact = calls(fixture).map((call) => call[1]).filter((value) => /\/actions\/artifacts\//.test(value));
  assert.deepStrictEqual(artifact, [`repos/${OWNER_REPO}/actions/artifacts/5001/zip`]);
}));

test('related scope blocks when the CI plan was light',() => withFixture({
  scope: 'related', plan: 'ok', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('light') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /mode "light", not "full"/);
}));

test('related scope blocks when the run published no plan artifact', () => withFixture({
  scope: 'related', plan: 'no-artifact', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /dhpk-ci-plan-700-2/);
}));

test('related scope ignores the plan artifact of an older run attempt', () => withFixture({
  scope: 'related', plan: 'older-attempt', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /dhpk-ci-plan-700-2/);
}));

test('related scope blocks when the plan belongs to another head', () => withFixture({
  scope: 'related', plan: 'ok', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full', OTHER_HEAD) },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /different head/);
}));

test('related scope blocks when no successful CI run exists at the head', () => withFixture({
  scope: 'related', plan: 'no-run', localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /no successful CI workflow run/);
}));

test('related scope blocks when the CI API calls fail', () => {
  for (const plan of ['runs-error', 'artifacts-error', 'zip-error']) {
    withFixture({
      scope: 'related', plan, localLogContent: RELATED_LOG, planEntries: { [PLAN_NAME]: planJson('full') },
    }, (fixture) => {
      assert.match(blockedOutput(runGate(fixture)), /gh command failed/, plan);
    });
  }
});

test('related scope blocks an archive without a readable plan entry', () => {
  for (const entries of [{ 'other.json': planJson('full') }, { [PLAN_NAME]: 'not json' }]) {
    withFixture({ scope: 'related', plan: 'ok', localLogContent: RELATED_LOG, planEntries: entries }, (fixture) => {
      assert.match(blockedOutput(runGate(fixture)), /CI plan archive|CI plan JSON/);
    });
  }
});

test('related scope blocks a VERDICT PASS summary by name', () => withFixture({
  scope: 'related', plan: 'ok', localLogContent: `${HEAD_LINE}VERDICT: PASS | /tmp/chained.log\n`,
  planEntries: { [PLAN_NAME]: planJson('full') },
}, (fixture) => {
  assert.match(blockedOutput(runGate(fixture)), /scope "related" requires a "PASS: N\/N/);
}));

test('an unknown scope blocks by name', () => {
  for (const scope of ['partial', '', 7, null]) {
    withFixture({ scope }, (fixture) => {
      assert.match(blockedOutput(runGate(fixture)), /unknown local scope/, String(scope));
    });
  }
});

test('an explicit full scope and an absent scope never consult the CI plan', () => {
  for (const scope of [undefined, 'full']) {
    withFixture({ scope }, (fixture) => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 0, result.stderr + result.stdout);
      assert.ok(!calls(fixture).some((call) => /\/actions\//.test(call[1] || '')));
    });
  }
});

run('maintainer-delivery-gate-local-scope');
