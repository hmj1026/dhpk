'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { zipOf } = require('./_lib/zip-of');
const { memoryAdapter } = require('./_lib/memory-gh-adapter');
const { MACOS_INSTALLER_FILES } = require('./_lib/macos-installer-files');
const planModule = require('../scripts/lib/ci-plan');
const { FULL_SHARD_COUNT } = require('../scripts/lib/ci-plan');
const { ciRunForHead, releaseEvidence, gitEnvironment, REJECTION_REASONS } = require('../scripts/lib/ci-evidence');
const { createReporter } = require('../scripts/ci/_lib/report');

// --- evidence ---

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

// --- plan ---

const { createCiPlan, validateCiPlan, verifyCiResults, FULL_SHARD_COUNT: PLAN_FULL_SHARD_COUNT } = planModule;
const CI_PLAN_CLI = path.join(__dirname, '..', 'scripts/ci/ci-plan.js');

// Builds a temporary repository with a base commit and a head commit and hands the plan inputs to check.
function withRepo({ base = {}, change, baseRef = 'develop' }, check) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ci-plan-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const write = (file, content = 'text\n') => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    write('tests/fixture.test.js', '// fixture\n');
    Object.entries(base).forEach(([file, content]) => write(file, content));
    git('add', '-A');
    git('commit', '--no-verify', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    change({ root, write, git, remove: (file) => fs.rmSync(path.join(root, file)) });
    git('add', '-A');
    git('commit', '--no-verify', '-qm', 'head', '--allow-empty');
    const headSha = git('rev-parse', 'HEAD');
    const inputs = { root, baseSha, headSha, checkoutSha: headSha, baseRef };
    return check({ ...inputs, git, write, plan: createCiPlan(inputs), inputs });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const planFor = (base, change, baseRef) => withRepo({ base, change, baseRef }, ({ plan }) => plan);
const edit = (...files) => ({ write }) => files.forEach((file) => write(file, 'changed\n'));
const exists = (...files) => Object.fromEntries(files.map((file) => [file, 'before\n']));

function assertLight(plan) {
  assert.strictEqual(plan.mode, 'light');
  assert.strictEqual(plan.reason, 'prose-only');
  assert.deepStrictEqual(plan.requiredJobs, ['preflight', 'tests', 'validate', 'lint']);
  assert.deepStrictEqual(plan.skippedJobs, ['macos-installer', 'release-rehearsal']);
  assert.deepStrictEqual(plan.testFiles, []);
  assert.strictEqual(plan.shardCount, 0);
}

function assertFull(plan, { macos, reason }) {
  assert.strictEqual(plan.mode, 'full');
  assert.strictEqual(plan.shardCount, PLAN_FULL_SHARD_COUNT);
  assert.strictEqual(plan.requiredJobs.includes('macos-installer'), macos, `macOS for ${plan.reason}`);
  assert.ok(plan.requiredJobs.includes('tests'));
  assert.match(plan.reason, reason);
}

test('the plan module exports exactly the plan interface and no test imports a path helper', () => {
  assert.deepStrictEqual(Object.keys(planModule).sort(), ['FULL_SHARD_COUNT', 'createCiPlan', 'isProsePath', 'validateCiPlan', 'verifyCiResults']);
  const exported = new Set(Object.keys(planModule));
  for (const file of fs.readdirSync(__dirname).filter((name) => name.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    for (const match of source.matchAll(/const \{([^}]*)\} = require\('\.\.\/scripts\/lib\/ci-plan'\)/g)) {
      const names = match[1].split(',').map((name) => name.trim()).filter(Boolean);
      assert.deepStrictEqual(names.filter((name) => !exported.has(name)), [], `${file} imports a helper the plan module does not export`);
    }
  }
});

test('a docs-only change is light and skips tests and macOS', () => {
  assertLight(planFor(exists('docs/guide.md'), edit('docs/guide.md')));
});

test('a changelog fragment alone and the root README, RELEASE and CHANGELOG files are light', () => {
  assertLight(planFor({}, edit('changelog.d/fix-thing.md')));
  assertLight(planFor(exists('README.md', 'RELEASE.zh-TW.md', 'CHANGELOG.md'), edit('README.md', 'RELEASE.zh-TW.md', 'CHANGELOG.md')));
});

test('docs plus one script is full and the reason names the script', () => {
  const plan = planFor(exists('docs/guide.md', 'scripts/tool.js'), edit('docs/guide.md', 'scripts/tool.js'));
  assertFull(plan, { macos: false, reason: /^non-prose-path: scripts\/tool\.js$/ });
});

test('a rename from scripts into docs is full because the old side is code', () => {
  const plan = planFor(exists('scripts/notes.md'), ({ git, write }) => {
    write('docs/notes.md', 'before\n');
    git('rm', '-q', 'scripts/notes.md');
  });
  assertFull(plan, { macos: false, reason: /^non-prose-path: scripts\/notes\.md$/ });
  assert.deepStrictEqual(plan.files, ['docs/notes.md', 'scripts/notes.md']);
});

test('a rename inside docs is light and reports both sides', () => {
  const plan = planFor(exists('docs/old.md'), ({ git }) => git('mv', 'docs/old.md', 'docs/new.md'));
  assertLight(plan);
  assert.deepStrictEqual(plan.files, ['docs/new.md', 'docs/old.md']);
});

test('canonical content, project policy and the glossary are full', () => {
  for (const file of ['skills/demo/SKILL.md', 'agents/demo.md', 'rules/demo.md', 'modules/demo/README.md', 'CLAUDE.md', 'GLOSSARY.md']) {
    assertFull(planFor(exists(file), edit(file)), { macos: false, reason: new RegExp(`^non-prose-path: ${file.replace(/\./g, '\\.')}$`) });
  }
});

test('an unreferenced script or workflow is full', () => {
  assertFull(planFor(exists('scripts/lib/unowned.js'), edit('scripts/lib/unowned.js')), { macos: false, reason: /^non-prose-path: / });
  assertFull(planFor(exists('.github/workflows/other.yml'), edit('.github/workflows/other.yml')), { macos: false, reason: /^non-prose-path: / });
});

test('no changed path makes a develop pull request wait for macOS', () => {
  const files = [
    ...MACOS_INSTALLER_FILES.map((entry) => entry.file), 'skills/harness-setup/SKILL.md', '.github/workflows/ci.yml',
    'scripts/hooks/pre-bash-guard.sh', 'scripts/install/macos.sh', 'scripts/lib/skill-resource-sync.js', 'modules/demo/scripts/run.sh',
  ];
  assertFull(planFor(exists(...files), edit(...files)), { macos: false, reason: /^non-prose-path: / });
  assertFull(planFor(exists(...files), edit(...files), 'main'), { macos: true, reason: /^release-base$/ });
});

test('a base other than develop is full with macOS', () => {
  for (const baseRef of ['release/x', 'feature/y']) {
    assertFull(planFor(exists('docs/guide.md'), edit('docs/guide.md'), baseRef), { macos: true, reason: /^non-develop-base: / });
  }
});

test('a symlink or submodule under docs or changelog.d is full', () => {
  const link = planFor({}, ({ root }) => {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.symlinkSync('../scripts/tool.js', path.join(root, 'docs/link.md'));
  });
  assertFull(link, { macos: false, reason: /^non-regular-file: docs\/link\.md$/ });
  const submodule = planFor({}, ({ root }) => {
    const nested = path.join(root, 'changelog.d/sub');
    fs.mkdirSync(nested, { recursive: true });
    const inner = (...args) => execFileSync('git', ['-C', nested, ...args], { stdio: 'pipe' });
    inner('init', '-q');
    inner('-c', 'user.email=t@example.invalid', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'inner');
  });
  assertFull(submodule, { macos: false, reason: /^non-regular-file: changelog\.d\/sub$/ });
});

test('a reference inside a binary file under tests is found', () => {
  const plan = planFor({ ...exists('docs/guide.md'), 'tests/fixture.bin': Buffer.concat([Buffer.from([0, 1, 0]), Buffer.from('docs/guide.md'), Buffer.from([0, 2])]) }, edit('docs/guide.md'));
  assert.match(plan.reason, /^referenced-path: docs\/guide\.md is named in tests\/fixture\.bin$/);
});

test('a main base is always full with macOS and the release rehearsal', () => {
  const plan = planFor(exists('docs/guide.md'), edit('docs/guide.md'), 'main');
  assertFull(plan, { macos: true, reason: /^release-base$/ });
  assert.ok(plan.requiredJobs.includes('release-rehearsal'));
});

test('an unavailable diff is full, with macOS only on a release base', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs }) => {
    for (const [baseRef, macos] of [['develop', false], ['main', true]]) {
      const plan = createCiPlan({ ...inputs, baseSha: 'f'.repeat(40), baseRef });
      assertFull(plan, { macos, reason: /^diff-unavailable$/ });
      assert.ok(plan.diffError.length > 0);
    }
  });
});

test('an empty diff is full', () => {
  assertFull(planFor(exists('docs/guide.md'), () => {}), { macos: false, reason: /^empty-diff$/ });
});

test('a deleted file and a type change cannot be judged and are full', () => {
  const deleted = planFor(exists('docs/guide.md'), ({ remove }) => remove('docs/guide.md'));
  assertFull(deleted, { macos: false, reason: /^unexpressible-change: D docs\/guide\.md$/ });
  const typeChange = planFor(exists('docs/guide.md'), ({ root, remove }) => {
    remove('docs/guide.md');
    fs.symlinkSync('elsewhere', path.join(root, 'docs/guide.md'));
  });
  assertFull(typeChange, { macos: false, reason: /^unexpressible-change: T docs\/guide\.md$/ });
});

test('a docs file whose path appears under tests, scripts or .github is full and the reason names both', () => {
  const base = { ...exists('docs/configuration.md'), 'tests/reader.test.js': "read('docs/configuration.md');\n" };
  assertFull(planFor(base, edit('docs/configuration.md')), {
    macos: false, reason: /^referenced-path: docs\/configuration\.md is named in tests\/reader\.test\.js$/,
  });
  for (const holder of ['scripts/lib/pack.js', '.github/workflows/ci.yml']) {
    const plan = planFor({ ...exists('docs/configuration.md'), [holder]: "'docs/configuration.md'\n" }, edit('docs/configuration.md'));
    assert.match(plan.reason, new RegExp(`is named in ${holder.replace(/[./]/g, '\\$&')}$`));
  }
});

test('a file name found under tests is full, but a generic name is matched by path only', () => {
  const named = planFor({ ...exists('docs/guide.md'), 'scripts/lint.js': "check('guide.md');\n" }, edit('docs/guide.md'));
  assert.match(named.reason, /^referenced-path: docs\/guide\.md is named in scripts\/lint\.js$/);
  assertLight(planFor({ ...exists('docs/README.md'), 'scripts/lint.js': "check('README.md');\n" }, edit('docs/README.md')));
  const byPath = planFor({ ...exists('docs/README.md'), 'scripts/lint.js': "check('docs/README.md');\n" }, edit('docs/README.md'));
  assert.match(byPath.reason, /^referenced-path: docs\/README\.md /);
});

test('references outside tests, scripts and .github do not force full', () => {
  assertLight(planFor({ ...exists('docs/guide.md'), 'skills/demo/SKILL.md': 'see docs/guide.md\n' }, edit('docs/guide.md')));
});

test('the reference scan reads the head commit, not the working tree', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs, write }) => {
    write('tests/late.test.js', "read('docs/guide.md');\n");
    assertLight(createCiPlan(inputs));
  });
  withRepo({ base: { ...exists('docs/guide.md'), 'tests/reader.test.js': "read('docs/guide.md');\n" }, change: ({ write }) => {
    write('docs/guide.md', 'changed\n');
    write('tests/reader.test.js', '// the reference is gone\n');
  } }, ({ plan }) => assert.match(plan.reason, /^non-prose-path: tests\/reader\.test\.js$/));
});

test('a head that adds the reference together with the doc change is full', () => {
  const plan = planFor(exists('docs/guide.md'), ({ write }) => {
    write('docs/guide.md', 'changed\n');
    write('scripts/new.js', "'docs/guide.md'\n");
  });
  assert.match(plan.reason, /^non-prose-path: scripts\/new\.js$/);
});

test('the reason names the first path in sorted order that forced full', () => {
  const plan = planFor(exists('scripts/b.js', 'rules/a.md', 'docs/c.md'), edit('scripts/b.js', 'rules/a.md', 'docs/c.md'));
  assert.strictEqual(plan.reason, 'non-prose-path: rules/a.md');
});

test('validate accepts the authoritative plan and rejects a plan that claims light for a script', () => {
  withRepo({ base: exists('scripts/tool.js'), change: edit('scripts/tool.js') }, ({ inputs, plan }) => {
    assert.strictEqual(validateCiPlan(plan, inputs).ok, true);
    const forged = { ...plan, mode: 'light', reason: 'prose-only', requiredJobs: ['preflight', 'tests', 'validate', 'lint'], skippedJobs: ['macos-installer', 'release-rehearsal'], testFiles: [], shardCount: 0 };
    const result = validateCiPlan(forged, inputs);
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.some((error) => /plan mode does not match the authoritative plan/.test(error)));
    const wrongIdentity = validateCiPlan(plan, { ...inputs, headSha: 'e'.repeat(40) });
    assert.ok(wrongIdentity.errors.some((error) => /identity headSha does not match/.test(error)));
    const wrongCheckout = validateCiPlan({ ...plan, identities: { ...plan.identities, checkoutSha: 'c'.repeat(40) } }, { ...inputs, checkoutSha: 'c'.repeat(40) });
    assert.ok(wrongCheckout.errors.some((error) => /checkout identity does not match git HEAD/.test(error)));
  });
});

test('the plan records the tree of the checkout commit, and null when that commit is unknown', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs, plan, git }) => {
    assert.strictEqual(plan.identities.checkoutTree, git('rev-parse', 'HEAD^{tree}'));
    assert.match(plan.identities.checkoutTree, /^[0-9a-f]{40}$/);
    assert.strictEqual(createCiPlan({ ...inputs, checkoutSha: 'f'.repeat(40) }).identities.checkoutTree, null);
  });
});

test('validate rejects a null or different recorded tree once a root is given', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs, plan }) => {
    assert.strictEqual(validateCiPlan(plan, inputs).ok, true);
    for (const checkoutTree of [null, 'a'.repeat(40)]) {
      const result = validateCiPlan({ ...plan, identities: { ...plan.identities, checkoutTree } }, inputs);
      assert.strictEqual(result.ok, false, String(checkoutTree));
      assert.ok(result.errors.some((error) => /checkout tree/.test(error)), result.errors.join('; '));
    }
  });
});

test('validate rejects malformed plans without reading missing fields', () => {
  for (const plan of [null, {}, { schema: 'dhpk.ci-plan.v1', mode: 'selected' }]) {
    assert.strictEqual(validateCiPlan(plan, {}).ok, false);
  }
});

test('aggregate accepts only explicitly skipped jobs for a light plan', () => {
  withRepo({ base: exists('docs/guide.md'), change: edit('docs/guide.md') }, ({ inputs, plan }) => {
    const skipped = { 'macos-installer': 'skipped', 'release-rehearsal': 'skipped' };
    const passing = { preflight: 'success', tests: 'success', validate: 'success', lint: 'success', ...skipped };
    assert.strictEqual(verifyCiResults(plan, passing, inputs).ok, true);
    assert.strictEqual(verifyCiResults(plan, { ...passing, tests: 'skipped' }, inputs).ok, false);
    assert.strictEqual(verifyCiResults(plan, { ...passing, lint: 'cancelled' }, inputs).ok, false);
    assert.strictEqual(verifyCiResults(plan, { ...passing, extra: 'success' }, inputs).ok, false);
  });
});

function cli(cwd, args, env = {}) {
  return spawnSync(process.execPath, [CI_PLAN_CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
}

const planArgs = ({ baseSha, headSha }, baseRef = 'develop') => ['--base-sha', baseSha, '--head-sha', headSha, '--checkout-sha', headSha, '--base-ref', baseRef];

test('plan CLI writes the plan to a file, bounded routing outputs and a summary with the reason', () => {
  withRepo({ base: exists('scripts/hooks/guard.sh'), change: edit('scripts/hooks/guard.sh') }, ({ root, inputs }) => {
    const out = path.join(root, '..', `plan-${path.basename(root)}.json`);
    const output = `${out}.output`;
    const summary = `${out}.summary`;
    try {
      const result = cli(root, ['plan', ...planArgs(inputs), '--out', out, '--github-output', output, '--summary', summary]);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(JSON.parse(fs.readFileSync(out, 'utf8')).mode, 'full');
      assert.strictEqual(
        fs.readFileSync(output, 'utf8'),
        'mode=full\nmacos=false\n',
      );
      assert.match(fs.readFileSync(summary, 'utf8'), /Reason: non-prose-path: scripts\/hooks\/guard\.sh/);
    } finally {
      for (const file of [out, output, summary]) fs.rmSync(file, { force: true });
    }
    const orphan = cli(root, ['plan', ...planArgs(inputs), '--github-output', output]);
    assert.strictEqual(orphan.status, 2);
    assert.match(orphan.stderr, /--github-output requires --out/);
  });
});

test('a plan over 128 KiB stays in its file and the routing outputs stay bounded', () => {
  const retired = (index) => `dist/claude-marketplace/package/modules/retired-output/retired-${String(index).padStart(4, '0')}.json`;
  const base = Object.fromEntries(Array.from({ length: 3000 }, (_, index) => [retired(index), '{}\n']));
  withRepo({ base, change: ({ remove }) => Array.from({ length: 3000 }, (_, index) => remove(retired(index))) }, ({ root, inputs }) => {
    const out = path.join(root, '..', `large-${path.basename(root)}.json`);
    const output = `${out}.output`;
    try {
      const result = cli(root, ['plan', ...planArgs(inputs), '--out', out, '--github-output', output]);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, '');
      assert.ok(fs.statSync(out).size > 131072, 'the fixture plan must exceed 128 KiB');
      assert.ok(fs.statSync(output).size < 1024, 'job outputs must contain only bounded routing metadata');
    } finally {
      fs.rmSync(out, { force: true });
      fs.rmSync(output, { force: true });
    }
  });
});

test('text in the pull request body has no effect on the plan', () => {
  withRepo({ base: exists('scripts/install/macos.sh'), change: edit('scripts/install/macos.sh') }, ({ root, inputs }) => {
    const event = path.join(root, '..', `event-${path.basename(root)}.json`);
    const body = '```dhpk-ci-classification\n{"baseSha":"x","headSha":"y","entries":[{"path":"scripts/install/macos.sh","kind":"wording","reason":"prose"}]}\n```';
    fs.writeFileSync(event, JSON.stringify({ pull_request: { body } }));
    try {
      const result = cli(root, ['plan', ...planArgs(inputs)], { GITHUB_EVENT_PATH: event });
      assert.strictEqual(result.status, 0, result.stderr);
      const plan = JSON.parse(result.stdout);
      assertFull(plan, { macos: false, reason: /^non-prose-path: scripts\/install\/macos\.sh$/ });
    } finally {
      fs.rmSync(event, { force: true });
    }
  });
});

test('validate CLI passes a matching plan and fails identity, forged mode and dirty checkouts', () => {
  withRepo({ base: exists('scripts/tool.js'), change: edit('scripts/tool.js') }, ({ root, inputs, plan, write }) => {
    const planPath = path.join(root, '..', `validate-${path.basename(root)}.json`);
    fs.writeFileSync(planPath, JSON.stringify(plan));
    try {
      const args = ['validate', '--plan', planPath, ...planArgs(inputs)];
      const ok = cli(root, args);
      assert.strictEqual(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /PASS: CI plan is valid/);
      write('untracked.txt', 'dirt\n');
      const dirty = cli(root, [...args, '--require-clean']);
      assert.strictEqual(dirty.status, 1);
      assert.match(dirty.stderr, /source checkout must be clean/);
      fs.rmSync(path.join(root, 'untracked.txt'));
      assert.strictEqual(cli(root, [...args, '--require-clean']).status, 0);
      fs.writeFileSync(planPath, JSON.stringify({ ...plan, mode: 'light' }));
      assert.strictEqual(cli(root, args).status, 1);
      assert.match(cli(root, ['plan', ...planArgs(inputs), '--require-clean']).stderr, /only supported by validate/);
    } finally {
      fs.rmSync(planPath, { force: true });
    }
  });
});

test('ci-plan CLI: --help and -h print usage and exit 0 without requiring plan inputs', () => {
  for (const flag of ['--help', '-h']) {
    const result = spawnSync(process.execPath, [CI_PLAN_CLI, flag], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /usage: node scripts\/ci\/ci-plan\.js/);
    assert.match(result.stdout, /tests\/run-all\.js discovers every tests\/\*\*\/\*\.test\.js except _lib\/ and on-demand\//);
    assert.match(result.stdout, /light for prose-only changes, full for everything else/);
    assert.doesNotMatch(result.stdout, /classification/);
  }
});

test('ci-plan CLI: unknown command still fails with exit 2', () => {
  const result = spawnSync(process.execPath, [CI_PLAN_CLI, 'bogus'], { encoding: 'utf8' });
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /unknown command|ci-plan:/);
});

// --- report ---

// Behavioral guard for scripts/ci/_lib/report.js — the shared WARN/ERROR
// reporter every CI validator builds on. Proves: warn() is non-blocking by
// default but promotes to an error under strict; err() always blocks;
// done() exits non-zero iff errors accumulated (0 for warn-only, non-strict).
//
// done() calls process.exit() directly, so we temporarily stub process.exit
// to capture the code instead of killing the test runner.

const NOOP = () => {};

function callDoneCapturingExit(reporter, okMsg) {
  const originalExit = process.exit;
  const originalLog = console.log;
  const originalErr = console.error;
  let code = null;
  process.exit = (c) => {
    code = c;
    throw new Error('__EXIT__');
  };
  console.log = NOOP;
  console.error = NOOP;
  try {
    reporter.done(okMsg);
  } catch (e) {
    if (e.message !== '__EXIT__') throw e;
  } finally {
    process.exit = originalExit;
    console.log = originalLog;
    console.error = originalErr;
  }
  return code; // null means process.exit was never called
}

test('no findings — done() does not exit', () => {
  const r = createReporter('t', { strict: false });
  const code = callDoneCapturingExit(r, 'ok');
  assert.strictEqual(code, null);
});

test('err() forces done() to exit(1)', () => {
  const r = createReporter('t', { strict: false });
  r.err('something broke');
  const code = callDoneCapturingExit(r, 'ok');
  assert.strictEqual(code, 1);
});

test('warn() is non-blocking by default (non-strict)', () => {
  const r = createReporter('t', { strict: false });
  r.warn('a style nit');
  const code = callDoneCapturingExit(r, 'ok');
  assert.strictEqual(code, null, 'warn-only, non-strict must not fail the run');
});

test('warn() is promoted to a blocking error under strict', () => {
  const r = createReporter('t', { strict: true });
  r.warn('a style nit');
  const code = callDoneCapturingExit(r, 'ok');
  assert.strictEqual(code, 1, 'warn-only, strict must fail the run');
});

test('strict resolves from opts.strict override, ignoring argv/env', () => {
  const r = createReporter('t', { strict: true });
  assert.strictEqual(r.strict, true);
});

test('multiple err() calls all accumulate toward a single exit(1)', () => {
  const r = createReporter('t', { strict: false });
  r.err('first');
  r.err('second');
  const code = callDoneCapturingExit(r, 'ok');
  assert.strictEqual(code, 1);
});

run('ci-plan');
