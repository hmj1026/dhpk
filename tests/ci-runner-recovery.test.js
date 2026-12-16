'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { createCiPlan, verifyCiResults } = require('../scripts/lib/ci-plan');
const {
  MINIMUM_RUNNER_WAIT_MS,
  CI_WORKFLOW_PATH,
  projectJobEvidence,
  classifyJobOutcome,
  evaluateRunnerRecovery,
  loadCiRunnerEvidence,
} = require('../scripts/lib/ci-runner-recovery');

const ROOT = path.join(__dirname, '..');
const RECOVERY_WORKFLOW = path.join(ROOT, '.github/workflows/ci-runner-recovery.yml');
const CI_WORKFLOW = path.join(ROOT, '.github/workflows/ci.yml');
const CI_PLAN_CLI = path.join(ROOT, 'scripts/ci/ci-plan.js');
const RUN_ID = 47132669573;

// The plan needs two real commits; a throwaway repository supplies them, so a shallow or merge-commit
// checkout (CI) behaves like a local one.
const PLAN_REPOSITORY = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ci-runner-plan-'));
process.on('exit', () => fs.rmSync(PLAN_REPOSITORY, { recursive: true, force: true }));
const planGit = (...args) => execFileSync('git', ['-C', PLAN_REPOSITORY, ...args], { encoding: 'utf8' }).trim();
planGit('init', '-q');
planGit('config', 'user.email', 'test@example.invalid');
planGit('config', 'user.name', 'Test');
planGit('config', 'commit.gpgsign', 'false');
planGit('commit', '--allow-empty', '--no-verify', '-qm', 'base');
const BASE_SHA = planGit('rev-parse', 'HEAD');
planGit('commit', '--allow-empty', '--no-verify', '-qm', 'head');
const HEAD_SHA = planGit('rev-parse', 'HEAD');

function runFixture(overrides = {}) {
  return {
    id: RUN_ID,
    run_attempt: 1,
    workflow_id: 824,
    path: CI_WORKFLOW_PATH,
    event: 'pull_request',
    conclusion: 'failure',
    head_sha: 'head-sha',
    head_branch: 'issue-1726',
    head_repository: { full_name: 'hmj1026/dhpk', owner: { login: 'hmj1026' } },
    pull_requests: [],
    ...overrides,
  };
}

function cancelledWithoutRunner(overrides = {}) {
  return {
    name: 'macOS installer harness',
    conclusion: 'cancelled',
    runner_id: 0,
    runner_name: '',
    steps: [],
    created_at: '2026-12-03T00:00:00.000Z',
    completed_at: new Date(Date.parse('2026-12-03T00:00:00.000Z') + MINIMUM_RUNNER_WAIT_MS).toISOString(),
    ...overrides,
  };
}

function aggregateFailure(overrides = {}) {
  return {
    name: 'Validate harness assets',
    conclusion: 'failure',
    steps: [{ name: 'Verify plan-bound required jobs' }],
    ...overrides,
  };
}

function recoveryDecision({ run = runFixture(), jobs = [cancelledWithoutRunner(), aggregateFailure()], ...overrides } = {}) {
  return evaluateRunnerRecovery({
    run,
    jobs,
    pullRequestNumber: 1726,
    pullRequestHeadSha: 'head-sha',
    newerRunExists: false,
    currentRunPresent: true,
    ...overrides,
  });
}

function fullPlan() {
  return createCiPlan({
    root: PLAN_REPOSITORY,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    checkoutSha: HEAD_SHA,
    baseRef: 'main',
  });
}

function recoveryScript() {
  const workflow = fs.readFileSync(RECOVERY_WORKFLOW, 'utf8');
  const marker = '        script: |\n';
  const start = workflow.indexOf(marker);
  assert.notStrictEqual(start, -1, 'recovery workflow must keep its API-only logic in a github-script block');
  const lines = workflow.slice(start + marker.length).split(/\r?\n/);
  const scriptLines = [];
  for (const line of lines) {
    if (line.trim() && !line.startsWith('          ')) break;
    scriptLines.push(line.startsWith('          ') ? line.slice(10) : '');
  }
  return scriptLines.join('\n');
}

function githubScriptForStep(workflow, id) {
  const start = workflow.indexOf(`- id: ${id}\n`);
  assert.notStrictEqual(start, -1, `workflow must define the ${id} step`);
  const marker = 'script: |\n';
  const markerIndex = workflow.indexOf(marker, start);
  assert.notStrictEqual(markerIndex, -1, `${id} step must use a block github-script`);
  const lines = workflow.slice(markerIndex + marker.length).split(/\r?\n/);
  const scriptLines = [];
  for (const line of lines) {
    if (line.trim() && !line.startsWith('            ')) break;
    scriptLines.push(line.startsWith('            ') ? line.slice(12) : '');
  }
  return scriptLines.join('\n');
}

async function executeRecoveryScript({
  run = runFixture(),
  latestRun = run,
  jobs,
  pullRequestState = 'open',
  latestPullRequestState = pullRequestState,
  pullRequestHeadSha = run.head_sha,
  latestPullRequestHeadSha = pullRequestHeadSha,
  listedPullRequests,
  associatedPullRequests,
  workflowRuns,
  latestWorkflowRuns = workflowRuns,
} = {}) {
  const decisions = [];
  const calls = [];
  const paginateParams = [];
  const activeJobs = jobs || [cancelledWithoutRunner(), aggregateFailure()];
  const activeRuns = workflowRuns || [{ ...run, pull_requests: [] }];
  const finalRuns = latestWorkflowRuns || activeRuns;
  const defaultPr = {
    number: 1726,
    state: 'open',
    head: {
      sha: run.head_sha,
      ref: run.head_branch,
      repo: run.head_repository ? { full_name: run.head_repository.full_name } : null,
    },
  };
  const activeListedPulls = listedPullRequests || [defaultPr];
  const activeAssociatedPulls = associatedPullRequests || [defaultPr];
  let runReads = 0;
  let pullReads = 0;
  let workflowRunReads = 0;

  const rest = {
    pulls: {
      list: async () => ({ data: activeListedPulls }),
      get: async ({ pull_number }) => {
        assert.strictEqual(pull_number, 1726);
        pullReads += 1;
        calls.push('pull');
        return {
          data: {
            state: pullReads === 1 ? pullRequestState : latestPullRequestState,
            head: { sha: pullReads === 1 ? pullRequestHeadSha : latestPullRequestHeadSha },
          },
        };
      },
    },
    actions: {
      getWorkflowRun: async ({ run_id }) => {
        assert.strictEqual(run_id, run.id);
        runReads += 1;
        calls.push('run');
        return { data: runReads === 1 ? run : latestRun };
      },
      listJobsForWorkflowRun: async () => ({ data: { jobs: activeJobs } }),
      listWorkflowRuns: async () => ({ data: { workflow_runs: activeRuns } }),
      reRunWorkflow: async ({ run_id }) => {
        calls.push(`rerun:${run_id}`);
        return { data: { message: 'accepted' } };
      },
    },
    repos: {
      listPullRequestsAssociatedWithCommit: async () => ({ data: activeAssociatedPulls }),
    },
  };

  const github = {
    paginate: async (method, params) => {
      assert.strictEqual(params.per_page, 100, 'all paginated calls must request per_page: 100');
      paginateParams.push({ method, params });
      if (method === rest.pulls.list) {
        calls.push('pulls.list');
        return activeListedPulls;
      }
      if (method === rest.repos.listPullRequestsAssociatedWithCommit) {
        assert.strictEqual(params.commit_sha, run.head_sha);
        calls.push('associated-pull-requests');
        return activeAssociatedPulls;
      }
      if (method === rest.actions.listWorkflowRuns) {
        assert.strictEqual(params.head_sha, run.head_sha, 'listWorkflowRuns must filter by head_sha');
        workflowRunReads += 1;
        calls.push('runs');
        return workflowRunReads === 1 ? activeRuns : finalRuns;
      }
      if (method === rest.actions.listJobsForWorkflowRun) {
        assert.strictEqual(params.run_id, run.id);
        assert.strictEqual(params.filter, 'latest');
        calls.push('jobs');
        return activeJobs;
      }
      throw new Error('unexpected github.paginate method');
    },
    rest,
  };
  const context = { repo: { owner: 'hmj1026', repo: 'dhpk' }, payload: { workflow_run: run } };
  const core = {
    info: (message) => decisions.push({ level: 'info', message }),
    warning: (message) => decisions.push({ level: 'warning', message }),
    setFailed: (message) => decisions.push({ level: 'failed', message }),
  };
  const AsyncFunction = Object.getPrototypeOf(async function empty() {}).constructor;
  await new AsyncFunction('github', 'context', 'core', recoveryScript())(github, context, core);
  return { calls, decisions, paginateParams };
}

test('queue wait threshold is 14 minutes to absorb ~15m hosted-runner drop jitter while rejecting early cancels', () => {
  assert.strictEqual(MINIMUM_RUNNER_WAIT_MS, 14 * 60 * 1000);
  const start = Date.parse('2026-12-03T00:00:00.000Z');
  const dropAt14m55s = cancelledWithoutRunner({
    completed_at: new Date(start + (14 * 60 + 55) * 1000).toISOString(),
  });
  assert.strictEqual(classifyJobOutcome(dropAt14m55s, { superseded: false }), 'never_started');
  assert.strictEqual(recoveryDecision({ jobs: [dropAt14m55s, aggregateFailure()] }).eligible, true);

  const dropAt14m00s = cancelledWithoutRunner();
  assert.strictEqual(classifyJobOutcome(dropAt14m00s, { superseded: false }), 'never_started');
  const decision = recoveryDecision();
  assert.strictEqual(decision.eligible, true);
  assert.strictEqual(decision.classification, 'never_started');

  const earlyCancel = cancelledWithoutRunner({
    completed_at: new Date(start + MINIMUM_RUNNER_WAIT_MS - 1000).toISOString(),
  });
  assert.strictEqual(classifyJobOutcome(earlyCancel, { superseded: false }), 'cancelled_before_start');
  assert.strictEqual(recoveryDecision({ jobs: [earlyCancel, aggregateFailure()] }).eligible, false);
});

test('a newer PR head or newer run classifies runnerless cancellation as superseded', () => {
  assert.strictEqual(classifyJobOutcome(cancelledWithoutRunner(), { superseded: true }), 'superseded');
  const newerHead = recoveryDecision({ pullRequestHeadSha: 'new-head-sha' });
  assert.strictEqual(newerHead.eligible, false);
  assert.strictEqual(newerHead.classification, 'superseded');
  const newerRun = recoveryDecision({ newerRunExists: true });
  assert.strictEqual(newerRun.eligible, false);
  assert.strictEqual(newerRun.classification, 'superseded');
  const inRunResult = verifyCiResults(fullPlan(), {
    preflight: 'success', tests: 'success', validate: 'success',
    'macos-installer': 'cancelled', 'release-rehearsal': 'skipped', lint: 'success',
  }, {}, {
    runId: RUN_ID,
    superseded: true,
    jobs: { 'macos-installer': cancelledWithoutRunner() },
  });
  assert.ok(inRunResult.errors.some((error) => error.includes('RUNNER_JOB_SUPERSEDED')));
  assert.ok(!inRunResult.errors.some((error) => error.includes('RUNNER_NEVER_STARTED')));
});

test('a macOS job that ran and failed or any other job failure cannot trigger recovery', () => {
  const ranAndFailed = cancelledWithoutRunner({
    conclusion: 'failure',
    runner_id: 88,
    runner_name: 'macos-14',
    steps: [{ name: 'Run installer tests', conclusion: 'failure' }],
  });
  assert.strictEqual(classifyJobOutcome(ranAndFailed, { superseded: false }), 'failed');
  assert.strictEqual(recoveryDecision({ jobs: [ranAndFailed, aggregateFailure()] }).eligible, false);
  const failedResult = verifyCiResults(fullPlan(), {
    preflight: 'success', tests: 'success', validate: 'success',
    'macos-installer': 'failure', 'release-rehearsal': 'skipped', lint: 'success',
  }, {}, { superseded: false, jobs: { 'macos-installer': ranAndFailed } });
  assert.ok(failedResult.errors.some((error) => error.includes('REQUIRED_JOB_RAN_AND_FAILED')));

  const anotherJobFailed = { name: 'Preflight', conclusion: 'failure', runner_id: 9, runner_name: 'ubuntu-26.04', steps: [{ name: 'Validate' }] };
  assert.strictEqual(recoveryDecision({ jobs: [cancelledWithoutRunner(), anotherJobFailed, aggregateFailure()] }).eligible, false);
});

test('evaluateRunnerRecovery rejects non-ci.yml workflow paths and duplicate aggregate job names', () => {
  const wrongPath = recoveryDecision({ run: runFixture({ path: '.github/workflows/other.yml' }) });
  assert.strictEqual(wrongPath.eligible, false);
  assert.strictEqual(wrongPath.classification, 'unknown');

  const duplicateFailedAggregate = recoveryDecision({
    jobs: [cancelledWithoutRunner(), aggregateFailure(), aggregateFailure({ conclusion: 'cancelled' })],
  });
  assert.strictEqual(duplicateFailedAggregate.eligible, false);
  assert.strictEqual(duplicateFailedAggregate.classification, 'failed');

  const duplicateMixedAggregate = recoveryDecision({
    jobs: [
      cancelledWithoutRunner(),
      aggregateFailure(),
      { name: 'Validate harness assets', conclusion: 'success', steps: [{ name: 'ok' }] },
    ],
  });
  assert.strictEqual(duplicateMixedAggregate.eligible, false);
  assert.strictEqual(duplicateMixedAggregate.classification, 'failed');
});

test('recovery is blocked at and after attempt three and the required job remains failed', () => {
  for (const runAttempt of [3, 4]) {
    const decision = recoveryDecision({ run: runFixture({ run_attempt: runAttempt }) });
    assert.strictEqual(decision.eligible, false);
    assert.strictEqual(decision.classification, 'attempt_cap');
  }
  const result = verifyCiResults(fullPlan(), {
    preflight: 'success', tests: 'success', validate: 'success',
    'macos-installer': 'cancelled', 'release-rehearsal': 'skipped', lint: 'success',
  }, {}, {
    runId: RUN_ID,
    superseded: false,
    jobs: { 'macos-installer': cancelledWithoutRunner() },
  });
  assert.strictEqual(result.ok, false);
});

test('never-started evidence is neither success nor skipped and has an explicit CLI error code and rerun command', () => {
  const evidence = projectJobEvidence(cancelledWithoutRunner());
  const result = verifyCiResults(fullPlan(), {
    preflight: 'success', tests: 'success', validate: 'success',
    'macos-installer': 'cancelled', 'release-rehearsal': 'skipped', lint: 'success',
  }, {}, { runId: RUN_ID, superseded: false, jobs: { 'macos-installer': evidence } });
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('RUNNER_NEVER_STARTED')));
  assert.ok(result.errors.some((error) => error.includes(`gh run rerun ${RUN_ID}`)));
  assert.ok(result.errorDetails.some((detail) => detail.classification === 'never_started'));
  assert.notStrictEqual(classifyJobOutcome(evidence, { superseded: false }), 'success');
  assert.notStrictEqual(classifyJobOutcome(evidence, { superseded: false }), 'skipped');
});

test('ci-plan aggregate CLI prints the runner error class and full-run rerun command', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ci-runner-cli-'));
  try {
    const plan = fullPlan();
    const paths = {
      plan: path.join(directory, 'plan.json'),
      results: path.join(directory, 'results.json'),
      runnerEvidence: path.join(directory, 'runner-evidence.json'),
    };
    fs.writeFileSync(paths.plan, JSON.stringify(plan));
    fs.writeFileSync(paths.results, JSON.stringify({
      preflight: 'success', tests: 'success', validate: 'success',
      'macos-installer': 'cancelled', 'release-rehearsal': 'skipped', lint: 'success',
    }));
    fs.writeFileSync(paths.runnerEvidence, JSON.stringify({
      runId: RUN_ID,
      superseded: false,
      jobs: { 'macos-installer': projectJobEvidence(cancelledWithoutRunner()) },
    }));
    const result = spawnSync(process.execPath, [
      CI_PLAN_CLI, 'aggregate',
      '--plan', paths.plan,
      '--results', paths.results,
      '--runner-evidence', paths.runnerEvidence,
      '--base-sha', plan.identities.baseSha,
      '--head-sha', plan.identities.headSha,
      '--checkout-sha', plan.identities.checkoutSha,
      '--base-ref', plan.identities.baseRef,
    ], { cwd: PLAN_REPOSITORY, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: '' } });
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /RUNNER_NEVER_STARTED/);
    assert.match(result.stderr, new RegExp(`gh run rerun ${RUN_ID}`));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('recovery and CI workflows enforce minimal permissions, clean concurrency, and no PR checkout or metadata_only fast-path', () => {
  const workflow = fs.readFileSync(RECOVERY_WORKFLOW, 'utf8');
  const ciWorkflow = fs.readFileSync(CI_WORKFLOW, 'utf8');
  assert.match(workflow, /workflow_run:\s*\n\s+workflows:\s*\[CI\]\s*\n\s+types:\s*\[completed\]/);
  assert.match(workflow, /if:\s*\$\{\{\s*github\.event\.workflow_run\.conclusion\s*==\s*'failure'\s*&&\s*github\.event\.workflow_run\.run_attempt\s*<\s*3\s*\}\}/);
  assert.match(workflow, /permissions:\s*\n\s+actions:\s*write\s*\n\s+pull-requests:\s*read/);
  assert.match(workflow, /concurrency:\s*\n\s+group:\s*ci-runner-recovery-\$\{\{\s*github\.event\.workflow_run\.id\s*\}\}\s*\n\s+cancel-in-progress:\s*false/);
  assert.doesNotMatch(workflow, /^\s+contents:\s*(?:read|write)$/m);
  assert.match(workflow, /uses:\s*actions\/github-script@[0-9a-f]{40}\s+#\s*v\d+/);
  assert.doesNotMatch(workflow, /uses:\s*actions\/checkout@/);
  assert.doesNotMatch(workflow, /\beval\s*\(/);
  assert.doesNotMatch(workflow, /actions\/runs\/[^\n]*artifacts|listWorkflowRunArtifacts|download-artifact/);
  assert.match(workflow, /timeout-minutes:\s*5/);

  const script = recoveryScript();
  assert.doesNotMatch(script, /\$\{\{/);
  assert.match(script, /github\.paginate\(github\.rest\.pulls\.list/);
  assert.match(script, /github\.paginate\(github\.rest\.actions\.listWorkflowRuns/);
  assert.match(script, /github\.paginate\(github\.rest\.actions\.listJobsForWorkflowRun/);
  assert.match(script, /head_sha:\s*run\.head_sha/);
  assert.match(script, /expectedWorkflowPath = '\.github\/workflows\/ci\.yml'/);
  assert.match(script, /getWorkflowRun/);
  assert.match(script, /pulls\.get/);
  assert.match(script, /reRunWorkflow/);

  assert.match(ciWorkflow, /concurrency:\s*\n\s+group:\s*ci-\$\{\{\s*github\.ref\s*\}\}\s*\n\s+cancel-in-progress:\s*true/);
  assert.doesNotMatch(ciWorkflow, /metadata_only|-edited-|fetchPriorSuccessfulAggregate|isMetadataOnlyPullRequestEdit/);
  assert.doesNotMatch(ciWorkflow, /:\s*write\b|write-all/);
  const planStart = ciWorkflow.indexOf('\n  plan:\n');
  const planJob = ciWorkflow.slice(planStart + 1).split(/\n  [a-z][a-z0-9-]*:\n/)[0];
  assert.doesNotMatch(planJob, /actions:\s*read|pull-requests:\s*read|github-script/);
  const validateStart = ciWorkflow.indexOf('\n  validate:\n');
  const validateJob = ciWorkflow.slice(validateStart + 1).split(/\n  [a-z][a-z0-9-]*:\n/)[0];
  assert.match(validateJob, /permissions:\s*\n\s+contents:\s*read\s*\n\s+actions:\s*read\s*\n\s+pull-requests:\s*read/);
  assert.match(validateJob, /- id: runner-evidence[\s\S]*uses:\s*actions\/github-script@[0-9a-f]{40}/);
  assert.match(validateJob, /RUNNER_EVIDENCE_JSON:\s*\$\{\{\s*steps\.runner-evidence\.outputs\.evidence\s*\}\}/);
  assert.doesNotMatch(ciWorkflow, /ACTIONS_READ_TOKEN|Authorization:\s*`Bearer|new RegExp\(`\$\{base\}|new RegExp\(`\^\$\{base\}/);
});

test('workflow-run recovery performs a full rerun only for the isolated runner-starved case', async () => {
  const recovered = await executeRecoveryScript();
  assert.ok(recovered.calls.includes(`rerun:${RUN_ID}`));
  assert.ok(recovered.calls.includes('pulls.list'));
  const pullsCall = recovered.paginateParams.find((entry) => entry.params.head);
  assert.strictEqual(pullsCall.params.head, 'hmj1026:issue-1726');
  assert.strictEqual(pullsCall.params.state, 'open');

  // ~14m55s runner drop recovers cleanly
  const start = Date.parse('2026-12-03T00:00:00.000Z');
  const dropAt14m55s = await executeRecoveryScript({
    jobs: [
      cancelledWithoutRunner({ completed_at: new Date(start + (14 * 60 + 55) * 1000).toISOString() }),
      aggregateFailure(),
    ],
  });
  assert.ok(dropAt14m55s.calls.includes(`rerun:${RUN_ID}`));

  // Fork PR resolves headOwner from head_repository.owner.login
  const forkRun = runFixture({
    head_branch: 'fork-feature',
    head_repository: { full_name: 'contributor/dhpk', owner: { login: 'contributor' } },
  });
  const forkRecovered = await executeRecoveryScript({ run: forkRun });
  assert.ok(forkRecovered.calls.includes(`rerun:${RUN_ID}`));
  const forkPullsCall = forkRecovered.paginateParams.find((entry) => entry.params.head);
  assert.strictEqual(forkPullsCall.params.head, 'contributor:fork-feature');

  // Missing head_repository falls back to paginated /commits/{sha}/pulls
  const missingRepoRun = runFixture({ head_repository: null });
  const fallbackRecovered = await executeRecoveryScript({ run: missingRepoRun });
  assert.ok(fallbackRecovered.calls.includes('associated-pull-requests'));
  assert.ok(fallbackRecovered.calls.includes(`rerun:${RUN_ID}`));

  const staleHead = await executeRecoveryScript({ pullRequestHeadSha: 'new-head-sha' });
  assert.ok(!staleHead.calls.some((call) => call.startsWith('rerun:')));
  assert.ok(staleHead.decisions.some(({ level, message }) => level === 'warning' && /supersed/i.test(message)));

  const newerRun = await executeRecoveryScript({
    workflowRuns: [
      { ...runFixture({ id: RUN_ID + 1 }), pull_requests: [] },
      { ...runFixture(), pull_requests: [] },
    ],
  });
  assert.ok(!newerRun.calls.some((call) => call.startsWith('rerun:')));

  const jobFailure = await executeRecoveryScript({
    jobs: [
      cancelledWithoutRunner(),
      { name: 'Tests (shard 0)', conclusion: 'failure', runner_id: 9, runner_name: 'ubuntu-26.04', steps: [{ name: 'unit tests' }] },
      aggregateFailure(),
    ],
  });
  assert.ok(!jobFailure.calls.some((call) => call.startsWith('rerun:')));

  const capped = await executeRecoveryScript({ run: runFixture({ run_attempt: 3 }) });
  assert.ok(!capped.calls.includes('jobs'));
  assert.ok(!capped.calls.some((call) => call.startsWith('rerun:')));

  const shortQueue = await executeRecoveryScript({
    jobs: [
      cancelledWithoutRunner({
        completed_at: new Date(start + MINIMUM_RUNNER_WAIT_MS - 1000).toISOString(),
      }),
      aggregateFailure(),
    ],
  });
  assert.ok(!shortQueue.calls.some((call) => call.startsWith('rerun:')));

  const runAttemptChanged = await executeRecoveryScript({ latestRun: runFixture({ run_attempt: 2 }) });
  assert.ok(!runAttemptChanged.calls.some((call) => call.startsWith('rerun:')));

  const headChangedDuringChecks = await executeRecoveryScript({ latestPullRequestHeadSha: 'new-head-sha' });
  assert.ok(!headChangedDuringChecks.calls.some((call) => call.startsWith('rerun:')));

  // Closed/merged PR during TOCTOU window must NOT rerun
  const closedDuringChecks = await executeRecoveryScript({ latestPullRequestState: 'closed' });
  assert.ok(!closedDuringChecks.calls.some((call) => call.startsWith('rerun:')));
  assert.ok(closedDuringChecks.decisions.some(({ level, message }) => level === 'warning' && /closed/i.test(message)));

  // Non-ci.yml workflow path must NOT rerun
  const wrongWorkflowPath = await executeRecoveryScript({
    run: runFixture({ path: '.github/workflows/release.yml' }),
  });
  assert.ok(!wrongWorkflowPath.calls.some((call) => call.startsWith('rerun:')));
  assert.ok(!wrongWorkflowPath.calls.includes('jobs'));

  // Duplicate aggregate job name must NOT bypass otherFailedJobs
  const duplicateAggregate = await executeRecoveryScript({
    jobs: [cancelledWithoutRunner(), aggregateFailure(), aggregateFailure({ conclusion: 'cancelled' })],
  });
  assert.ok(!duplicateAggregate.calls.some((call) => call.startsWith('rerun:')));

  const ambiguousPullRequest = await executeRecoveryScript({
    listedPullRequests: [
      { number: 1726, state: 'open', head: { sha: 'head-sha', ref: 'issue-1726', repo: { full_name: 'hmj1026/dhpk' } } },
      { number: 1800, state: 'open', head: { sha: 'head-sha', ref: 'issue-1726', repo: { full_name: 'hmj1026/dhpk' } } },
    ],
  });
  assert.ok(!ambiguousPullRequest.calls.some((call) => call.startsWith('rerun:')));

  const wrongSourceRepository = await executeRecoveryScript({
    listedPullRequests: [{
      number: 1726,
      state: 'open',
      head: { sha: 'head-sha', ref: 'issue-1726', repo: { full_name: 'attacker/dhpk' } },
    }],
  });
  assert.ok(!wrongSourceRepository.calls.some((call) => call.startsWith('rerun:')));

  const mismatchedHeadShaInList = await executeRecoveryScript({
    listedPullRequests: [{
      number: 1726,
      state: 'open',
      head: { sha: 'other-sha', ref: 'issue-1726', repo: { full_name: 'hmj1026/dhpk' } },
    }],
  });
  assert.ok(!mismatchedHeadShaInList.calls.some((call) => call.startsWith('rerun:')));
});

test('in-run evidence paginates jobs and head_sha-filtered runs, projects minimal fields, and fails closed when history is missing', async () => {
  const requests = [];
  const run = runFixture({ workflow_id: 824, head_branch: 'issue-1726' });
  const page1Jobs = Array.from({ length: 100 }, (_, index) => ({
    name: `Filler job ${index}`,
    conclusion: 'success',
    runner_id: index + 1,
    runner_name: 'ubuntu-26.04',
    steps: [{ name: 'step' }],
    html_url: 'https://example.invalid/job',
    labels: ['ubuntu-26.04'],
  }));
  const rawMacosJob = {
    ...cancelledWithoutRunner(),
    html_url: 'https://example.invalid/macos',
    check_run_url: 'https://api.example.invalid/check-runs/1',
    labels: ['macos-latest'],
  };
  const page1Runs = Array.from({ length: 100 }, (_, index) => runFixture({
    id: RUN_ID - 200 + index,
    pull_requests: [],
  }));
  const requestJson = async (endpoint) => {
    requests.push(endpoint);
    if (endpoint.endsWith(`/actions/runs/${RUN_ID}`)) return run;
    if (endpoint.endsWith(`/actions/runs/${RUN_ID}/jobs?filter=latest&per_page=100&page=1`)) {
      return { total_count: 101, jobs: page1Jobs };
    }
    if (endpoint.endsWith(`/actions/runs/${RUN_ID}/jobs?filter=latest&per_page=100&page=2`)) {
      return { total_count: 101, jobs: [rawMacosJob] };
    }
    if (endpoint.endsWith('/pulls/1726')) return { head: { sha: 'head-sha' } };
    if (endpoint.includes('/actions/workflows/824/runs?') && endpoint.includes('head_sha=head-sha') && endpoint.endsWith('&page=1')) {
      return { total_count: 101, workflow_runs: page1Runs };
    }
    if (endpoint.includes('/actions/workflows/824/runs?') && endpoint.includes('head_sha=head-sha') && endpoint.endsWith('&page=2')) {
      return { total_count: 101, workflow_runs: [{ ...run, pull_requests: [] }] };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  };
  const evidence = await loadCiRunnerEvidence({
    repository: 'hmj1026/dhpk', runId: RUN_ID, pullRequestNumber: 1726, requestJson,
  });
  assert.strictEqual(evidence.superseded, false);
  assert.strictEqual(evidence.jobs['macos-installer'].conclusion, 'cancelled');
  assert.deepStrictEqual(
    Object.keys(evidence.jobs['macos-installer']).sort(),
    ['completed_at', 'conclusion', 'created_at', 'name', 'runner_id', 'runner_name', 'stepsCount'],
  );
  assert.strictEqual(evidence.jobs['macos-installer'].stepsCount, 0);
  assert.strictEqual(classifyJobOutcome(evidence.jobs['macos-installer'], { superseded: false }), 'never_started');
  assert.ok(requests.some((endpoint) => endpoint.endsWith('/jobs?filter=latest&per_page=100&page=2')));
  assert.ok(requests.some((endpoint) => endpoint.includes('head_sha=head-sha') && endpoint.endsWith('&page=2')));

  const missingCurrent = await loadCiRunnerEvidence({
    repository: 'hmj1026/dhpk', runId: RUN_ID, pullRequestNumber: 1726,
    requestJson: async (endpoint) => {
      if (endpoint.endsWith(`/actions/runs/${RUN_ID}`)) return run;
      if (endpoint.includes(`/actions/runs/${RUN_ID}/jobs`)) return { jobs: [cancelledWithoutRunner()] };
      if (endpoint.endsWith('/pulls/1726')) return { head: { sha: 'head-sha' } };
      return { workflow_runs: [] };
    },
  });
  assert.strictEqual(missingCurrent.currentRunPresent, false);
  assert.strictEqual(missingCurrent.superseded, null);
  assert.strictEqual(classifyJobOutcome(missingCurrent.jobs['macos-installer'], { superseded: missingCurrent.superseded }), 'unknown');
});

test('CI runner-evidence github-script keeps tokens out of Node steps, paginates safely, and projects minimal job fields', async () => {
  const ciWorkflow = fs.readFileSync(CI_WORKFLOW, 'utf8');
  const githubScriptRequire = (specifier) => {
    if (specifier === './scripts/lib/ci-runner-recovery') return require('../scripts/lib/ci-runner-recovery');
    throw new Error(`unexpected github-script require: ${specifier}`);
  };
  const evaluateScript = async (script, github, context, core) => {
    const AsyncFunction = Object.getPrototypeOf(async function empty() {}).constructor;
    await new AsyncFunction('github', 'context', 'core', 'require', script)(github, context, core, githubScriptRequire);
  };
  const context = {
    repo: { owner: 'hmj1026', repo: 'dhpk.test' },
    runId: RUN_ID,
    payload: {
      pull_request: { number: 1726, head: { sha: 'head-sha' } },
    },
  };
  const currentRun = runFixture({ workflow_id: 824 });
  const evidenceRequests = [];
  const evidenceCore = { outputs: {}, setOutput: (name, value) => { evidenceCore.outputs[name] = value; } };
  const evidenceGithub = {
    request: async (route) => {
      evidenceRequests.push(route);
      const endpoint = route.slice('GET '.length);
      if (endpoint === `/repos/hmj1026/dhpk.test/actions/runs/${RUN_ID}`) return { data: currentRun };
      if (endpoint === `/repos/hmj1026/dhpk.test/actions/runs/${RUN_ID}/jobs?filter=latest&per_page=100&page=1`) {
        return {
          data: {
            jobs: [{
              ...cancelledWithoutRunner(),
              html_url: 'https://example.invalid/raw',
              labels: ['macos-latest'],
            }],
          },
        };
      }
      if (endpoint === '/repos/hmj1026/dhpk.test/pulls/1726') return { data: { head: { sha: 'head-sha' } } };
      if (endpoint === '/repos/hmj1026/dhpk.test/actions/workflows/824/runs?branch=issue-1726&event=pull_request&head_sha=head-sha&per_page=100&page=1') {
        return { data: { workflow_runs: [currentRun] } };
      }
      throw new Error(`unexpected API request ${endpoint}`);
    },
  };
  await evaluateScript(githubScriptForStep(ciWorkflow, 'runner-evidence'), evidenceGithub, context, evidenceCore);
  const evidence = JSON.parse(evidenceCore.outputs.evidence);
  assert.strictEqual(evidence.superseded, false);
  assert.strictEqual(evidence.jobs['macos-installer'].conclusion, 'cancelled');
  assert.deepStrictEqual(
    Object.keys(evidence.jobs['macos-installer']).sort(),
    ['completed_at', 'conclusion', 'created_at', 'name', 'runner_id', 'runner_name', 'stepsCount'],
  );
  assert.ok(!evidenceCore.outputs.evidence.includes('html_url'));
  assert.ok(evidenceRequests.every((route) => route.startsWith('GET ')));
});

run('ci-runner-recovery');
