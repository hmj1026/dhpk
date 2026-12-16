'use strict';

const PLAN_JOB = 'CI change plan';
const VALIDATE_JOB = 'Validate harness assets';
const WORKFLOW = 'CI';

// A code run is a run whose plan job ran; a title or body edit skips that job.
async function latestCodeRunVerdict({ repository, headSha, currentRunId, requestJson }) {
  const runs = (await requestJson(`/repos/${repository}/actions/runs?head_sha=${headSha}&event=pull_request&per_page=100`)).workflow_runs;
  const candidates = runs
    .filter((run) => run.name === WORKFLOW && run.head_sha === headSha && run.id !== currentRunId)
    .sort((left, right) => right.id - left.id);
  for (const run of candidates) {
    const { jobs } = await requestJson(`/repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
    const plan = jobs.find((job) => job.name === PLAN_JOB);
    if (!plan || plan.conclusion === 'skipped') continue;
    const validate = jobs.find((job) => job.name === VALIDATE_JOB);
    return { runId: run.id, status: validate ? validate.status : 'queued', conclusion: validate ? validate.conclusion : null };
  }
  return null;
}

// Waits for the latest code run at the head and returns its verdict; anything but success throws.
async function mirrorCodeRun({ repository, headSha, currentRunId, requestJson, sleep, attempts = 16, intervalMs = 30000 }) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await latestCodeRunVerdict({ repository, headSha, currentRunId, requestJson });
    if (last && last.status === 'completed') {
      if (last.conclusion !== 'success') throw new Error(`CI run ${last.runId} ended ${last.conclusion} at ${headSha}; a title or body edit cannot change that`);
      return last;
    }
    if (attempt < attempts - 1) await sleep(intervalMs);
  }
  throw new Error(last
    ? `CI run ${last.runId} had not finished at ${headSha} after ${attempts} checks; rerun this job once it has`
    : `no CI run with a plan exists at ${headSha}; a title or body edit cannot vouch for it`);
}

module.exports = { mirrorCodeRun };
