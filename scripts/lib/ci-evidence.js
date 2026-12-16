'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync, spawnSync } = require('node:child_process');
const { FULL_SHARD_COUNT } = require('./ci-plan');

const PLAN_ENTRY = 'ci-plan.json';
const SHARD_ENTRY = 'dhpk-test-timing.json';
const CI_WORKFLOW_PATH = '.github/workflows/ci.yml';
const PLAN_MAX_BYTES = 16 * 1024 * 1024;
// A hosts.yml under GH_CONFIG_DIR can select another host, so every call names this one.
const GH_HOSTNAME = 'github.com';

const REJECTION_REASONS = Object.freeze([
  'github-unavailable', 'no-release-pr', 'no-ci-run', 'untrusted-run', 'run-not-successful', 'plan-missing',
  'plan-invalid', 'plan-not-full', 'tree-not-recorded', 'tree-mismatch', 'checkout-mismatch', 'shards-incomplete',
]);

function failure(reason, detail) {
  return { ok: false, reason, detail };
}

// An access failure is a named result for the caller, never an exception it must translate.
class GithubUnavailable extends Error {}

function unavailable(message) {
  return new GithubUnavailable(message);
}

function runGh(args, encoding, timeout) {
  const env = { ...process.env };
  // Never let ambient gh targeting redirect the checker to another host or repo.
  delete env.GH_REPO;
  delete env.GH_HOST;
  const result = spawnSync('gh', args, { env, encoding, timeout, maxBuffer: 64 * 1024 * 1024 });
  // The raw response is never printed: a failed check must not carry PR or auth details into a log.
  if (result.error || result.status !== 0) throw new Error(`gh command failed: ${args.slice(0, 2).join(' ')}`);
  return result.stdout;
}

function ghAdapter() {
  return {
    json(endpoint) {
      const output = runGh(['api', endpoint, '--hostname', GH_HOSTNAME], 'utf8', 30000);
      try { return JSON.parse(output); } catch { throw new Error('invalid gh API JSON'); }
    },
    bytes(endpoint) {
      return runGh(['api', endpoint, '--hostname', GH_HOSTNAME], null, 60000);
    },
  };
}

function memoryAdapter({ json = {}, bytes = {} } = {}) {
  const read = (table, endpoint) => {
    if (!Object.hasOwn(table, endpoint)) throw new Error(`gh command failed: api ${endpoint}`);
    if (table[endpoint] instanceof Error) throw table[endpoint];
    return table[endpoint];
  };
  return { json: (endpoint) => read(json, endpoint), bytes: (endpoint) => read(bytes, endpoint) };
}

// Any throw from an adapter call becomes the one named failure.
function guarded(github) {
  const call = (method) => (endpoint) => {
    try { return github[method](endpoint); } catch (error) { throw unavailable(error.message); }
  };
  return { json: call('json'), bytes: call('bytes') };
}

// Pages through a REST collection (an array response when no collection key is named); both the
// total_count form and the short-page form end the walk.
function allPages(github, endpoint, collection) {
  const rows = [];
  for (let number = 1; number <= 1000; number += 1) {
    const value = github.json(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${number}`);
    const batch = collection ? value?.[collection] : value;
    if (!Array.isArray(batch)) throw unavailable(`invalid ${collection || 'array'} page from GitHub`);
    rows.push(...batch);
    if (Number.isSafeInteger(value?.total_count)) {
      if (rows.length >= value.total_count) return rows;
      if (batch.length === 0) throw unavailable(`incomplete ${collection} pagination`);
    } else if (batch.length < 100) return rows;
  }
  throw unavailable(`${collection} pagination limit exceeded`);
}

// Reads one named entry from a zip held in memory. Sizes come from the central directory because
// upload-artifact archives may use data descriptors; zip64, encryption and unknown methods fail closed.
function zipEntry(buffer, wanted) {
  const bad = (reason) => new Error(`CI plan archive is unreadable: ${reason}`);
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw bad('too short');
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 0xffff); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw bad('no end-of-directory record');
  const count = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  for (let n = 0; n < count; n += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) throw bad('bad central directory');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const next = cursor + 46 + nameLength + buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
    const local = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    cursor = next;
    if (name !== wanted) continue;
    if (flags & 1 || compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw bad('unsupported entry');
    if (size > PLAN_MAX_BYTES || local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) throw bad('bad entry');
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (start + compressed > buffer.length) throw bad('truncated entry');
    const data = buffer.subarray(start, start + compressed);
    let bytes;
    try {
      if (method === 0) bytes = data;
      else if (method === 8) bytes = zlib.inflateRawSync(data, { maxOutputLength: PLAN_MAX_BYTES });
      else throw bad(`compression method ${method}`);
    } catch (error) {
      throw error.message.startsWith('CI plan archive') ? error : bad('corrupt entry');
    }
    if (bytes.length !== size) throw bad('size mismatch');
    return bytes.toString('utf8');
  }
  throw bad(`no ${wanted} entry`);
}

const listArtifacts = (github, repo, run) => allPages(github, `repos/${repo}/actions/runs/${run.id}/artifacts`, 'artifacts');

const liveArtifact = (artifacts, name) => artifacts
  .find((entry) => entry && entry.name === name && entry.expired !== true && Number.isSafeInteger(entry.id));

const downloadEntry = (github, repo, artifact, entry) => zipEntry(github.bytes(`repos/${repo}/actions/artifacts/${artifact.id}/zip`), entry);

// Reads the plan artifact of one run's latest attempt. Artifact names carry the attempt, so an older
// attempt's plan is never read for a newer one.
function readPlan(github, repo, run, head) {
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return failure('plan-invalid', `CI run ${run.id} has no run attempt`);
  const name = `dhpk-ci-plan-${run.id}-${run.run_attempt}`;
  const artifact = liveArtifact(listArtifacts(github, repo, run), name);
  if (!artifact) return failure('plan-missing', `CI run ${run.id} has no CI plan artifact ${name}`);
  let plan;
  try { plan = JSON.parse(downloadEntry(github, repo, artifact, PLAN_ENTRY)); }
  catch (error) {
    if (error instanceof GithubUnavailable) throw error;
    return failure('plan-invalid', error.message.startsWith('CI plan archive')
      ? `${error.message} (run ${run.id}, ${name})` : `CI plan JSON is invalid (run ${run.id}, ${name})`);
  }
  if (!(plan && typeof plan === 'object' && plan.identities?.headSha === head)) {
    return failure('plan-invalid', `CI plan ${name} belongs to a different head (${plan?.identities?.headSha ?? 'unknown'}); expected ${head}`);
  }
  return { ok: true, run: { id: run.id, attempt: run.run_attempt }, artifact: name, plan };
}

// The newest successful CI run at a PR head, with its plan. The delivery gate's question: it applies
// no trust filter beyond the workflow name, because the gate also recomputes the mode itself.
function ciRunForHead({ repo, head, github: adapter }) {
  const github = guarded(adapter);
  try {
    const runs = allPages(github, `repos/${repo}/actions/runs?head_sha=${head}`, 'workflow_runs')
      .filter((run) => run && run.name === 'CI' && run.head_sha === head &&
        run.status === 'completed' && run.conclusion === 'success' && Number.isSafeInteger(run.id));
    if (runs.length === 0) return failure('no-ci-run', `no successful CI workflow run at ${head}`);
    return readPlan(github, repo, runs.reduce((a, b) => (b.id > a.id ? b : a)), head);
  } catch (error) {
    if (error instanceof GithubUnavailable) return failure('github-unavailable', error.message);
    throw error;
  }
}

const newest = (runs) => runs.reduce((a, b) => (b.id > a.id ? b : a));

// The environment for a git child that must read exactly the checkout it is given: no GIT_DIR,
// GIT_WORK_TREE or other GIT_* redirect, and no replace refs rewriting objects.
function gitEnvironment(base = process.env) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (!name.startsWith('GIT_')) env[name] = value;
  }
  env.GIT_NO_REPLACE_OBJECTS = '1';
  return env;
}

function gitOut(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: gitEnvironment(),
    }).trim() || null;
  } catch { return null; }
}

// The merged develop-to-main PR whose merge commit is the release commit.
function releasePull(github, repo, commit) {
  const pull = allPages(github, `repos/${repo}/commits/${commit}/pulls`)
    .find((entry) => entry && entry.merged_at && entry.base?.ref === 'main' && entry.head?.ref === 'develop' &&
      entry.head.repo?.full_name === repo && entry.merge_commit_sha === commit && typeof entry.head.sha === 'string');
  return pull ? { number: pull.number, headSha: pull.head.sha } : null;
}

// The first fact that does not tie the run to this repository's own CI workflow for this PR head, or null.
function untrustedFact(run, repo, head) {
  const bad = [
    ['head_sha', run.head_sha, head],
    ['head_repository', run.head_repository?.full_name, repo],
    ['path', run.path, CI_WORKFLOW_PATH],
    ['event', run.event, 'pull_request'],
    ['repository', run.repository?.full_name, repo],
    ['head_branch', run.head_branch, 'develop'],
  ].find(([, actual, expected]) => actual !== expected);
  return bad ? `${bad[0]} is ${JSON.stringify(bad[1])}` : null;
}

// Trust is decided before "newest", so a fork run at the same head can neither win nor force the fallback.
function newestTrustedRun(github, repo, head) {
  const runs = allPages(github, `repos/${repo}/actions/runs?head_sha=${head}`, 'workflow_runs')
    .filter((run) => run && run.name === 'CI' && Number.isSafeInteger(run.id));
  if (runs.length === 0) return failure('no-ci-run', `no CI workflow run at ${head}`);
  const trusted = runs.filter((run) => untrustedFact(run, repo, head) === null);
  if (trusted.length === 0) {
    const run = newest(runs);
    return failure('untrusted-run', `CI run ${run.id} is not trusted: ${untrustedFact(run, repo, head)}`);
  }
  const run = newest(trusted);
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    return failure('run-not-successful', `newest trusted CI run ${run.id} is ${run.status}/${run.conclusion}`);
  }
  return { ok: true, run };
}

// Writes every shard report of the run's latest attempt under its artifact name, where the verifier looks.
function fetchShards(github, repo, run, directory) {
  const artifacts = listArtifacts(github, repo, run);
  const problems = [];
  const reports = [];
  for (let index = 0; index < FULL_SHARD_COUNT; index += 1) {
    const name = `dhpk-test-timing-${run.id}-${run.run_attempt}-shard-${index}`;
    const artifact = liveArtifact(artifacts, name);
    if (!artifact) { problems.push(`shard ${index} timing artifact is missing`); continue; }
    try {
      const text = downloadEntry(github, repo, artifact, SHARD_ENTRY);
      reports.push({ index, report: JSON.parse(text) });
      fs.mkdirSync(path.join(directory, name));
      fs.writeFileSync(path.join(directory, name, SHARD_ENTRY), text);
    } catch (error) {
      if (error instanceof GithubUnavailable) throw error;
      problems.push(`shard ${index} timing artifact is unreadable`);
    }
  }
  return { problems, reports };
}

// Rejections 8 to 10: which tree every run recorded, and whether it is the tagged one.
function treeRejection({ commit, root, plan, artifact, reports }) {
  const recorded = [['CI plan', plan.identities.checkoutTree], ...reports.map(({ index, report }) => [`shard ${index}`, report?.source_tree])];
  const missing = recorded.find(([, tree]) => typeof tree !== 'string' || tree.length === 0);
  if (missing) return failure('tree-not-recorded', `${missing[0]} of ${artifact} records no tested tree`);
  const tagged = gitOut(root, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`]);
  const different = tagged && recorded.find(([, tree]) => tree !== tagged);
  if (different) return failure('tree-mismatch', `${different[0]} tested tree ${different[1]}, not the tagged tree ${tagged}`);
  if (!tagged || gitOut(root, ['rev-parse', 'HEAD']) !== commit) {
    return failure('checkout-mismatch', `the checkout at ${root} is not commit ${commit}`);
  }
  return null;
}

function shardsRejection({ root, directory, run, plan, tree, problems }) {
  if (problems.length > 0) return failure('shards-incomplete', problems.slice(0, 5).join('; '));
  // Loaded late: the verifier requires the test runner, which the delivery gate must not load.
  const { verifyShardReports } = require('../ci/verify-test-shards');
  const result = verifyShardReports({
    root, directory, shardCount: FULL_SHARD_COUNT, runId: String(run.id), runAttempt: String(run.run_attempt),
    checkoutSha: plan.identities.checkoutSha, headSha: plan.identities.headSha, treeSha: tree, skipHeadroom: true,
  });
  return result.ok ? null : failure('shards-incomplete', result.errors.slice(0, 5).join('; '));
}

function checkRelease({ repo, commit, root, github }) {
  const pull = releasePull(github, repo, commit);
  if (!pull) return failure('no-release-pr', `no merged develop to main PR has merge commit ${commit}`);
  const selected = newestTrustedRun(github, repo, pull.headSha);
  if (!selected.ok) return selected;
  const found = readPlan(github, repo, selected.run, pull.headSha);
  if (!found.ok) return found;
  if (found.plan.mode !== 'full') return failure('plan-not-full', `CI plan ${found.artifact} has mode ${JSON.stringify(found.plan.mode)}`);
  const planTree = found.plan.identities.checkoutTree;
  if (typeof planTree !== 'string' || planTree.length === 0) return failure('tree-not-recorded', `CI plan ${found.artifact} records no tested tree`);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-ci-shards-'));
  try {
    const { problems, reports } = fetchShards(github, repo, selected.run, directory);
    const treeProblem = treeRejection({ commit, root, plan: found.plan, artifact: found.artifact, reports });
    if (treeProblem) return treeProblem;
    // The tree checks passed, so every recorded tree is the tagged one.
    const shardProblem = shardsRejection({ root, directory, run: selected.run, plan: found.plan, tree: planTree, problems });
    if (shardProblem) return shardProblem;
    return { ok: true, run: { ...found.run, url: selected.run.html_url }, pull, tree: planTree };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// Whether the release PR's Full-Suite Evidence covers this exact commit: accepted with the run, or one named reason.
function releaseEvidence({ repo, commit, root, github: adapter }) {
  try {
    const checked = checkRelease({ repo, commit, root, github: guarded(adapter) });
    if (!checked.ok) return { accepted: false, reason: checked.reason, detail: checked.detail };
    return { accepted: true, run: checked.run, pull: checked.pull, tree: checked.tree };
  } catch (error) {
    if (error instanceof GithubUnavailable) return { accepted: false, reason: 'github-unavailable', detail: error.message };
    throw error;
  }
}

module.exports = { ciRunForHead, releaseEvidence, ghAdapter, memoryAdapter, gitEnvironment, REJECTION_REASONS };
