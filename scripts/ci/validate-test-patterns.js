#!/usr/bin/env node
'use strict';

// Ratchet for three test-writing patterns in tests/**/*.test.js. Each file's
// count per kind must equal the committed allowlist
// (tests/_lib/test-pattern-allowlist.json): above it fails (a new hit), below
// it fails (lower the count or delete the entry), so the totals only shrink.
//
// Scanned: every *.test.js under tests/ at any depth, except directories named
// `fixtures` or `_lib`. tests/on-demand is scanned although run-all.js skips
// it. A directory symlink is not followed. A symlinked *.test.js is rejected
// because run-all.js would run it but this scan would not read it.
//
// One hit is one line. A line matching several rules of one kind counts once;
// a line may count for several kinds. The scan is line based: calls split
// across lines and delays held in variables are not seen.
//
// Kinds and rules:
//   fixed-wait: a line matching any of
//     \bAtomics\.wait\(
//     \bsetTimeout\(.*,\s*\d[\d_]*(?:\.\d+)?\s*\)    (numeric literal delay)
//     \btime\.sleep\(
//     \bsleep\s+\d
//     \b(?:spawnSync|execFileSync)\(\s*(?:'(?:\/bin\/)?sleep'|"(?:\/bin\/)?sleep")
//     Fix: wait on a completion signal (marker file, exit event, or pollUntil
//     in tests/_lib/poll-until.js) or inject a clock or timeout.
//   wall-clock-bound: a line containing `assert` that also matches
//     (?<![-\w/'"])(?:(?:Date\.now\(\)|performance\.now\(\))\s*-\s*\w+|(?:\w+\.)?(?:elapsed|duration|took)\w*)\s*\)?\s*<=?\s*[\w.(]
//     Only `<` and `<=` count; `>` and `>=` assert that a wait happened.
//     Fix: assert the outcome, not elapsed time; bound the work with an
//     injected timeout.
//   live-markdown-read: a line matching \breadFileSync\(.*\.md['"`] that also
//     matches \b(?:ROOT|REPO_ROOT|repoRoot)\b|__dirname and does not contain
//     `fixtures`.
//     Fix: assert structure through a parser or a small fixture instead of the
//     shipped file, per skills/flow-guide/references/testing-policy.md (do not
//     test shipped wording).
//
// Exemptions live only in the allowlist file; no inline comment is supported.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const ALLOWLIST_REL = 'tests/_lib/test-pattern-allowlist.json';
const SKIPPED_DIRS = new Set(['fixtures', '_lib']);

const MARKDOWN_POLICY = 'skills/flow-guide/references/testing-policy.md';

const KINDS = {
  'fixed-wait': {
    fix: 'wait on a completion signal (marker file, exit event, polled condition; pollUntil in tests/_lib/poll-until.js) or inject a clock or timeout instead of sleeping',
    matches: (line) => FIXED_WAIT.some((re) => re.test(line)),
  },
  'wall-clock-bound': {
    fix: 'assert the outcome, not elapsed time; bound the work with an injected timeout',
    matches: (line) => line.includes('assert') && WALL_CLOCK.test(line),
  },
  'live-markdown-read': {
    fix: `assert structure through a parser or a small fixture instead of the shipped file, per ${MARKDOWN_POLICY} (do not test shipped wording)`,
    matches: (line) => MARKDOWN_READ.test(line) && REPO_PATH.test(line) && !line.includes('fixtures'),
  },
};

const FIXED_WAIT = [
  /\bAtomics\.wait\(/,
  /\bsetTimeout\(.*,\s*\d[\d_]*(?:\.\d+)?\s*\)/,
  /\btime\.sleep\(/,
  /\bsleep\s+\d/,
  /\b(?:spawnSync|execFileSync)\(\s*(?:'(?:\/bin\/)?sleep'|"(?:\/bin\/)?sleep")/,
];
const WALL_CLOCK = /(?<![-\w/'"])(?:(?:Date\.now\(\)|performance\.now\(\))\s*-\s*\w+|(?:\w+\.)?(?:elapsed|duration|took)\w*)\s*\)?\s*<=?\s*[\w.(]/;
const MARKDOWN_READ = /\breadFileSync\(.*\.md['"`]/;
const REPO_PATH = /\b(?:ROOT|REPO_ROOT|repoRoot)\b|__dirname/;

function isTestFileName(name) {
  return name.endsWith('.test.js');
}

// Returns { files: [relative paths of regular test files], problems }.
function listTestFiles(testsDir) {
  const files = [];
  const problems = [];
  const walk = (dir, relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      problems.push(`cannot read directory ${relDir || 'tests'}: ${error.code || error.message}`);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        if (isTestFileName(entry.name)) {
          problems.push(`symlinked test file ${rel} is run by tests/run-all.js but not scanned; replace it with the real file`);
        }
      } else if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(path.join(dir, entry.name), rel);
      } else if (isTestFileName(entry.name)) {
        files.push(rel);
      }
    }
  };
  walk(testsDir, '');
  return { files, problems };
}

function countLines(text) {
  const counts = {};
  for (const line of text.split('\n')) {
    for (const [kind, rule] of Object.entries(KINDS)) {
      if (rule.matches(line)) counts[kind] = (counts[kind] || 0) + 1;
    }
  }
  return counts;
}

// Returns { counts: { "<file relative to tests/>": { "<kind>": N } }, problems, files }.
function scan(root) {
  const testsDir = path.join(root, 'tests');
  const listed = listTestFiles(testsDir);
  const counts = {};
  const problems = [...listed.problems];
  for (const rel of listed.files) {
    let text;
    try {
      text = fs.readFileSync(path.join(testsDir, rel), 'utf8');
    } catch (error) {
      problems.push(`cannot read ${rel}: ${error.code || error.message}`);
      continue;
    }
    const fileCounts = countLines(text);
    if (Object.keys(fileCounts).length > 0) counts[rel] = fileCounts;
  }
  return { counts, problems, files: new Set(listed.files) };
}

function countTestPatterns(root = ROOT) {
  const { counts, problems } = scan(root);
  return { counts, problems };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Returns { allowlist } or { error } without throwing.
function loadAllowlist(root) {
  const file = path.join(root, ALLOWLIST_REL);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { allowlist: {} };
    return { error: `cannot read ${ALLOWLIST_REL}: ${error.code || error.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { error: `${ALLOWLIST_REL} is not valid JSON: ${error.message}` };
  }
  if (!isPlainObject(parsed)) return { error: `${ALLOWLIST_REL} must be a JSON object keyed by test file` };
  return { allowlist: parsed };
}

function badKeyProblem(key) {
  if (key.includes('\\')) return `allowlist key ${JSON.stringify(key)} must not contain a backslash`;
  if (key.includes('..')) return `allowlist key ${JSON.stringify(key)} must not contain ..`;
  if (path.posix.isAbsolute(key) || /^[A-Za-z]:/.test(key)) return `allowlist key ${JSON.stringify(key)} must be a relative path`;
  if (!isTestFileName(key)) return `allowlist key ${JSON.stringify(key)} must be a relative *.test.js path`;
  return null;
}

// Validates one allowlist entry's shape; returns { allowed: { kind: count }, problems }.
function readEntry(key, entry) {
  const problems = [];
  const allowed = {};
  if (!isPlainObject(entry)) {
    return { allowed, problems: [`allowlist entry for ${key} must be an object keyed by kind`] };
  }
  for (const [kind, spec] of Object.entries(entry)) {
    if (!Object.hasOwn(KINDS, kind)) {
      problems.push(`${key}: unknown kind ${JSON.stringify(kind)} in allowlist (known: ${Object.keys(KINDS).join(', ')})`);
      continue;
    }
    if (!isPlainObject(spec)) {
      problems.push(`${key} ${kind}: allowlist value must be an object with count and reason`);
      continue;
    }
    if (typeof spec.reason !== 'string' || spec.reason.trim() === '') {
      problems.push(`${key} ${kind}: allowlist reason must be a non-empty string`);
    }
    if (!Number.isInteger(spec.count) || spec.count < 1) {
      problems.push(`${key} ${kind}: allowlist count must be a positive integer`);
      continue;
    }
    allowed[kind] = spec.count;
  }
  return { allowed, problems };
}

function ratchetProblems(file, kind, actual, allowed) {
  if (actual > allowed) {
    return [`new ${kind} in ${file}: ${actual} found, ${allowed} allowed; ${KINDS[kind].fix}`];
  }
  if (actual < allowed) {
    const action = actual === 0 ? 'delete the entry' : `lower the count to ${actual}`;
    return [`${kind} in ${file}: ${actual} found, ${allowed} allowed; ${action} in ${ALLOWLIST_REL} so the ratchet only shrinks`];
  }
  return [];
}

function validateTestPatterns(root = ROOT) {
  const loaded = loadAllowlist(root);
  if (loaded.error) return [loaded.error];

  const { counts, problems: scanProblems, files } = scan(root);
  const problems = [...scanProblems];
  const allowedByFile = {};

  for (const key of Object.keys(loaded.allowlist).sort()) {
    const keyProblem = badKeyProblem(key);
    if (keyProblem) {
      problems.push(keyProblem);
      continue;
    }
    const entry = readEntry(key, loaded.allowlist[key]);
    problems.push(...entry.problems);
    if (!files.has(key)) {
      problems.push(`stale allowlist entry ${key}: not a scanned test file`);
      continue;
    }
    allowedByFile[key] = entry.allowed;
  }

  const comparable = new Set([...Object.keys(counts), ...Object.keys(allowedByFile)]);
  for (const file of [...comparable].sort()) {
    const actual = counts[file] || {};
    const allowed = allowedByFile[file] || {};
    for (const kind of Object.keys(KINDS)) {
      const a = actual[kind] || 0;
      const b = allowed[kind] || 0;
      if (a === 0 && b === 0) continue;
      problems.push(...ratchetProblems(file, kind, a, b));
    }
  }
  return problems;
}

if (require.main === module) {
  const errors = validateTestPatterns();
  errors.forEach((error) => process.stderr.write(`FAIL: ${error}\n`));
  if (errors.length === 0) process.stdout.write('PASS: test patterns\n');
  process.exitCode = errors.length === 0 ? 0 : 1;
}

module.exports = { validateTestPatterns, countTestPatterns };
