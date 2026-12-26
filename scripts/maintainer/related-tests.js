#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Script } = require('node:vm');
const { codeOnly } = require('../lib/installer-modules');

const HOP_LIMIT = 20;
const GENERIC_DIRS = new Set(['scripts', 'lib', 'src', 'hosts', 'tests', 'skills']);

const GENERIC_STEMS = new Set(['action', 'index', 'SKILL', 'README', 'package']);
// Tests that list repository directories; tests/_lib/repo-scan.js keeps it complete.
const SCAN_ROOTS_FILE = 'tests/_lib/test-scan-roots.json';
const NOT_RUNNABLE_NOTE = '(not a runnable test, not listed)';

const USAGE = [
  'usage:',
  '  node scripts/maintainer/related-tests.js --base <ref> [--explain] [--root <dir>]',
  '  node scripts/maintainer/related-tests.js <path> [<path> ...] [--explain] [--root <dir>]',
  '',
  'options:',
  '  --base <ref>   Compare merge-base of <ref> and HEAD against the working tree',
  '  --root <dir>   Repository root (default: git top-level of current directory)',
  '  --explain      Write one line per (term, file) match to stderr, including',
  '                 non-runnable matches (marked "not a runnable test, not listed")',
  '  --help         Print this help message and exit 0',
  '',
  'search terms:',
  '  For each changed file: (a) repository-relative path, (b) stem without extension,',
  '  or (c) parent directory name when the stem is generic:',
  '  action, index (case-insensitive), SKILL, README (case-insensitive), package.',
  `  When a stem matches more than ${HOP_LIMIT} runnable tests and has distinctive`,
  '  ancestor directories, a test must also mention at least one of their names.',
  `  Ignored directories: ${[...GENERIC_DIRS].join(', ')}. --explain reports narrowed stems.`,
  '',
  '  For scripts/*.js and .cjs (including subdirectories), always list namesake tests',
  '  and direct relative literal require callers. Follow a second hop through scripts/',
  `  or tests/_lib/ only if both hops total at most ${HOP_LIMIT} unique tests per module.`,
  `  A test that lists a directory of a changed file is added to any other match (${SCAN_ROOTS_FILE}).`,
  '  This heuristic supplements the full CI suite.',
  '',
  'output:',
  '  stdout lists only runnable test files: paths under tests/ ending in .test.js',
  '  (the tests/**/*.test.js rule of tests/run-all.js). Every file under tests/ is',
  '  still searched; helpers and fixtures that match appear only in --explain.',
  '  A changed file under tests/ is listed only when it is itself a *.test.js.',
  '  With --base, renames report both the old and the new path.',
  '',
].join('\n');

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isGenericStem(stem) {
  if (GENERIC_STEMS.has(stem)) return true;
  const lower = stem.toLowerCase();
  return lower === 'index' || lower === 'readme';
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/').replace(/^\.\//, '');
}

function deriveTerms(relPath) {
  const normalized = toPosix(relPath);
  const base = path.posix.basename(normalized);
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const terms = [normalized];

  if (isGenericStem(stem)) {
    const dir = path.posix.dirname(normalized);
    if (dir && dir !== '.') {
      const parentDir = path.posix.basename(dir);
      if (parentDir && parentDir !== '.' && !terms.includes(parentDir)) {
        terms.push(parentDir);
      }
    }
    return terms;
  }

  if (stem && !terms.includes(stem)) {
    terms.push(stem);
  }
  return terms;
}

function parseArgs(argv) {
  const options = { base: null, root: null, explain: false, help: false, paths: [] };
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg === '--help') {
      options.help = true;
      return options;
    }
    if (!afterDoubleDash && arg === '--explain') {
      options.explain = true;
      continue;
    }
    if (!afterDoubleDash && (arg === '--base' || arg === '--root')) {
      requireValue(i + 1 < argv.length && typeof argv[i + 1] === 'string', `INVALID_ARGUMENTS: missing value for ${arg}`);
      const key = arg.slice(2);
      requireValue(options[key] === null, `INVALID_ARGUMENTS: duplicate ${arg}`);
      options[key] = argv[i + 1];
      i += 1;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      throw new Error(`INVALID_ARGUMENTS: unknown option '${arg}'`);
    }
    options.paths.push(arg);
  }

  const hasBase = options.base !== null;
  const hasPaths = options.paths.length > 0;
  requireValue(hasBase !== hasPaths, 'INVALID_ARGUMENTS: provide either --base <ref> or <path> [<path> ...], not both or neither');
  return options;
}

function runGit(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function resolveRoot(rootArg) {
  if (rootArg !== null) {
    const resolved = path.resolve(rootArg);
    requireValue(fs.existsSync(resolved) && fs.statSync(resolved).isDirectory(), `INVALID_ROOT: '${rootArg}' is not a directory`);
    return fs.realpathSync(resolved);
  }
  const result = runGit(process.cwd(), ['rev-parse', '--show-toplevel']);
  requireValue(!result.error && result.status === 0, 'INVALID_ROOT: current directory is not inside a git repository');
  return fs.realpathSync(result.stdout.trim());
}

function changedFilesFromBase(root, baseRef) {
  const mergeBaseRes = runGit(root, ['merge-base', baseRef, 'HEAD']);
  requireValue(!mergeBaseRes.error && mergeBaseRes.status === 0, `INVALID_REF: cannot resolve base ref '${baseRef}'`);
  const mergeBase = mergeBaseRes.stdout.trim();

  const diffRes = runGit(root, ['diff', '--no-renames', '--name-only', '-z', mergeBase]);
  requireValue(!diffRes.error && diffRes.status === 0, `GIT_FAILED: git diff failed for '${baseRef}'`);

  const untrackedRes = runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  requireValue(!untrackedRes.error && untrackedRes.status === 0, 'GIT_FAILED: git ls-files failed');

  const files = new Set();
  for (const raw of [diffRes.stdout, untrackedRes.stdout]) {
    for (const entry of raw.split('\0')) {
      if (entry) files.add(entry);
    }
  }
  return [...files].sort();
}

function validateExplicitPaths(root, rawPaths) {
  const files = new Set();
  for (const rawPath of rawPaths) {
    const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(root, rawPath);
    requireValue(fs.existsSync(candidate), `MISSING_PATH: '${rawPath}' does not exist under ${root}`);
    const realCandidate = fs.realpathSync(candidate);
    const rel = toPosix(path.relative(root, realCandidate));
    requireValue(rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel), `OUTSIDE_ROOT: '${rawPath}' is outside ${root}`);
    files.add(rel);
  }
  return [...files].sort();
}

function collectFiles(root, directory) {
  const start = path.join(root, directory);
  if (!fs.lstatSync(start, { throwIfNoEntry: false })?.isDirectory()) {
    return [];
  }
  const collected = [];
  const stack = [start];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        collected.push(toPosix(path.relative(root, fullPath)));
      }
    }
  }
  return collected.sort();
}

function isRunnableTest(relPath) {
  return relPath.startsWith('tests/') && relPath.endsWith('.test.js');
}

// A backtick in a regex can make codeOnly mask later calls. In a valid
// script, replacing the first letter with @ breaks code but leaves comments
// and string contents valid. Probe only masked candidates, without execution.
function isMaskedCall(source, index) {
  try {
    new Script(source.slice(0, index) + '@' + source.slice(index + 1));
    return false;
  } catch (error) {
    return error instanceof SyntaxError;
  }
}

function indexRequires(importers, files, file, source) {
  const calls = /(?<![.\w$])require\s*\(\s*(['"])(\.{1,2}\/[^'"\n]+)\1\s*\)/g;
  const literals = [...source.matchAll(calls)];
  if (!literals.length) return;
  try {
    new Script(source); // Compile for syntax only. Never run repository code.
  } catch {
    return;
  }
  const code = codeOnly(source);
  for (const match of literals) {
    const base = path.posix.join(path.posix.dirname(file), match[2]);
    if (base === '..' || base.startsWith('../')) continue;
    const target = [base, `${base}.js`, `${base}/index.js`].find(candidate => files.has(candidate));
    if (!target) continue;
    if (!code.startsWith('require', match.index) && !isMaskedCall(source, match.index)) continue;
    if (!importers.has(target)) importers.set(target, new Set());
    importers.get(target).add(file);
  }
}

function addConsumers(target, files, importers, matches, explanations) {
  function add(testFile, reason) {
    matches.add(testFile);
    explanations.push({ term: `${target} (${reason})`, testFile });
  }
  const namesake = `tests/${path.posix.parse(target).name}.test.js`;
  if (files.has(namesake)) add(namesake, 'namesake');

  const direct = importers.get(target) || [];
  const consumers = new Map();
  for (const file of direct) {
    if (isRunnableTest(file)) consumers.set(file, null);
    if (!file.startsWith('scripts/') && !file.startsWith('tests/_lib/')) continue;
    for (const test of importers.get(file) || []) {
      if (isRunnableTest(test) && !consumers.has(test)) consumers.set(test, file);
    }
  }
  if (consumers.size > HOP_LIMIT) {
    explanations.push({ term: target, testFile: `skipped hop 2: ${consumers.size} tests exceed limit ${HOP_LIMIT}` });
  }
  for (const [test, via] of consumers) {
    if (!via) add(test, 'direct require');
    else if (consumers.size <= HOP_LIMIT) add(test, `require via ${via}`);
  }
}

function searchTerms(changedFiles) {
  const terms = new Map();
  for (const file of changedFiles) {
    const [normalized, term] = deriveTerms(file);
    terms.set(normalized, null);
    if (!term || terms.get(term) === null) continue;
    const dirs = normalized.split('/').slice(0, -1).filter(dir => !GENERIC_DIRS.has(dir));
    // One unrestricted use keeps the term eligible for every matching test.
    if (!dirs.length || isGenericStem(path.posix.parse(normalized).name)) {
      terms.set(term, null);
      continue;
    }
    const group = terms.get(term) || { dirs: new Set(), hits: [] };
    for (const dir of dirs) group.dirs.add(dir);
    terms.set(term, group);
  }
  return terms;
}

// A test that lists a directory can fail on a file in it that it never names.
function scanningTests(root, changedFiles, testFiles) {
  const table = path.join(root, SCAN_ROOTS_FILE);
  if (!fs.existsSync(table)) return [];
  return Object.entries(JSON.parse(fs.readFileSync(table, 'utf8'))).flatMap(([name, roots]) => {
    const testFile = `tests/${name}`;
    const scanned = roots.find((dir) => changedFiles.some((file) => dir === '.' || file === dir || file.startsWith(`${dir}/`)));
    return scanned && testFiles.includes(testFile) ? [{ term: `lists ${scanned}`, testFile }] : [];
  });
}

function findRelatedTests({ root, changedFiles, testFiles }) {
  const matches = new Set();
  const explanations = [];
  const terms = searchTerms(changedFiles);

  for (const relPath of changedFiles) {
    const normalized = toPosix(relPath);
    if (normalized.startsWith('tests/') && fs.existsSync(path.join(root, normalized))) {
      if (isRunnableTest(normalized)) {
        matches.add(normalized);
        explanations.push({ term: '(changed test file)', testFile: normalized });
      } else {
        explanations.push({ term: '(changed test file)', testFile: normalized, note: NOT_RUNNABLE_NOTE });
      }
    }
  }

  const targets = changedFiles.map(toPosix).filter(file => /^scripts\/.*\.c?js$/.test(file));
  const scripts = targets.length ? collectFiles(root, 'scripts') : [];
  // Keep deleted targets resolvable even when absent from the working tree.
  const files = new Set([...scripts, ...targets, ...testFiles]);
  const importers = new Map();
  for (const file of scripts) {
    if (/\.c?js$/.test(file)) indexRequires(importers, files, file, fs.readFileSync(path.join(root, file), 'utf8'));
  }
  for (const testFile of testFiles) {
    const content = fs.readFileSync(path.join(root, testFile), 'utf8');
    const runnable = isRunnableTest(testFile);
    if (targets.length && (runnable || /^tests\/_lib\/.*\.c?js$/.test(testFile))) {
      indexRequires(importers, files, testFile, content);
    }
    for (const [term, group] of terms) {
      if (content.includes(term)) {
        if (runnable && group) {
          const contextual = [...group.dirs].some(dir => content.includes(dir));
          group.hits.push({ testFile, contextual });
          continue;
        }
        if (runnable) matches.add(testFile);
        explanations.push(runnable ? { term, testFile } : { term, testFile, note: NOT_RUNNABLE_NOTE });
      }
    }
  }

  for (const [term, group] of terms) {
    if (!group) continue;
    const narrowed = group.hits.length > HOP_LIMIT;
    if (narrowed) explanations.push({ term, testFile: `narrowed stem: ${group.hits.length} tests` });
    for (const { testFile, contextual } of group.hits) {
      if (narrowed && !contextual) continue;
      matches.add(testFile);
      explanations.push({ term, testFile });
    }
  }
  for (const target of targets) addConsumers(target, files, importers, matches, explanations);
  // Without another match the selection stays empty, and that runs the full suite.
  for (const found of matches.size ? scanningTests(root, changedFiles.map(toPosix), testFiles) : []) {
    matches.add(found.testFile);
    explanations.push(found);
  }
  return { matchedFiles: [...matches].sort(), explanations };
}

function main(argv = process.argv.slice(2)) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const root = resolveRoot(options.root);
    const changedFiles = options.base !== null
      ? changedFilesFromBase(root, options.base)
      : validateExplicitPaths(root, options.paths);
    const testFiles = collectFiles(root, 'tests');
    const { matchedFiles, explanations } = findRelatedTests({ root, changedFiles, testFiles });

    if (options.explain) {
      for (const { term, testFile, note } of explanations) {
        process.stderr.write(`${term}\t${testFile}${note ? `\t${note}` : ''}\n`);
      }
    }
    if (matchedFiles.length > 0) {
      process.stdout.write(`${matchedFiles.join('\n')}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`BLOCKED: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  deriveTerms,
  parseArgs,
  main,
};
