'use strict';

// Owns where test files run: which shard a file goes to, and whether the
// committed duration table still describes the suite. Nothing else reads the
// table (tests/_lib/test-durations.json); callers use the functions exported below.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.join(__dirname, '..', '..');
const TABLE_FILE = path.join('tests', '_lib', 'test-durations.json');
const SLOW_SECONDS = 30;
const DRIFT_FACTOR = 2;
// A hook-replay file holds every worker of its shard while it runs.
const HOOK_REPLAY_FACTOR = 4;
const SIZE_BYTES_PER_UNIT = 2048;
const REGENERATE = 'node scripts/ci/regenerate-test-durations.js --run <run-id>';
const FIX = `after a full CI run whose tests all passed, run: ${REGENERATE}`;

function isPositiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

// Returns { table } or { problem } where problem is { kind, message }.
function loadTable(root) {
  const file = path.join(root, TABLE_FILE);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { problem: { kind: 'missing', message: `${TABLE_FILE} is missing; ${FIX}` } };
  }
  let table;
  try {
    table = JSON.parse(text);
  } catch (error) {
    return { problem: { kind: 'invalid', message: `${TABLE_FILE} is not valid JSON; ${FIX}` } };
  }
  if (!table || typeof table !== 'object' || Array.isArray(table)) {
    return { problem: { kind: 'invalid', message: `${TABLE_FILE} must be an object of file to seconds; ${FIX}` } };
  }
  const bad = Object.keys(table).filter((key) => !isPositiveNumber(table[key]));
  if (bad.length > 0) {
    return { problem: { kind: 'invalid', message: `${TABLE_FILE} has a non-positive duration for ${bad.join(', ')}; ${FIX}` } };
  }
  return { table };
}

function tableKey(file, root) {
  const relative = path.relative(path.join(root, 'tests'), path.resolve(file));
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join('/');
}

function isHookReplay(file) {
  const lane = path.join(__dirname, '..', '..', 'tests', '_lib', 'batch-lane.js');
  return fs.existsSync(lane) && require(lane).isHookBatchSuite(file);
}

function sizeWeight(file) {
  try {
    return Math.max(1, Math.ceil(fs.statSync(file).size / SIZE_BYTES_PER_UNIT));
  } catch (error) {
    return 1;
  }
}

function weightOf(file, table, root) {
  const key = tableKey(file, root);
  if (!table || key === null || !Object.hasOwn(table, key)) return sizeWeight(file);
  return table[key] * (isHookReplay(file) ? HOOK_REPLAY_FACTOR : 1);
}

// Greedy placement: most expensive file first onto the lightest shard, ties
// broken by input order so a plan is reproducible.
function placeFiles(files, shardCount, { root = DEFAULT_ROOT } = {}) {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new RangeError('shard count must be a positive integer');
  }
  const { table } = loadTable(root);
  const entries = files
    .map((file, index) => ({ file, index, weight: weightOf(file, table, root) }))
    .sort((left, right) => right.weight - left.weight || left.index - right.index);
  const shards = Array.from({ length: shardCount }, () => []);
  const loads = Array.from({ length: shardCount }, () => 0);
  for (const entry of entries) {
    const target = loads.indexOf(Math.min(...loads));
    shards[target].push(entry.file);
    loads[target] += entry.weight;
  }
  return shards;
}

function measuredProblem(entry, table) {
  const seconds = entry.durationMs / 1000;
  if (seconds <= SLOW_SECONDS) return null;
  const took = `${entry.file} took ${seconds.toFixed(1)} s`;
  if (!Object.hasOwn(table, entry.file)) {
    return { kind: 'absent', message: `${took} and has no entry in ${TABLE_FILE}; ${FIX}` };
  }
  const recorded = table[entry.file];
  if (seconds > recorded * DRIFT_FACTOR || seconds < recorded / DRIFT_FACTOR) {
    return { kind: 'drift', message: `${took} but ${TABLE_FILE} records ${recorded} s, more than a factor of ${DRIFT_FACTOR} apart; ${FIX}` };
  }
  return null;
}

// measured: [{ file, durationMs }] with file relative to tests/. Pass [] to
// check the table alone.
function durationProblems(measured, { root = DEFAULT_ROOT } = {}) {
  const { table, problem } = loadTable(root);
  if (problem) return [problem];
  const stale = Object.keys(table)
    .filter((key) => !fs.existsSync(path.join(root, 'tests', key)))
    .map((key) => ({ kind: 'stale', message: `${TABLE_FILE} has an entry for ${key}, which no longer exists; delete that line from ${TABLE_FILE}, or ${FIX}` }));
  const found = measured.map((entry) => measuredProblem(entry, table)).filter(Boolean);
  return [...stale, ...found];
}

// peers: [{ file, durationMs }], the other files of one shard. Returns how many times
// slower than the table they ran, or null when there is no usable table or no peer
// with a table entry; a peer without an entry counts on neither side.
function peerSlowRatio(peers, { root = DEFAULT_ROOT } = {}) {
  const { table } = loadTable(root);
  if (!table) return null;
  const known = peers.filter((peer) => Object.hasOwn(table, peer.file) && Number.isFinite(peer.durationMs) && peer.durationMs >= 0);
  if (known.length === 0) return null;
  const measuredMs = known.reduce((sum, peer) => sum + peer.durationMs, 0);
  const recordedMs = known.reduce((sum, peer) => sum + table[peer.file] * 1000, 0);
  return measuredMs / recordedMs;
}

module.exports = { placeFiles, durationProblems, peerSlowRatio };
