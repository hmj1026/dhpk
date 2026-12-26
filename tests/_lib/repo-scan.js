'use strict';

// Loaded before each test file by tests/run-all.js. A test that lists a
// repository directory can fail on a file that it never names, and
// scripts/maintainer/related-tests.js selects tests by the names in their text.
// So such a test is declared in test-scan-roots.json, which the selector reads.
// This observer fails a test file that lists an undeclared directory.
//
// It sees fs.readdirSync, fs.opendirSync and `git ls-files` or `git grep` of the
// test process. It does not see a listing in a child process.

const fs = require('node:fs');
const childProcess = require('node:child_process');
const path = require('node:path');

const TESTS_DIR = path.dirname(__dirname);
const ROOT = path.dirname(TESTS_DIR);
const TABLE = path.join(__dirname, 'test-scan-roots.json');
// Not tracked, so a change never names them.
const UNTRACKED = /^(?:\.git|node_modules|dist\/on-demand|\.dhpk-test-scratch[^/]*)(?:\/|$)/;

// These helpers ask which files are tracked, then list the directories they need.
// Declare by hand a test that checks the tracked files themselves through one of them.
const TRACKED_SET = /scripts[\\/]lib[\\/](?:file-tree|marketplace-skill-content)\.js/;

const below = (dir, root) => root === '.' || dir === root || dir.startsWith(`${root}/`);

// One root for several listed directories below it, at most two levels deep.
function scanRoots(dirs) {
  if (dirs.includes('.')) return ['.'];
  const byTop = new Map();
  for (const dir of dirs) {
    const [top, second] = dir.split('/');
    byTop.set(top, new Set([...(byTop.get(top) || []), second ? `${top}/${second}` : top]));
  }
  return [...byTop].map(([top, seconds]) => (seconds.size === 1 ? [...seconds][0] : top)).sort();
}

// The path arguments of `git ls-files`; a pattern, or none, means everything.
function listedPaths(args) {
  const paths = args.slice(args.indexOf('ls-files') + 1).filter((arg) => !arg.startsWith('-'));
  return args.includes('ls-files') && paths.length && !paths.some((arg) => /[*:]/.test(arg)) ? paths : ['.'];
}

function observe(file, declared) {
  const listed = new Set();
  const note = (dir, whole) => {
    const relative = path.relative(ROOT, path.resolve(String(dir))).split(path.sep).join('/');
    if (relative.startsWith('..') || path.isAbsolute(relative) || UNTRACKED.test(relative)) return;
    // The names at the top say nothing about the files below them.
    if (relative || whole) listed.add(relative || '.');
  };
  for (const name of ['readdirSync', 'opendirSync']) {
    const original = fs[name];
    fs[name] = function observed(dir, options, ...rest) {
      note(dir, Boolean(options?.recursive));
      return original.call(this, dir, options, ...rest);
    };
  }
  for (const name of ['execFileSync', 'spawnSync']) {
    const original = childProcess[name];
    childProcess[name] = function observed(command, args, options) {
      if (command === 'git' && Array.isArray(args) && args.some((arg) => arg === 'ls-files' || arg === 'grep')
        && !TRACKED_SET.test(new Error().stack)) {
        const at = args.indexOf('-C');
        const cwd = path.resolve(String(at < 0 ? options?.cwd || process.cwd() : args[at + 1]));
        for (const target of listedPaths(args)) note(path.resolve(cwd, target), true);
      }
      return original.call(this, command, args, options);
    };
  }
  process.on('exit', () => {
    const undeclared = [...listed].filter((dir) => !declared.some((root) => below(dir, root)));
    if (!undeclared.length) return;
    const entry = `${JSON.stringify(file)}: ${JSON.stringify(scanRoots([...declared, ...undeclared]))}`;
    console.error(`REPO SCAN in ${file}: it lists ${scanRoots(undeclared).join(', ')} of the repository; `
      + `set ${entry} in tests/_lib/test-scan-roots.json, so that scripts/maintainer/related-tests.js selects it`);
    if (!Number(process.exitCode)) process.exitCode = 1;
  });
}

const file = path.relative(TESTS_DIR, process.argv[1] || '').split(path.sep).join('/');
if (!file.startsWith('..') && file.endsWith('.test.js')) observe(file, JSON.parse(fs.readFileSync(TABLE, 'utf8'))[file] || []);
