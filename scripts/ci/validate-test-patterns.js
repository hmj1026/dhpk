#!/usr/bin/env node
'use strict';

// Ratchet for five test-writing patterns in tests/**/*.test.js. Each file's
// count per kind must equal the committed allowlist
// (tests/_lib/test-pattern-allowlist.json): above it fails (a new hit), below
// it fails (lower the count or delete the entry), so the totals only shrink.
//
// Scanned: every *.test.js under tests/ at any depth, except directories named
// `fixtures` or `_lib`. tests/on-demand is scanned although run-all.js skips
// it. A directory symlink is not followed. A symlinked *.test.js is rejected
// because run-all.js would run it but this scan would not read it. The one
// exception is short-time-limit, which also reads every *.js under a `_lib`
// directory, because shared stubs and fixtures carry limits for many cases.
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
//   short-time-limit: a line without `assert` that gives a numeric literal
//     under 10000 ms (seconds converted) to a name ending in timeout,
//     timeoutMs, timeout_secs, _TIMEOUT_MS or _TIMEOUT_SECONDS (also as a
//     `=`, `??` or `||` default), to '--timeout' or '--timeout-ms', to
//     run_with_timeout, or to a `Date.now() +` deadline. Zero, products such as
//     `20 * 60`, and a bare `timeout` under 60 (seconds in hook and workflow
//     fixtures) do not count.
//     Fix: ANSWER_LIMIT_MS or runUntilKilled in tests/_lib/run-until-killed.js.
//
//   existence-wait: a loop that waits until a file exists: the condition of
//     `while (` or `for (` with `!existsSync(`, pollUntil with `existsSync(`
//     that is not negated, or a shell `while [ ! -f`, `while ! [ -f`,
//     `until [ -f` (also with -e, `[[` or `test`). The file exists before its
//     content is written, so the next read can be empty (#2601). A wait for the
//     removal of a file, and a walk up (`dir = path.dirname(dir)`), do not count.
//     Fix: hasContent in tests/_lib/poll-until.js, or `-s` in a shell loop.
//
// Exemptions live only in the allowlist file; no inline comment is supported.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const ALLOWLIST_REL = 'tests/_lib/test-pattern-allowlist.json';
const SKIPPED_DIRS = new Set(['fixtures']);
const LIB_PATH = /(?:^|\/)_lib\//;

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
  'short-time-limit': {
    fix: 'machine load reaches a short limit: a case that expects an answer uses ANSWER_LIMIT_MS, and a case that expects a kill uses runUntilKilled (both in tests/_lib/run-until-killed.js)',
    matches: (line) => !/\bassert\b/.test(line) && hasShortTimeLimit(line),
    scansLib: true,
  },
  'existence-wait': {
    fix: 'a file exists before its content is written; wait with hasContent in tests/_lib/poll-until.js, or with -s in a shell loop',
    matches: (line) => !WALK_UP.test(line) && (loopWaitsForExistence(line) || EXISTENCE_WAIT.some((re) => re.test(line))),
  },
};

// `existsSync(` alone, on fs, or on an inline require, also in an escaped child script.
const EXISTS_CALL = String.raw`(?:fs\.|require\(\\?['"](?:node:)?fs\\?['"]\)\.)?existsSync\(`;
const EXISTENCE_WAIT = [
  new RegExp(String.raw`\bpollUntil\(.*(?<![!\w.])` + EXISTS_CALL),
  /\bwhile\s+(?:!\s+(?:\[\[?|test)|(?:\[\[?|test)\s+!)\s+-[ef]\s/,
  /\buntil\s+(?:\[\[?|test)\s+-[ef]\s/,
];
const NEGATED_EXISTS = new RegExp(String.raw`!\s*` + EXISTS_CALL);
// The step of a walk up: `dir = path.dirname(dir)`.
const WALK_UP = /\b(\w+)\s*=\s*path\.dirname\(\s*\1\s*\)/;

// The text from start to the parenthesis that closes the loop header, or to the end of the line.
function loopHeader(line, start) {
  let depth = 1;
  for (let i = start; i < line.length; i += 1) {
    if (line[i] === '(') depth += 1;
    if (line[i] === ')') depth -= 1;
    if (depth === 0) return line.slice(start, i);
  }
  return line.slice(start);
}

// Only the condition counts: an absence check in the loop body is not a wait.
function loopWaitsForExistence(line) {
  return [...line.matchAll(/\b(while|for)\s*\(/g)].some((match) => {
    const header = loopHeader(line, match.index + match[0].length);
    const condition = match[1] === 'for' ? header.split(';')[1] || '' : header;
    return NEGATED_EXISTS.test(condition);
  });
}

const MIN_TIME_LIMIT_MS = 10000;
// Digits with an optional unit; not a fraction and not the first factor of a product.
const LIMIT_VALUE = String.raw`['"]?(\d[\d_]*)(m?s)?(?![\w.]|\s*\*)`;
// Each pattern captures the name the limit is given to, the digits and the unit.
const TIME_LIMITS = [
  new RegExp(String.raw`(?<![\w-])(\w*timeout(?:_?ms|_?secs?|_?seconds)?)['"]?\s*(?:[:=]|\?\?|\|\|)\s*(?:[\w.]+\s*(?:\?\?|\|\|)\s*)?` + LIMIT_VALUE, 'gi'),
  new RegExp(String.raw`['"]--(timeout(?:-ms)?)['"],\s*` + LIMIT_VALUE, 'g'),
  new RegExp(String.raw`\b(run_with_timeout)\s+` + LIMIT_VALUE, 'g'),
  new RegExp(String.raw`(\bDate\.now\(\))\s*\+\s*` + LIMIT_VALUE, 'g'),
];
const SECONDS_NAME = /(?:secs?|seconds)$|^run_with_timeout$/i;

function toMilliseconds(name, digits, unit) {
  const value = Number(digits.replace(/_/g, ''));
  if (!unit && value < 60 && /^timeout$/i.test(name)) return Infinity;
  return unit === 's' || (!unit && SECONDS_NAME.test(name)) ? value * 1000 : value;
}

function hasShortTimeLimit(line) {
  return TIME_LIMITS.some((pattern) => [...line.matchAll(pattern)].some(([, name, digits, unit]) => {
    const ms = toMilliseconds(name, digits, unit);
    return ms > 0 && ms < MIN_TIME_LIMIT_MS;
  }));
}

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

function isScannedPath(rel) {
  return LIB_PATH.test(rel) ? rel.endsWith('.js') : isTestFileName(rel);
}

// Returns { files: [relative paths of regular test and _lib files], problems }.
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
        if (isTestFileName(entry.name) && !LIB_PATH.test(rel)) {
          problems.push(`symlinked test file ${rel} is run by tests/run-all.js but not scanned; replace it with the real file`);
        }
      } else if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(path.join(dir, entry.name), rel);
      } else if (isScannedPath(rel)) {
        files.push(rel);
      }
    }
  };
  walk(testsDir, '');
  return { files, problems };
}

function countLines(text, inLib) {
  const counts = {};
  const rules = Object.entries(KINDS).filter(([, rule]) => !inLib || rule.scansLib);
  for (const line of text.split('\n')) {
    for (const [kind, rule] of rules) {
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
    const fileCounts = countLines(text, LIB_PATH.test(rel));
    if (Object.keys(fileCounts).length > 0) counts[rel] = fileCounts;
  }
  return { counts, problems, files: new Set(listed.files) };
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
  if (!isScannedPath(key)) return `allowlist key ${JSON.stringify(key)} must be a relative *.test.js path, or a *.js path under _lib`;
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
      problems.push(`stale allowlist entry ${key}: not a scanned file`);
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

module.exports = { validateTestPatterns };
