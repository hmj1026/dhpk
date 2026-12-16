'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { zipOf } = require('./_lib/zip-of');
const { ciRunForHead, memoryAdapter } = require('../scripts/lib/ci-evidence');

const REPO = 'hmj1026/dhpk';
const HEAD = 'a'.repeat(40);
const PLAN_ENTRY = 'ci-plan.json';

const page = (endpoint, number) => `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${number}`;
const runsEndpoint = (head) => page(`repos/${REPO}/actions/runs?head_sha=${head}`, 1);
const artifactsEndpoint = (runId) => page(`repos/${REPO}/actions/runs/${runId}/artifacts`, 1);
const zipEndpoint = (artifactId) => `repos/${REPO}/actions/artifacts/${artifactId}/zip`;

const planJson = (head = HEAD, extra = {}) => JSON.stringify({ mode: 'full', identities: { headSha: head }, ...extra });
const ciRun = (overrides = {}) => ({
  id: 700, name: 'CI', head_sha: HEAD, status: 'completed', conclusion: 'success', run_attempt: 2, ...overrides,
});

// One run with its artifact list and plan archive, plus whatever the case adds or replaces.
function adapterFor({ runs = [ciRun()], artifacts, archive, extraJson = {}, extraBytes = {} } = {}) {
  const newest = runs.filter((run) => run.name === 'CI' && run.conclusion === 'success').reduce((a, b) => (b.id > a.id ? b : a), runs[0]);
  const names = artifacts || [`dhpk-ci-plan-${newest.id}-${newest.run_attempt}`];
  return memoryAdapter({
    json: {
      [runsEndpoint(HEAD)]: { total_count: runs.length, workflow_runs: runs },
      [artifactsEndpoint(newest.id)]: {
        total_count: names.length, artifacts: names.map((name, index) => ({ id: 5000 + index, name, expired: false })),
      },
      ...extraJson,
    },
    bytes: { [zipEndpoint(5000)]: archive || zipOf({ [PLAN_ENTRY]: planJson() }), ...extraBytes },
  });
}

test('ciRunForHead returns the newest successful CI run of the latest attempt with its plan', () => {
  const github = adapterFor({
    runs: [ciRun({ id: 600, run_attempt: 1 }), ciRun(), ciRun({ id: 800, name: 'Other workflow' }), ciRun({ id: 900, conclusion: 'failure' })],
  });
  const found = ciRunForHead({ repo: REPO, head: HEAD, github });
  assert.strictEqual(found.ok, true, JSON.stringify(found));
  assert.deepStrictEqual(found.run, { id: 700, attempt: 2 });
  assert.strictEqual(found.artifact, 'dhpk-ci-plan-700-2');
  assert.strictEqual(found.plan.mode, 'full');
});

test('ciRunForHead names the reason when no successful CI run exists', () => {
  const found = ciRunForHead({ repo: REPO, head: HEAD, github: adapterFor({ runs: [ciRun({ conclusion: 'failure' })] }) });
  assert.strictEqual(found.reason, 'no-ci-run');
  assert.match(found.detail, /no successful CI workflow run/);
});

test('ciRunForHead reports a missing or expired plan artifact of the latest attempt', () => {
  const missing = ciRunForHead({ repo: REPO, head: HEAD, github: adapterFor({ artifacts: ['dhpk-ci-plan-700-1'] }) });
  assert.strictEqual(missing.reason, 'plan-missing');
  assert.match(missing.detail, /dhpk-ci-plan-700-2/);
  const expired = adapterFor({ extraJson: { [artifactsEndpoint(700)]: { total_count: 1, artifacts: [{ id: 5000, name: 'dhpk-ci-plan-700-2', expired: true }] } } });
  assert.strictEqual(ciRunForHead({ repo: REPO, head: HEAD, github: expired }).reason, 'plan-missing');
});

test('ciRunForHead reports an unreadable archive, invalid JSON and a plan for another head as plan-invalid', () => {
  const cases = [
    [zipOf({ 'other.json': planJson() }), /CI plan archive/],
    [zipOf({ [PLAN_ENTRY]: 'not json' }), /CI plan JSON/],
    [zipOf({ [PLAN_ENTRY]: planJson('b'.repeat(40)) }), /different head/],
  ];
  for (const [archive, pattern] of cases) {
    const found = ciRunForHead({ repo: REPO, head: HEAD, github: adapterFor({ archive }) });
    assert.strictEqual(found.reason, 'plan-invalid');
    assert.match(found.detail, pattern);
  }
});

test('ciRunForHead turns an adapter failure into github-unavailable', () => {
  const github = adapterFor({ extraJson: { [runsEndpoint(HEAD)]: new Error('gh command failed: api runs') } });
  const found = ciRunForHead({ repo: REPO, head: HEAD, github });
  assert.deepStrictEqual({ ok: found.ok, reason: found.reason }, { ok: false, reason: 'github-unavailable' });
  assert.match(found.detail, /gh command failed/);
  const missingKey = ciRunForHead({ repo: REPO, head: HEAD, github: memoryAdapter({ json: {}, bytes: {} }) });
  assert.strictEqual(missingKey.reason, 'github-unavailable');
});

test('ciRunForHead pages past 100 runs', () => {
  const first = Array.from({ length: 100 }, (_, index) => ciRun({ id: 100 + index, conclusion: 'failure' }));
  const github = adapterFor({
    runs: [ciRun()],
    extraJson: {
      [runsEndpoint(HEAD)]: { total_count: 101, workflow_runs: first },
      [page(`repos/${REPO}/actions/runs?head_sha=${HEAD}`, 2)]: { total_count: 101, workflow_runs: [ciRun()] },
    },
  });
  const found = ciRunForHead({ repo: REPO, head: HEAD, github });
  assert.strictEqual(found.ok, true, JSON.stringify(found));
  assert.strictEqual(found.run.id, 700);
});

run('ci-evidence');
