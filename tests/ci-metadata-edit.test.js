'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { mirrorCodeRun } = require('../scripts/lib/ci-metadata-edit');

const HEAD = 'a'.repeat(40);
const REPOSITORY = 'hmj1026/dhpk';
const WORKFLOW = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');

const codeJobs = (validate) => [
  { name: 'CI change plan', conclusion: 'success' },
  { name: 'Preflight', conclusion: 'success' },
  { name: 'Validate harness assets', ...validate },
];
const editJobs = [{ name: 'CI change plan', conclusion: 'skipped' }, { name: 'Validate harness assets', status: 'in_progress', conclusion: null }];

// runs: [{ id, jobs: [steps...] }]; each jobs entry is consumed per request so a run can change state while polled.
function fakeApi(runs) {
  const calls = [];
  const requestJson = async (endpoint) => {
    calls.push(endpoint);
    if (endpoint.includes('/actions/runs?')) {
      return { workflow_runs: runs.map((entry) => ({ id: entry.id, name: entry.name || 'CI', head_sha: entry.head || HEAD })) };
    }
    const id = Number(/\/runs\/(\d+)\/jobs/.exec(endpoint)[1]);
    const entry = runs.find((candidate) => candidate.id === id);
    const jobs = entry.states.length > 1 ? entry.states.shift() : entry.states[0];
    return { jobs };
  };
  return { requestJson, calls };
}

const inputs = (api, extra = {}) => ({
  repository: REPOSITORY, headSha: HEAD, currentRunId: 90, requestJson: api.requestJson, sleep: async () => {}, attempts: 3, ...extra,
});

test('an edit run reports success when the latest code run at the head passed', async () => {
  const api = fakeApi([{ id: 10, states: [codeJobs({ status: 'completed', conclusion: 'success' })] }, { id: 90, states: [editJobs] }]);
  const verdict = await mirrorCodeRun(inputs(api));
  assert.deepStrictEqual(verdict, { runId: 10, status: 'completed', conclusion: 'success' });
});

test('an edit run fails when the latest code run failed, so an edit cannot turn a red head green', async () => {
  const api = fakeApi([{ id: 10, states: [codeJobs({ status: 'completed', conclusion: 'failure' })] }]);
  await assert.rejects(mirrorCodeRun(inputs(api)), /CI run 10 ended failure/);
});

test('an earlier edit run is not a code run and the newest code run decides', async () => {
  const api = fakeApi([
    { id: 10, states: [codeJobs({ status: 'completed', conclusion: 'success' })] },
    { id: 20, states: [codeJobs({ status: 'completed', conclusion: 'failure' })] },
    { id: 30, states: [editJobs] },
  ]);
  await assert.rejects(mirrorCodeRun(inputs(api)), /CI run 20 ended failure/);
});

test('an edit run waits for a code run that is still running and then mirrors it', async () => {
  const running = codeJobs({ status: 'in_progress', conclusion: null });
  const api = fakeApi([{ id: 10, states: [running, running, codeJobs({ status: 'completed', conclusion: 'success' })] }]);
  const verdict = await mirrorCodeRun(inputs(api));
  assert.strictEqual(verdict.runId, 10);
});

test('an edit run fails when the code run never finishes or no code run exists', async () => {
  const running = codeJobs({ status: 'in_progress', conclusion: null });
  await assert.rejects(mirrorCodeRun(inputs(fakeApi([{ id: 10, states: [running] }]))), /had not finished/);
  await assert.rejects(mirrorCodeRun(inputs(fakeApi([{ id: 90, states: [editJobs] }]))), /no CI run with a plan/);
  await assert.rejects(mirrorCodeRun(inputs(fakeApi([{ id: 10, head: 'b'.repeat(40), states: [codeJobs({ status: 'completed', conclusion: 'success' })] }]))), /no CI run with a plan/);
  await assert.rejects(mirrorCodeRun(inputs(fakeApi([{ id: 10, name: 'Other', states: [codeJobs({ status: 'completed', conclusion: 'success' })] }]))), /no CI run with a plan/);
});

test('the workflow keeps the required check running for a title or body edit and restarts for a base change', () => {
  assert.match(WORKFLOW, /types: \[opened, synchronize, reopened, edited\]/);
  assert.match(WORKFLOW, /group: ci-\$\{\{ github\.ref \}\}\$\{\{ github\.event\.action == 'edited' && github\.event\.changes\.base == null && '-metadata-edit' \|\| '' \}\}/);
  const condition = "if: github.event.action != 'edited' || github.event.changes.base != null";
  const jobBlock = (job) => {
    const rest = WORKFLOW.slice(WORKFLOW.indexOf(`\n  ${job}:\n`) + 1);
    const next = rest.slice(1).search(/\n  [a-z-]+:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };
  for (const job of ['plan', 'lint']) assert.ok(jobBlock(job).includes(condition), `${job} must skip a title or body edit`);
  assert.ok(jobBlock('release-rehearsal').includes(`github.base_ref == 'main' && (github.event.action != 'edited' || github.event.changes.base != null)`));
  const validate = jobBlock('validate');
  assert.match(validate, /name: Validate harness assets\n/);
  assert.match(validate, /\n    if: always\(\)\n/);
  assert.match(validate, /if: needs\.plan\.result == 'skipped'/);
  assert.match(validate, /mirrorCodeRun/);
});

run('ci-metadata-edit');
