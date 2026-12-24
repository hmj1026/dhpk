'use strict';

// GitHub cancels unacquired hosted-runner jobs after ~15 minutes, with small
// timestamp jitter (e.g., 14m55s). A 14-minute floor absorbs clock/queue slack
// while still rejecting early cancellations; superseded runs are already
// rejected by live PR head and workflow-run history checks.
const MINIMUM_RUNNER_WAIT_MS = 14 * 60 * 1000;
const CI_WORKFLOW_PATH = '.github/workflows/ci.yml';
const AGGREGATE_JOB_NAME = 'Validate harness assets';
const API_PER_PAGE = 100;
const API_MAX_PAGES = 20;

function parseTimestamp(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function isRunnerless(job) {
  const noRunnerId = job.runner_id === undefined || job.runner_id === null || job.runner_id === 0;
  const noRunnerName = job.runner_name === undefined || job.runner_name === null || job.runner_name === '';
  return noRunnerId && noRunnerName;
}

function hasZeroSteps(job) {
  if (Array.isArray(job.steps)) return job.steps.length === 0;
  return job.stepsCount === 0;
}

function runnerWaitElapsed(job, minimumWaitMs = MINIMUM_RUNNER_WAIT_MS) {
  const createdAt = parseTimestamp(job.created_at);
  const completedAt = parseTimestamp(job.completed_at);
  return createdAt !== null && completedAt !== null && completedAt - createdAt >= minimumWaitMs;
}

function isRunnerStarvationCandidate(job) {
  return Boolean(job && job.conclusion === 'cancelled'
    && hasZeroSteps(job)
    && isRunnerless(job));
}

function projectJobEvidence(job) {
  if (!job || typeof job !== 'object') return null;
  return {
    name: typeof job.name === 'string' ? job.name : null,
    conclusion: typeof job.conclusion === 'string' ? job.conclusion : null,
    runner_id: job.runner_id === undefined ? null : job.runner_id,
    runner_name: typeof job.runner_name === 'string' ? job.runner_name : null,
    created_at: typeof job.created_at === 'string' ? job.created_at : null,
    completed_at: typeof job.completed_at === 'string' ? job.completed_at : null,
    stepsCount: Array.isArray(job.steps)
      ? job.steps.length
      : (Number.isInteger(job.stepsCount) && job.stepsCount >= 0 ? job.stepsCount : null),
  };
}

function classifyJobOutcome(job, { superseded, minimumWaitMs = MINIMUM_RUNNER_WAIT_MS } = {}) {
  if (!job || typeof job !== 'object') return 'unknown';
  if (job.conclusion === 'success') return 'success';
  if (job.conclusion === 'skipped') return 'skipped';
  if (isRunnerStarvationCandidate(job)) {
    if (superseded === true) return 'superseded';
    if (superseded !== false) return 'unknown';
    if (!runnerWaitElapsed(job, minimumWaitMs)) return 'cancelled_before_start';
    return 'never_started';
  }
  if (job.conclusion === 'failure' || job.conclusion === 'cancelled'
    || job.conclusion === 'timed_out' || job.conclusion === 'action_required'
    || job.conclusion === 'startup_failure' || job.conclusion === 'stale') return 'failed';
  return 'unknown';
}

function buildRunListPath(repository, run, page = 1) {
  if (!run || !run.workflow_id || !run.head_branch || !run.head_sha) {
    throw new Error('workflow id, head branch, and head sha are required');
  }
  const workflowId = encodeURIComponent(run.workflow_id);
  const branch = encodeURIComponent(run.head_branch);
  const headSha = encodeURIComponent(run.head_sha);
  return `/repos/${repository}/actions/workflows/${workflowId}/runs?branch=${branch}&event=pull_request&head_sha=${headSha}&per_page=${API_PER_PAGE}&page=${page}`;
}

function buildJobsListPath(repository, runId, page = 1) {
  return `/repos/${repository}/actions/runs/${Number(runId)}/jobs?filter=latest&per_page=${API_PER_PAGE}&page=${page}`;
}

async function paginateCollection({ requestJson, buildPath, key, errorLabel }) {
  const items = [];
  for (let page = 1; page <= API_MAX_PAGES; page += 1) {
    const response = await requestJson(buildPath(page));
    if (!response || !Array.isArray(response[key])) {
      throw new Error(`${errorLabel} API response is invalid`);
    }
    const pageItems = response[key];
    items.push(...pageItems);
    const totalCount = Number(response.total_count);
    if (pageItems.length < API_PER_PAGE) break;
    if (Number.isInteger(totalCount) && totalCount >= 0 && items.length >= totalCount) break;
    if (page === API_MAX_PAGES) {
      throw new Error(`${errorLabel} API pagination exceeded ${API_MAX_PAGES} pages`);
    }
  }
  return items;
}

async function loadCiRunnerEvidence({ repository, runId, pullRequestNumber, requestJson }) {
  if (!/^[^/]+\/[^/]+$/.test(repository || '')) throw new Error('repository must be owner/name');
  if (!Number.isInteger(Number(runId)) || Number(runId) < 1) throw new Error('run id must be a positive integer');
  if (!Number.isInteger(Number(pullRequestNumber)) || Number(pullRequestNumber) < 1) throw new Error('pull request number must be a positive integer');
  if (typeof requestJson !== 'function') throw new Error('requestJson is required');

  const base = `/repos/${repository}`;
  const run = await requestJson(`${base}/actions/runs/${Number(runId)}`);
  if (!run || !run.workflow_id || !run.head_branch || !run.head_sha) {
    throw new Error('workflow run details are incomplete');
  }
  const [allJobs, pullResponse, workflowRuns] = await Promise.all([
    paginateCollection({
      requestJson,
      buildPath: (page) => buildJobsListPath(repository, runId, page),
      key: 'jobs',
      errorLabel: 'workflow jobs',
    }),
    requestJson(`${base}/pulls/${Number(pullRequestNumber)}`),
    paginateCollection({
      requestJson,
      buildPath: (page) => buildRunListPath(repository, run, page),
      key: 'workflow_runs',
      errorLabel: 'workflow run history',
    }),
  ]);
  if (!pullResponse || !pullResponse.head || typeof pullResponse.head.sha !== 'string') {
    throw new Error('pull request head API response is invalid');
  }

  // The current run ID comes from this workflow execution, so the exact run,
  // event, and head SHA bind it to the PR context even when GitHub omits PR links.
  const currentRunPresent = workflowRuns.some((candidate) => Number(candidate.id) === Number(runId)
    && candidate.event === 'pull_request' && candidate.head_sha === run.head_sha);
  const newerRunExists = currentRunPresent && workflowRuns.some((candidate) => Number(candidate.id) > Number(runId)
    && candidate.event === 'pull_request' && candidate.head_sha === pullResponse.head.sha);
  const superseded = currentRunPresent
    ? run.head_sha !== pullResponse.head.sha || newerRunExists
    : null;
  const projectedJobs = allJobs.map(projectJobEvidence);
  const tests = projectedJobs.filter((job) => job && /^Tests \(shard \d+\)$/.test(job.name || ''));
  const jobEvidence = {
    preflight: projectedJobs.find((job) => job && job.name === 'Preflight') || null,
    tests,
    validate: projectedJobs.find((job) => job && job.name === AGGREGATE_JOB_NAME) || null,
    'macos-installer': projectedJobs.find((job) => job && job.name === 'macOS installer harness') || null,
    'release-rehearsal': projectedJobs.find((job) => job && job.name === 'Release rehearsal') || null,
    lint: projectedJobs.find((job) => job && job.name === 'Markdown lint') || null,
  };
  return {
    runId: Number(runId),
    run,
    pullRequestHeadSha: pullResponse.head.sha,
    currentRunPresent,
    newerRunExists: currentRunPresent ? newerRunExists : null,
    superseded,
    jobs: jobEvidence,
    allJobs: projectedJobs,
  };
}

module.exports = {
  MINIMUM_RUNNER_WAIT_MS,
  CI_WORKFLOW_PATH,
  AGGREGATE_JOB_NAME,
  projectJobEvidence,
  classifyJobOutcome,
  loadCiRunnerEvidence,
};
