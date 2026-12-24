'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { zipOf } = require('./_lib/zip-of');
const { FULL_SHARD_COUNT } = require('../scripts/lib/ci-plan');
const { ciRunForHead, releaseEvidence, gitEnvironment, REJECTION_REASONS } = require('../scripts/lib/ci-evidence');
const { memoryAdapter } = require('./_lib/memory-gh-adapter');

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

// ---- releaseEvidence: a real temporary repository stands for the tagged checkout ----

const PR_HEAD = 'c'.repeat(40);
const SYNTHETIC = 'd'.repeat(40);
const CI_PATH = '.github/workflows/ci.yml';
const timingName = (runId, attempt, shard) => `dhpk-test-timing-${runId}-${attempt}-shard-${shard}`;

function makeRepository(extraTestFile = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ci-evidence-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(root, 'tests'));
  const files = Array.from({ length: FULL_SHARD_COUNT }, (_, index) => `t${index}.test.js`);
  if (extraTestFile) files.push('extra.test.js');
  for (const file of files) fs.writeFileSync(path.join(root, 'tests', file), '// fixture\n');
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  git('add', '-A');
  git('commit', '--no-verify', '-qm', 'release');
  return { root, git, commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
}

function shardReport({ index, runId, attempt, tree, status = 'PASS' }) {
  const timing = { file: `t${index}.test.js`, duration_ms: 10, status, assertions: { status: 'OBSERVED', total: 1, passed: 1, failed: 0, skipped: 0 } };
  return {
    schema: 'dhpk.test-timing.v1',
    source_commit: SYNTHETIC,
    ...(tree ? { source_tree: tree } : {}),
    ci: { run_id: String(runId), run_attempt: String(attempt), head_sha: PR_HEAD },
    runner: { command: 'node tests/run-all.js', jobs: 4, mode: 'parallel', shard_index: index, shard_count: FULL_SHARD_COUNT },
    duration_ms: 10,
    totals: { files: 1, failed: 0 },
    suites: {
      smoke: { status: 'OBSERVED', files: 0, assertions: { total: 0, passed: 0, failed: 0, skipped: 0 } },
      full_suite: { status: 'OBSERVED', files: 1, assertions: { total: 1, passed: 1, failed: 0, skipped: 0 } },
    },
    files: [timing],
    jobs: [{ worker_index: 0, duration_ms: 10, status: 'PASS', files: [timing] }],
  };
}

// Everything the GitHub API would return for one release, as plain data that a case can change.
function releaseParts(repository, { attempt = 2 } = {}) {
  const trustedRun = {
    id: 700, name: 'CI', head_sha: PR_HEAD, status: 'completed', conclusion: 'success', run_attempt: attempt,
    path: CI_PATH, event: 'pull_request', head_branch: 'develop',
    repository: { full_name: REPO }, head_repository: { full_name: REPO }, html_url: `https://github.com/${REPO}/actions/runs/700`,
  };
  return {
    pulls: [{ number: 33, merged_at: '2026-12-16T01:45:49Z', base: { ref: 'main' }, head: { ref: 'develop', sha: PR_HEAD, repo: { full_name: REPO } }, merge_commit_sha: repository.commit }],
    runs: [trustedRun],
    plan: { mode: 'full', identities: { headSha: PR_HEAD, checkoutSha: SYNTHETIC, checkoutTree: repository.tree, baseRef: 'main' } },
    shards: Array.from({ length: FULL_SHARD_COUNT }, (_, index) => shardReport({ index, runId: 700, attempt, tree: repository.tree })),
    planArtifact: `dhpk-ci-plan-700-${attempt}`,
    shardArtifacts: Array.from({ length: FULL_SHARD_COUNT }, (_, index) => timingName(700, attempt, index)),
  };
}

// A null entry in shardArtifacts leaves that shard's artifact out of the listing.
function releaseTables(commit, parts) {
  const artifacts = [
    { id: 6000, name: parts.planArtifact, expired: false },
    ...parts.shardArtifacts.map((name, index) => name && { id: 6001 + index, name, expired: false }).filter(Boolean),
  ];
  const json = {
    [page(`repos/${REPO}/commits/${commit}/pulls`, 1)]: parts.pulls,
    [artifactsEndpoint(700)]: { total_count: artifacts.length, artifacts },
  };
  for (let number = 1; number <= Math.max(1, Math.ceil(parts.runs.length / 100)); number += 1) {
    json[page(`repos/${REPO}/actions/runs?head_sha=${PR_HEAD}`, number)] = {
      total_count: parts.runs.length, workflow_runs: parts.runs.slice((number - 1) * 100, number * 100),
    };
  }
  const bytes = { [zipEndpoint(6000)]: zipOf({ [PLAN_ENTRY]: JSON.stringify(parts.plan) }) };
  parts.shards.forEach((report, index) => {
    bytes[zipEndpoint(6001 + index)] = zipOf({ 'dhpk-test-timing.json': JSON.stringify(report) });
  });
  return { json, bytes };
}

// Runs one release check; a case may change the parts, the repository or the adapter tables.
function evidenceFor({ change = () => {}, extraTestFile = false, commit, github } = {}) {
  const repository = makeRepository(extraTestFile);
  try {
    const tagged = commit || repository.commit;
    const parts = releaseParts(repository);
    parts.pulls[0].merge_commit_sha = tagged;
    change(parts, repository);
    return releaseEvidence({
      repo: REPO, commit: tagged, root: repository.root, github: github || memoryAdapter(releaseTables(tagged, parts)),
    });
  } finally {
    fs.rmSync(repository.root, { recursive: true, force: true });
  }
}

const asRejected = (reason, pattern) => (result) => {
  assert.strictEqual(result.accepted, false, JSON.stringify(result));
  assert.strictEqual(result.reason, reason, result.detail);
  if (pattern) assert.match(result.detail, pattern);
};

const untrusted = (field, value) => ({ change: (parts) => { Object.assign(parts.runs[0], field === 'head_repository' || field === 'repository' ? { [field]: { full_name: value } } : { [field]: value }); } });

// One case per rejection reason; the test below proves this table is the whole list.
const REASON_CASES = {
  'github-unavailable': () => evidenceFor({ github: memoryAdapter({ json: {}, bytes: {} }) }),
  'no-release-pr': () => evidenceFor({ change: (parts) => { parts.pulls[0].merge_commit_sha = 'e'.repeat(40); } }),
  'no-ci-run': () => evidenceFor({ change: (parts) => { parts.runs = []; } }),
  'untrusted-run': () => evidenceFor(untrusted('event', 'push')),
  'run-not-successful': () => evidenceFor({ change: (parts) => { parts.runs[0].conclusion = 'failure'; } }),
  'plan-missing': () => evidenceFor({ change: (parts) => { parts.planArtifact = 'dhpk-ci-plan-700-1'; } }),
  'plan-invalid': () => evidenceFor({ change: (parts) => { parts.plan.identities.headSha = 'f'.repeat(40); } }),
  'plan-not-full': () => evidenceFor({ change: (parts) => { parts.plan.mode = 'light'; } }),
  'tree-not-recorded': () => evidenceFor({ change: (parts) => { delete parts.plan.identities.checkoutTree; } }),
  'tree-mismatch': () => evidenceFor({ change: (parts) => { parts.plan.identities.checkoutTree = 'a'.repeat(40); } }),
  'checkout-mismatch': () => evidenceFor({ change: (parts, repository) => {
    repository.git('commit', '--no-verify', '-q', '--allow-empty', '-m', 'later');
  } }),
  'shards-incomplete': () => evidenceFor({ extraTestFile: true }),
};

test('every rejection reason has a case, and each case returns that reason', () => {
  assert.deepStrictEqual(Object.keys(REASON_CASES).sort(), [...REJECTION_REASONS].sort());
  for (const [reason, runCase] of Object.entries(REASON_CASES)) asRejected(reason)(runCase());
});

test('a complete, trusted, full-suite run for the exact tree is accepted with its run attempt and tree', () => {
  const repository = makeRepository();
  try {
    const github = memoryAdapter(releaseTables(repository.commit, releaseParts(repository)));
    const result = releaseEvidence({ repo: REPO, commit: repository.commit, root: repository.root, github });
    assert.strictEqual(result.accepted, true, JSON.stringify(result));
    assert.deepStrictEqual(result.run, { id: 700, attempt: 2, url: `https://github.com/${REPO}/actions/runs/700` });
    assert.strictEqual(result.pull.number, 33);
    assert.strictEqual(result.pull.headSha, PR_HEAD);
    assert.strictEqual(result.tree, repository.tree);
  } finally {
    fs.rmSync(repository.root, { recursive: true, force: true });
  }
});

test('a run from a fork, another workflow, another event or another repository is untrusted and names the field', () => {
  const cases = [
    ['head_repository', 'attacker/dhpk'],
    ['path', '.github/workflows/other.yml'],
    ['event', 'pull_request_target'],
    ['repository', 'attacker/dhpk'],
    ['head_branch', 'feature/x'],
  ];
  for (const [field, value] of cases) {
    asRejected('untrusted-run', new RegExp(field))(evidenceFor(untrusted(field, value)));
  }
});

test('a newer fork run does not displace the trusted run, and a newer failed trusted run rejects', () => {
  const forkRun = (parts) => ({ ...parts.runs[0], id: 900, head_repository: { full_name: 'attacker/dhpk' }, conclusion: 'failure' });
  const accepted = evidenceFor({ change: (parts) => { parts.runs.push(forkRun(parts)); } });
  assert.strictEqual(accepted.accepted, true, JSON.stringify(accepted));
  assert.strictEqual(accepted.run.id, 700);
  asRejected('run-not-successful')(evidenceFor({ change: (parts) => { parts.runs.push({ ...parts.runs[0], id: 900, conclusion: 'failure' }); } }));
});

test('the plan of an older run attempt is ignored', () => {
  asRejected('plan-missing', /dhpk-ci-plan-700-2/)(evidenceFor({ change: (parts) => { parts.planArtifact = 'dhpk-ci-plan-700-1'; } }));
});

test('one shard that tested another tree, or recorded none, rejects', () => {
  asRejected('tree-mismatch', /shard 3/)(evidenceFor({ change: (parts) => { parts.shards[3].source_tree = 'a'.repeat(40); } }));
  asRejected('tree-not-recorded', /shard 3/)(evidenceFor({ change: (parts) => { delete parts.shards[3].source_tree; } }));
});

test('a shard artifact that is missing or a shard that failed rejects as incomplete', () => {
  asRejected('shards-incomplete', /shard 5/)(evidenceFor({ change: (parts) => { parts.shardArtifacts[5] = null; } }));
  asRejected('shards-incomplete')(evidenceFor({ change: (parts) => { parts.shards[2] = shardReport({ index: 2, runId: 700, attempt: 2, tree: parts.plan.identities.checkoutTree, status: 'FAIL' }); } }));
});

test('a tagged test file that no shard reported rejects', () => {
  asRejected('shards-incomplete', /extra\.test\.js/)(evidenceFor({ extraTestFile: true }));
});

test('a commit that is not in the checkout reports the checkout, not a tree comparison', () => {
  asRejected('checkout-mismatch')(evidenceFor({ commit: 'b'.repeat(40) }));
});

test('ambient GIT_DIR and GIT_WORK_TREE do not redirect the checkout reads', () => {
  const repository = makeRepository();
  const other = makeRepository(true);
  const github = memoryAdapter(releaseTables(repository.commit, releaseParts(repository)));
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  try {
    process.env.GIT_DIR = path.join(other.root, '.git');
    process.env.GIT_WORK_TREE = other.root;
    const result = releaseEvidence({ repo: REPO, commit: repository.commit, root: repository.root, github });
    assert.strictEqual(result.accepted, true, JSON.stringify(result));
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    fs.rmSync(repository.root, { recursive: true, force: true });
    fs.rmSync(other.root, { recursive: true, force: true });
  }
});

test('the git child environment drops every GIT_ variable and disables replace objects', () => {
  const env = gitEnvironment({ PATH: '/bin', GIT_DIR: 'x', GIT_INDEX_FILE: 'y', GIT_NO_REPLACE_OBJECTS: '0' });
  assert.deepStrictEqual(env, { PATH: '/bin', GIT_NO_REPLACE_OBJECTS: '1' });
});

test('the newest trusted run is found past the first page of runs', () => {
  const result = evidenceFor({
    change: (parts) => {
      const filler = Array.from({ length: 100 }, (_, index) => ({ ...parts.runs[0], id: 100 + index, name: 'Other workflow' }));
      parts.runs = [...filler, ...parts.runs];
    },
  });
  assert.strictEqual(result.accepted, true, JSON.stringify(result));
  assert.strictEqual(result.run.id, 700);
});

run('ci-evidence');
