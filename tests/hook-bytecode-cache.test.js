'use strict';

// ADR 0047 (#1702): hooks run the command gate with plain `python3`, so Python
// caches bytecode in the installed plugin's scripts/hooks/_lib/__pycache__.
// Each test copies the hook tree into a fresh package root (ADR 0038 resolves
// resources from the physical script), so the cache starts empty.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { ROOT, rmRepo } = require('./_lib/hookharness');
const { BLOCK, ALLOW, mkBranchRepo, bashHook, expectStatus } = require('./_lib/hookbypass');

const FRESH_COMMAND = 'npm test | tee out.log';
const BLOCKED_COMMAND = 'git commit --no-verify -m x';

function freshPackage() {
  const pkg = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-bytecode-')));
  fs.cpSync(path.join(ROOT, 'scripts', 'hooks'), path.join(pkg, 'scripts', 'hooks'), {
    recursive: true,
    filter: (src) => path.basename(src) !== '__pycache__',
  });
  return pkg;
}

function withFixture(fn) {
  const pkg = freshPackage();
  const repo = mkBranchRepo('feature/x', { prefix: 'dhpk-bytecode-repo-' });
  const lib = path.join(pkg, 'scripts', 'hooks', '_lib');
  try {
    return fn({ lib, repo, dispatch: path.join(pkg, 'scripts', 'hooks', 'pre-bash-dispatch.sh') });
  } finally {
    fs.chmodSync(lib, 0o755);
    rmRepo(pkg);
    rmRepo(repo);
  }
}

function dispatch(fixture, command) {
  return bashHook(fixture.dispatch, command, { cwd: fixture.repo });
}

function pycacheFiles(lib) {
  const dir = path.join(lib, '__pycache__');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

test('testDispatch_nonTrivialCommandOnFreshRoot_writesGateModuleBytecode', () => {
  withFixture((fixture) => {
    assert.deepStrictEqual(pycacheFiles(fixture.lib), []);
    expectStatus(dispatch(fixture, FRESH_COMMAND), ALLOW, 'fresh root');
    const files = pycacheFiles(fixture.lib);
    assert.ok(
      files.some((name) => /^command_git_gate\.cpython-\d+\.pyc$/.test(name)),
      `expected command_git_gate bytecode, got [${files.join(', ')}]`
    );
  });
});

test('testDispatch_readOnlyLib_keepsVerdictAndWritesNothing', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;
  let writable;
  withFixture((fixture) => {
    writable = dispatch(fixture, FRESH_COMMAND);
  });
  withFixture((fixture) => {
    fs.chmodSync(fixture.lib, 0o555);
    const readOnly = dispatch(fixture, FRESH_COMMAND);
    assert.strictEqual(readOnly.status, writable.status);
    assert.strictEqual(readOnly.stderr, writable.stderr);
    assert.deepStrictEqual(pycacheFiles(fixture.lib), []);
  });
});

test('testDispatch_warmCache_blockedCommandStaysBlocked', () => {
  withFixture((fixture) => {
    expectStatus(dispatch(fixture, BLOCKED_COMMAND), BLOCK, 'cold');
    expectStatus(dispatch(fixture, BLOCKED_COMMAND), BLOCK, 'warm');
  });
});

run('hook-bytecode-cache');
