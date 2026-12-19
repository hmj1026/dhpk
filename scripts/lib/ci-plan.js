'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { MINIMUM_RUNNER_WAIT_MS, classifyJobOutcome } = require('./ci-runner-recovery');
const { MACOS_INSTALLER_FILES } = require('../../tests/_lib/macos-installer-files');

// The one place that says how many shards a full plan runs; the workflow reads it from the plan.
const FULL_SHARD_COUNT = 12;
const JOBS = Object.freeze(['preflight', 'tests', 'validate', 'macos-installer', 'release-rehearsal', 'lint']);
const LIGHT_REQUIRED = Object.freeze(['preflight', 'validate', 'lint']);
const FULL_REQUIRED = Object.freeze(['preflight', 'tests', 'validate', 'macos-installer', 'lint']);
const SCHEMA = 'dhpk.ci-plan.v2';

const PROSE_PATH = /^(?:docs\/.+|changelog\.d\/.+|(?:README|RELEASE|CHANGELOG)(?:\.[A-Za-z-]+)?\.md)$/;
const GENERIC_NAME = /^(?:README|RELEASE|CHANGELOG|index)(?:\.[A-Za-z-]+)?\.md$/;
const REFERENCE_ROOTS = Object.freeze(['tests', 'scripts', '.github']);
// A status the plan can read as "this path changed"; deletions, type changes and unmerged paths cannot be judged.
const EXPRESSIBLE_STATUS = Object.freeze(['A', 'M', 'R', 'C']);
// Files the macOS job runs, its workflow, and the skill its harness installs.
const MACOS_OWNED_FILES = Object.freeze([
  'tests/_lib/macos-installer-files.js', 'skills/harness-setup/SKILL.md', '.github/workflows/ci.yml',
  ...MACOS_INSTALLER_FILES.map((entry) => entry.file),
]);
// Paths whose behavior the macOS installer harness exercises: hooks, installer and skill resources.
const MACOS_OWNED_PATHS = Object.freeze([
  /^scripts\/hooks\//,
  /^scripts\/install\//,
  /^scripts\/install\.sh$/,
  /^scripts\/dhpk-install\.js$/,
  /^scripts\/lib\/dhpk-install-lifecycle\.js$/,
  /^scripts\/lib\/skill-resource-sync\.js$/,
  /^scripts\/ci\/sync-skill-resources\.js$/,
  /^scripts\/cli-dispatch\/(?:adapters|transport|dispatch-runtime)\//,
  /^scripts\/cli-dispatch\/verify-handoff\.js$/,
  /^modules\/[^/]+\/scripts\//,
]);

function git(root, args, options = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], ...options });
}

function gitChanges(root, baseSha, headSha) {
  const fields = git(root, ['diff', '--name-status', '-z', '--find-renames', `${baseSha}...${headSha}`]).split('\0').filter(Boolean);
  const changes = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!/^(?:[ADMTUXB]|[RC][0-9]{1,3})$/.test(status)) throw new Error('invalid git diff status');
    const count = status[0] === 'R' || status[0] === 'C' ? 2 : 1;
    const files = fields.slice(index, index + count);
    index += count;
    if (files.length !== count || files.some((file) => !file)) throw new Error('incomplete git diff record');
    changes.push({ status: status[0], files });
  }
  return changes;
}

// Reads the head tree from the object database, so a PR cannot hide a reference by leaving it out of its checkout.
function firstReference(root, headSha, files) {
  const needles = new Map();
  for (const file of files) {
    needles.set(file, file);
    const name = path.posix.basename(file);
    if (!GENERIC_NAME.test(name)) needles.set(name, file);
  }
  let output;
  try {
    output = git(root, ['grep', '-a', '-o', '-F', '-f', '-', headSha, '--', ...REFERENCE_ROOTS], { input: `${[...needles.keys()].join('\n')}\n` });
  } catch (error) {
    if (error.status === 1) return null;
    throw error;
  }
  const hits = new Map();
  for (const line of output.split('\n').filter(Boolean)) {
    const rest = line.slice(headSha.length + 1);
    const needle = [...needles.keys()].find((candidate) => rest.endsWith(`:${candidate}`));
    if (!needle) throw new Error('git grep printed a line that names no changed path');
    const owner = needles.get(needle);
    if (!hits.has(owner)) hits.set(owner, rest.slice(0, rest.length - needle.length - 1));
  }
  const first = files.find((file) => hits.has(file));
  return first ? { path: first, in: hits.get(first) } : null;
}

// A symlink or submodule can stand for content outside the prose tree; only regular files are prose.
function firstIrregularFile(root, headSha, files) {
  const entries = git(root, ['ls-tree', '-z', headSha, '--', ...files]).split('\0').filter(Boolean);
  const modes = new Map(entries.map((entry) => [entry.slice(entry.indexOf('\t') + 1), entry.slice(0, 6)]));
  return files.find((file) => modes.has(file) && !['100644', '100755'].includes(modes.get(file))) || null;
}

function decide(root, { headSha, baseRef }, changes) {
  const files = [...new Set(changes.flatMap((change) => change.files))].sort();
  const owned = files.some((file) => MACOS_OWNED_FILES.includes(file) || MACOS_OWNED_PATHS.some((pattern) => pattern.test(file)));
  const full = (reason, macos) => ({ mode: 'full', reason, files, macos });
  if (baseRef === 'main') return full('release-base', true);
  if (baseRef !== 'develop') return full(`non-develop-base: ${baseRef}`, true);
  if (changes.length === 0) return full('empty-diff', true);
  const unreadable = changes.find((change) => !EXPRESSIBLE_STATUS.includes(change.status));
  if (unreadable) return full(`unexpressible-change: ${unreadable.status} ${unreadable.files[0]}`, true);
  const notProse = files.find((file) => !PROSE_PATH.test(file));
  if (notProse) return full(`non-prose-path: ${notProse}`, owned);
  const irregular = firstIrregularFile(root, headSha, files);
  if (irregular) return full(`non-regular-file: ${irregular}`, owned);
  const reference = firstReference(root, headSha, files);
  if (reference) return full(`referenced-path: ${reference.path} is named in ${reference.in}`, owned);
  return { mode: 'light', reason: 'prose-only', files, macos: false };
}

function testFilesIn(root) {
  try {
    const { findTests } = require('../../tests/run-all');
    return findTests(path.join(root, 'tests'))
      .map((file) => path.relative(path.join(root, 'tests'), file).split(path.sep).join('/'))
      .sort();
  } catch (_) {
    return [];
  }
}

// The tree of the tested commit, so later evidence can say which content the run covered; null when unresolvable.
function treeOf(root, commit) {
  try { return git(root, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`]).trim() || null; } catch { return null; }
}

function createCiPlan({ root = process.cwd(), baseSha, headSha, checkoutSha = headSha, baseRef = 'develop' } = {}) {
  if (!baseSha || !headSha || !checkoutSha) throw new Error('baseSha, headSha, and checkoutSha are required');
  const resolved = path.resolve(root);
  const identities = { baseSha, headSha, checkoutSha, checkoutTree: treeOf(resolved, checkoutSha), baseRef };
  let verdict;
  let diffError = null;
  try {
    verdict = decide(resolved, identities, gitChanges(resolved, baseSha, headSha));
  } catch (error) {
    verdict = { mode: 'full', reason: 'diff-unavailable', files: [], macos: true };
    diffError = error.message;
  }
  const light = verdict.mode === 'light';
  const requiredJobs = light ? [...LIGHT_REQUIRED] : [
    ...FULL_REQUIRED.filter((job) => job !== 'macos-installer' || verdict.macos),
    ...(baseRef === 'main' ? ['release-rehearsal'] : []),
  ];
  return {
    schema: SCHEMA, mode: verdict.mode, reason: verdict.reason, files: verdict.files,
    requiredJobs, skippedJobs: JOBS.filter((job) => !requiredJobs.includes(job)),
    testFiles: light ? [] : testFilesIn(resolved), shardCount: light ? 0 : FULL_SHARD_COUNT,
    identities, ...(diffError ? { diffError } : {}),
  };
}

function structuralErrors(plan) {
  const errors = [];
  if (!plan || plan.schema !== SCHEMA) errors.push('plan schema is invalid');
  if (!['light', 'full'].includes(plan && plan.mode)) errors.push('plan mode is invalid');
  if (!plan || typeof plan.reason !== 'string' || plan.reason.length === 0) errors.push('plan reason is missing');
  if (!plan || !plan.identities || typeof plan.identities !== 'object') errors.push('plan identities are missing');
  if (!Array.isArray(plan && plan.files) || !Array.isArray(plan && plan.requiredJobs) || !Array.isArray(plan && plan.skippedJobs)
    || !Array.isArray(plan && plan.testFiles) || !Number.isInteger(plan && plan.shardCount)) errors.push('plan execution fields are missing');
  if (plan && Array.isArray(plan.requiredJobs) && Array.isArray(plan.skippedJobs) && plan.requiredJobs.some((job) => plan.skippedJobs.includes(job))) {
    errors.push('job is both required and skipped');
  }
  return errors;
}

function checkoutErrors(root, expected, plan) {
  const errors = [];
  try {
    const checkout = git(path.resolve(root), ['rev-parse', 'HEAD']).trim();
    if (checkout !== expected.checkoutSha) errors.push('checkout identity does not match git HEAD');
  } catch (error) {
    errors.push(`checkout identity unavailable: ${error.message}`);
  }
  const tree = treeOf(path.resolve(root), expected.checkoutSha);
  if (!tree || plan.identities.checkoutTree !== tree) errors.push('plan checkout tree is missing or does not match the checkout');
  return errors;
}

function validateCiPlan(plan, expected = {}) {
  const errors = structuralErrors(plan);
  for (const key of ['baseSha', 'headSha', 'checkoutSha', 'baseRef']) {
    if (!plan || !plan.identities || typeof plan.identities[key] !== 'string' || plan.identities[key].length === 0) errors.push(`plan identity ${key} is missing`);
    else if (expected[key] !== undefined && plan.identities[key] !== expected[key]) errors.push(`plan identity ${key} does not match`);
  }
  if (errors.length === 0 && expected.root && expected.baseSha && expected.headSha) {
    const authoritative = createCiPlan(expected);
    for (const key of ['mode', 'reason', 'files', 'requiredJobs', 'skippedJobs', 'testFiles', 'shardCount']) {
      if (JSON.stringify(plan[key]) !== JSON.stringify(authoritative[key])) errors.push(`plan ${key} does not match the authoritative plan`);
    }
    errors.push(...checkoutErrors(expected.root, expected, plan));
  }
  return { ok: errors.length === 0, errors };
}

function evidenceForJob(runnerEvidence, job, status) {
  const value = runnerEvidence && runnerEvidence.jobs && runnerEvidence.jobs[job];
  const candidates = Array.isArray(value) ? value : value ? [value] : [];
  return candidates.find((entry) => entry && entry.conclusion === status)
    || candidates.find((entry) => entry && !['success', 'skipped'].includes(entry.conclusion))
    || candidates[0]
    || null;
}

function runnerError(job, status, runnerEvidence) {
  const jobEvidence = evidenceForJob(runnerEvidence, job, status);
  if (!jobEvidence) return null;
  const classification = classifyJobOutcome(jobEvidence, { superseded: runnerEvidence.superseded });
  const runId = runnerEvidence.runId;
  if (classification === 'never_started') {
    const rerun = runId ? `; full-run rerun command: gh run rerun ${runId}` : '';
    const minWaitMinutes = Math.round(MINIMUM_RUNNER_WAIT_MS / 60000);
    return {
      code: 'RUNNER_NEVER_STARTED',
      classification,
      message: `required job ${job} never started (cancelled after at least ${minWaitMinutes} minutes with zero steps and no runner)${rerun}`,
    };
  }
  if (classification === 'superseded') {
    return {
      code: 'RUNNER_JOB_SUPERSEDED',
      classification,
      message: `required job ${job} was cancelled before a runner started because this run was superseded`,
    };
  }
  if (classification === 'cancelled_before_start') {
    return {
      code: 'RUNNER_START_NOT_CONFIRMED',
      classification,
      message: `required job ${job} was cancelled before runner starvation could be confirmed`,
    };
  }
  if (classification === 'failed') {
    return {
      code: 'REQUIRED_JOB_RAN_AND_FAILED',
      classification,
      message: `required job ${job} ran or had a runner and ended ${jobEvidence.conclusion || status}`,
    };
  }
  if (classification === 'skipped') {
    return {
      code: 'REQUIRED_JOB_SKIPPED',
      classification,
      message: `required job ${job} reported skipped and has no success evidence`,
    };
  }
  return {
    code: 'REQUIRED_JOB_STATE_UNKNOWN',
    classification,
    message: `required job ${job} has no classifiable execution evidence (reported ${status || 'missing'})`,
  };
}

function verifyCiResults(plan, results, expected = {}, runnerEvidence = null) {
  const errors = [];
  const errorDetails = [];
  const planValidation = validateCiPlan(plan, expected);
  if (!planValidation.ok) return { ok: false, errors: planValidation.errors, errorDetails };
  const statuses = results && typeof results === 'object' ? results : {};
  for (const job of plan.requiredJobs) {
    if (statuses[job] === 'success') continue;
    const detail = runnerError(job, statuses[job], runnerEvidence);
    if (detail) {
      errorDetails.push({ ...detail, job });
      errors.push(`[${detail.code}] ${detail.message}`);
    } else {
      errors.push(`required job ${job} is ${statuses[job] || 'missing'}`);
    }
  }
  for (const job of plan.skippedJobs) if (statuses[job] !== 'skipped') errors.push(`skipped job ${job} must report skipped`);
  for (const job of Object.keys(statuses)) if (!JOBS.includes(job)) errors.push(`unknown job result ${job}`);
  return { ok: errors.length === 0, errors, errorDetails };
}

const isProsePath = (file) => PROSE_PATH.test(file);

module.exports = { FULL_SHARD_COUNT, createCiPlan, validateCiPlan, verifyCiResults, isProsePath };
