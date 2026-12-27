#!/usr/bin/env node
'use strict';

// Rewrites tests/_lib/test-durations.json from the timing artifacts of full CI
// runs: node scripts/ci/regenerate-test-durations.js --run <run-id> [--run <run-id> ...]
// With more than one run each file gets its mean, because the time of one file
// can differ by a factor of two between runs.
// Each run must be a CI run of this repository whose shard evidence is complete
// and whose test files all passed. A failing duration-table check does not
// disqualify it, because that failure is how a new slow file asks to be added.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ghSync } = require('../lib/gh');
const { verifyShardReports } = require('./verify-test-shards');
const { findTests } = require('../../tests/run-all');

const REPOSITORY = 'hmj1026/dhpk';
const WORKFLOW_NAME = 'CI';
const TABLE_FILE = path.join(__dirname, '..', '..', 'tests', '_lib', 'test-durations.json');
const ROOT = path.join(__dirname, '..', '..');
const NAMED_LIMIT = 10;
const PLAN_PREFIX = 'dhpk-ci-plan-';
const USAGE = 'usage: node scripts/ci/regenerate-test-durations.js --run <run-id> [--run <run-id> ...]';

function assertCiRun(view, planHeadSha) {
  if (!view || view.workflowName !== WORKFLOW_NAME) throw new Error(`run ${view && view.workflowName ? view.workflowName : 'unknown'} is not a ${WORKFLOW_NAME} run of ${REPOSITORY}`);
  if (view.headSha !== planHeadSha) throw new Error('the run head does not match the head recorded in its CI plan');
}

function readPlan(directory, runId) {
  const names = fs.readdirSync(directory).filter((name) => name.startsWith(PLAN_PREFIX));
  if (names.length !== 1) throw new Error('expected exactly one CI plan artifact');
  const match = /^dhpk-ci-plan-(\d+)-(\d+)$/.exec(names[0]);
  if (!match || match[1] !== runId) throw new Error(`the CI plan artifact does not belong to run ${runId}`);
  const plan = JSON.parse(fs.readFileSync(path.join(directory, names[0], 'ci-plan.json'), 'utf8'));
  if (!plan || plan.mode !== 'full' || !Number.isInteger(plan.shardCount) || !Array.isArray(plan.testFiles)) {
    throw new Error('the run does not carry a full plan with a shard count and test files');
  }
  const identities = plan.identities;
  if (!identities || typeof identities.checkoutSha !== 'string' || typeof identities.headSha !== 'string') {
    throw new Error('the CI plan has no commit identity');
  }
  return { plan, runAttempt: match[2] };
}

function secondsTable(measured) {
  const entries = measured
    .map(({ file, durationMs }) => [file, Math.max(0.1, Math.round(durationMs / 100) / 10)])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(entries);
}

function namedList(files) {
  const shown = files.slice(0, NAMED_LIMIT).join(', ');
  return files.length > NAMED_LIMIT ? `${shown} (+${files.length - NAMED_LIMIT} more)` : shown;
}

// An older run would silently drop newer files from the table.
function assertSameTestFiles(planFiles, root) {
  const testsDir = path.join(root, 'tests');
  const discovered = findTests(testsDir).map((file) => path.relative(testsDir, file).split(path.sep).join('/'));
  const planned = new Set(planFiles);
  const present = new Set(discovered);
  const missing = discovered.filter((file) => !planned.has(file)).sort();
  const extra = planFiles.filter((file) => !present.has(file)).sort();
  if (missing.length === 0 && extra.length === 0) return;
  const parts = [];
  if (missing.length > 0) parts.push(`missing from the run: ${namedList(missing)}`);
  if (extra.length > 0) parts.push(`not in the tree: ${namedList(extra)}`);
  throw new Error(`the run's test files differ from the tree (${parts.join('; ')}); use a CI run of this tree`);
}

// The table of one run; directory holds its downloaded artifacts.
function tableOfRun({ directory, runId }, root) {
  const { plan, runAttempt } = readPlan(directory, runId);
  const result = verifyShardReports({
    root, directory, shardCount: plan.shardCount, runId, runAttempt,
    checkoutSha: plan.identities.checkoutSha, headSha: plan.identities.headSha, expectedFiles: plan.testFiles,
    skipHeadroom: true,
  });
  if (!result.ok) throw new Error(result.errors.join('\n'));
  assertSameTestFiles(plan.testFiles, root);
  return secondsTable(result.measured);
}

// runs: [{ directory, runId }]. Returns the new table with the mean of each file. The
// tables hold the same files, because each run is compared with the tree.
function regenerate(runs, { root = ROOT } = {}) {
  const tables = runs.map((entry) => tableOfRun(entry, root));
  return Object.fromEntries(Object.keys(tables[0]).map((file) => {
    const mean = tables.reduce((sum, table) => sum + table[file], 0) / tables.length;
    return [file, Math.round(mean * 10) / 10];
  }));
}

function gh(args) {
  const result = ghSync(args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Command failed: gh ${args.join(' ')}\n${result.stderr || ''}`.trim());
  return result.stdout;
}

function downloadRun(runId, parent) {
  const view = JSON.parse(gh(['run', 'view', runId, '--repo', REPOSITORY, '--json', 'workflowName,headSha']));
  const directory = path.join(parent, runId);
  gh(['run', 'download', runId, '--repo', REPOSITORY, '-p', 'dhpk-test-timing-*', '-p', `${PLAN_PREFIX}*`, '-D', directory]);
  const { plan } = readPlan(directory, runId);
  assertCiRun(view, plan.identities.headSha);
  return { directory, runId };
}

function regenerateFromRuns(runIds) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-test-durations-'));
  try {
    return regenerate(runIds.map((runId) => downloadRun(runId, parent)));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

// Returns the run ids, or null when the arguments are not `--run <run-id>` pairs of different runs.
function parseRunIds(argv) {
  const ids = argv.filter((_argument, index) => index % 2 === 1);
  const paired = argv.length === ids.length * 2 && argv.every((argument, index) => index % 2 === 1 || argument === '--run');
  if (!paired || ids.length === 0 || new Set(ids).size !== ids.length) return null;
  return ids.every((id) => /^\d+$/.test(id)) ? ids : null;
}

function main(argv = process.argv.slice(2)) {
  const runIds = parseRunIds(argv);
  if (!runIds) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  try {
    const table = regenerateFromRuns(runIds);
    fs.writeFileSync(TABLE_FILE, `${JSON.stringify(table, null, 2)}\n`);
    process.stdout.write(`regenerate-test-durations: wrote ${Object.keys(table).length} entries to tests/_lib/test-durations.json\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`regenerate-test-durations: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { regenerate, assertCiRun };
