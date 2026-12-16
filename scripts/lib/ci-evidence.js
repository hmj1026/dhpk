'use strict';

const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const PLAN_ENTRY = 'ci-plan.json';
const PLAN_MAX_BYTES = 16 * 1024 * 1024;

function failure(reason, detail) {
  return { ok: false, reason, detail };
}

// An access failure is a named result for the caller, never an exception it must translate.
class GithubUnavailable extends Error {}

function unavailable(message) {
  return new GithubUnavailable(message);
}

function runGh(args, encoding, timeout) {
  const result = spawnSync('gh', args, { encoding, timeout, maxBuffer: 64 * 1024 * 1024 });
  // The raw response is never printed: a failed check must not carry PR or auth details into a log.
  if (result.error || result.status !== 0) throw new Error(`gh command failed: ${args.slice(0, 2).join(' ')}`);
  return result.stdout;
}

function ghAdapter() {
  return {
    json(endpoint) {
      const output = runGh(['api', endpoint], 'utf8', 30000);
      try { return JSON.parse(output); } catch { throw new Error('invalid gh API JSON'); }
    },
    bytes(endpoint) {
      return runGh(['api', endpoint], null, 60000);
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

// Pages through a REST collection; both the total_count form and the short-page form end the walk.
function allPages(github, endpoint, collection) {
  const rows = [];
  for (let number = 1; number <= 1000; number += 1) {
    const value = github.json(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${number}`);
    const batch = value?.[collection];
    if (!Array.isArray(batch)) throw unavailable(`invalid ${collection} page from GitHub`);
    rows.push(...batch);
    if (Number.isSafeInteger(value.total_count)) {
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

// Reads the plan artifact of one run's latest attempt. Artifact names carry the attempt, so an older
// attempt's plan is never read for a newer one.
function readPlan(github, repo, run, head) {
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return failure('plan-invalid', `CI run ${run.id} has no run attempt`);
  const name = `dhpk-ci-plan-${run.id}-${run.run_attempt}`;
  const artifact = allPages(github, `repos/${repo}/actions/runs/${run.id}/artifacts`, 'artifacts')
    .find((entry) => entry && entry.name === name && entry.expired !== true);
  if (!artifact || !Number.isSafeInteger(artifact.id)) return failure('plan-missing', `CI run ${run.id} has no CI plan artifact ${name}`);
  let plan;
  try { plan = JSON.parse(zipEntry(github.bytes(`repos/${repo}/actions/artifacts/${artifact.id}/zip`), PLAN_ENTRY)); }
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

module.exports = { ciRunForHead, ghAdapter, memoryAdapter };
