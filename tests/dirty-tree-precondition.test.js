'use strict';

// Coverage for issue #1728: dirty-tree precondition attribution at the head of
// `npm run check:generated` and in `tests/run-all.js` (`npm test`).

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { listDirtyCheckoutPaths, parsePorcelainV1Z } = require('../scripts/lib/platform-provenance');

const REPO = path.resolve(__dirname, '..');
const CLEAN_CHECKOUT_CLI = path.join(REPO, 'scripts', 'ci', 'check-clean-checkout.js');

const { cleanGitEnv, git, initGitRepo, withTmp, createRunAllFixture, runAll } = require('./_lib/run-all-checkout');

test('parsePorcelainV1Z handles modified, untracked, spaces, and renames', () => {
  const raw = [
    ' M scripts/a.js',
    '?? path with spaces/note.md',
    'R  new-name.js\0old-name.js',
    'MM scripts/a.js',
    '',
  ].join('\0');
  assert.deepStrictEqual(parsePorcelainV1Z(raw), [
    'old-name.js -> new-name.js',
    'path with spaces/note.md',
    'scripts/a.js',
  ]);
});

test('listDirtyCheckoutPaths returns empty on a clean repo and lists tracked and untracked edits', () => {
  withTmp('dhpk-dirty-paths-', (root) => {
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'v1\n');
    initGitRepo(root);
    assert.deepStrictEqual(listDirtyCheckoutPaths(root, { env: cleanGitEnv() }), []);

    fs.writeFileSync(path.join(root, 'tracked.txt'), 'v2\n');
    fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'nested', 'untracked file.txt'), 'new\n');
    assert.deepStrictEqual(listDirtyCheckoutPaths(root, { env: cleanGitEnv() }), [
      'nested/untracked file.txt',
      'tracked.txt',
    ]);
  });
});

test('check-clean-checkout passes on a clean repo and fails with dirty paths and commit-first guidance on a dirty repo', () => {
  withTmp('dhpk-check-clean-', (root) => {
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'clean\n');
    initGitRepo(root);

    const cleanRes = spawnSync(process.execPath, [CLEAN_CHECKOUT_CLI, '--repo-root', root], {
      cwd: root,
      env: cleanGitEnv(),
      encoding: 'utf8',
    });
    assert.strictEqual(cleanRes.status, 0, cleanRes.stdout + cleanRes.stderr);
    assert.match(cleanRes.stdout, /PASS \[check-clean-checkout\]: working tree is clean/);

    fs.writeFileSync(path.join(root, 'tracked.txt'), 'modified\n');
    fs.writeFileSync(path.join(root, 'extra.md'), 'untracked\n');

    const dirtyRes = spawnSync(process.execPath, [CLEAN_CHECKOUT_CLI, '--repo-root', root], {
      cwd: root,
      env: cleanGitEnv(),
      encoding: 'utf8',
    });
    assert.notStrictEqual(dirtyRes.status, 0, dirtyRes.stdout + dirtyRes.stderr);
    assert.match(dirtyRes.stderr, /PRECONDITION FAILED \[check:generated\]/);
    assert.match(dirtyRes.stderr, /commit first/i);
    assert.match(dirtyRes.stderr, /tracked\.txt/);
    assert.match(dirtyRes.stderr, /extra\.md/);
  });
});

test('check:generated precondition aborts before any downstream comparison on a dirty scratch checkout', () => {
  withTmp('dhpk-check-generated-dirty-', (root) => {
    const sentinel = path.join(root, '.downstream-ran');
    fs.mkdirSync(path.join(root, 'scripts', 'ci'), { recursive: true });
    fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
    for (const file of [
      ['scripts', 'ci', 'check-clean-checkout.js'],
      ['scripts', 'lib', 'platform-provenance.js'],
      ['scripts', 'lib', 'content-fingerprint.js'],
      ['scripts', 'lib', 'bounded-filesystem.js'],
      ['scripts', 'lib', 'host-executable.js'],
    ]) {
      fs.copyFileSync(path.join(REPO, ...file), path.join(root, ...file));
    }
    fs.writeFileSync(
      path.join(root, 'scripts', 'ci', 'downstream-sentinel.js'),
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(sentinel)}, 'ran\\n'); console.log('PASS [downstream]');\n`,
    );
    fs.writeFileSync(path.join(root, '.gitignore'), '/.downstream-ran\n');
    fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify({
      name: 'dirty-precondition-fixture',
      private: true,
      scripts: {
        'check:clean-checkout': 'node scripts/ci/check-clean-checkout.js',
        'check:downstream': 'node scripts/ci/downstream-sentinel.js',
        'check:generated': 'npm run check:clean-checkout && npm run check:downstream',
      },
    }, null, 2)}\n`);
    initGitRepo(root);

    // Clean checkout runs the precondition and proceeds to downstream checks.
    const cleanRun = spawnSync('npm', ['run', 'check:generated'], {
      cwd: root,
      env: cleanGitEnv(),
      encoding: 'utf8',
    });
    assert.strictEqual(cleanRun.status, 0, cleanRun.stdout + cleanRun.stderr);
    assert.ok(fs.existsSync(sentinel), 'clean checkout must run downstream checks');
    fs.rmSync(sentinel);

    // Dirty checkout stops at the first step before downstream runs.
    fs.writeFileSync(path.join(root, 'scratch-edit.js'), 'module.exports = 1;\n');
    const dirtyRun = spawnSync('npm', ['run', 'check:generated'], {
      cwd: root,
      env: cleanGitEnv(),
      encoding: 'utf8',
    });
    assert.notStrictEqual(dirtyRun.status, 0, dirtyRun.stdout + dirtyRun.stderr);
    assert.strictEqual(fs.existsSync(sentinel), false, 'downstream checks must not run when working tree is dirty');
    assert.match(dirtyRun.stderr, /PRECONDITION FAILED \[check:generated\]/);
    assert.match(dirtyRun.stderr, /commit first/i);
    assert.match(dirtyRun.stderr, /scratch-edit\.js/);
  });
});

function headLines(stdout) {
  return stdout.split('\n').filter((line) => line.startsWith('HEAD:'));
}

test('run-all prints one HEAD line before the summary: sha when clean, dirty marker when dirty (#1826)', () => {
  for (const jobs of [1, 2]) {
    withTmp(`dhpk-run-all-head-j${jobs}-`, (root) => {
      createRunAllFixture(root, {
        'one.test.js': "console.log('one: 1/1 passed');\n",
        'two.test.js': "console.log('two: 1/1 passed');\n",
      });
      const sha = git(root, ['rev-parse', 'HEAD']).trim();

      const clean = runAll(root, [], jobs);
      assert.strictEqual(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);
      assert.deepStrictEqual(headLines(clean.stdout), [`HEAD: ${sha}`], `jobs=${jobs}`);
      const lines = clean.stdout.split('\n').filter(Boolean);
      assert.deepStrictEqual(lines.slice(-3), [`HEAD: ${sha}`, '='.repeat(40), 'PASS: 2/2 test file(s) passed']);

      fs.writeFileSync(path.join(root, 'dirty-work.js'), '// uncommitted\n');
      const dirty = runAll(root, [], jobs);
      assert.strictEqual(dirty.status, 0, dirty.stderr);
      assert.match(dirty.stdout, /PASS: 2\/2 test file\(s\) passed/);
      assert.deepStrictEqual(headLines(dirty.stdout), [`HEAD: ${sha} (dirty)`], `jobs=${jobs}`);
    });
  }
});

test('run-all prints a HEAD line for an explicit file list and none in worker mode or outside git (#1826)', () => {
  withTmp('dhpk-run-all-head-modes-', (root) => {
    createRunAllFixture(root, { 'one.test.js': "console.log('one: 1/1 passed');\n" });
    const sha = git(root, ['rev-parse', 'HEAD']).trim();
    const file = path.join(root, 'tests', 'one.test.js');

    const explicit = runAll(root, [file]);
    assert.deepStrictEqual(headLines(explicit.stdout), [`HEAD: ${sha}`]);

    const worker = runAll(root, ['--worker', file]);
    assert.strictEqual(worker.status, 0, `${worker.stdout}\n${worker.stderr}`);
    assert.deepStrictEqual(headLines(worker.stdout), []);
    assert.match(worker.stdout, /PASS: 1\/1 test file\(s\) passed/);
  });
  withTmp('dhpk-run-all-head-nogit-', (root) => {
    createRunAllFixture(root, { 'one.test.js': "console.log('one: 1/1 passed');\n" });
    fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
    const result = runAll(root, [path.join(root, 'tests', 'one.test.js')]);
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.deepStrictEqual(headLines(result.stdout), []);
    assert.match(result.stdout, /PASS: 1\/1 test file\(s\) passed\s*$/);
  });
  withTmp('dhpk-run-all-head-nogit-parent-', (parent) => {
    fs.writeFileSync(path.join(parent, 'ancestor.txt'), 'ancestor\n');
    initGitRepo(parent);
    fs.writeFileSync(path.join(parent, 'dirty.txt'), 'dirty\n');
    const child = path.join(parent, 'child');
    createRunAllFixture(child, { 'one.test.js': "console.log('one: 1/1 passed');\n" });
    fs.rmSync(path.join(child, '.git'), { recursive: true, force: true });
    const result = runAll(child, [path.join(child, 'tests', 'one.test.js')]);
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.deepStrictEqual(headLines(result.stdout), []);
  });
});

test('checkout-state holds only the checkout helpers, and its parser reads renames and spaces', () => {
  const checkoutState = require('./_lib/checkout-state');
  assert.deepStrictEqual(
    Object.keys(checkoutState).sort(),
    ['inspectCheckoutCleanliness', 'parsePorcelainV1Z', 'readHeadLine'],
  );
  assert.deepStrictEqual(
    checkoutState.parsePorcelainV1Z(' M path with spaces/a.md\0R  new.js\0old.js\0'),
    ['old.js -> new.js', 'path with spaces/a.md'],
  );
});

test('run-all reads the HEAD line from its own checkout under inherited GIT_DIR and GIT_WORK_TREE', () => {
  withTmp('dhpk-run-all-head-env-', (parent) => {
    const root = path.join(parent, 'checkout');
    createRunAllFixture(root, { 'one.test.js': "console.log('one: 1/1 passed');\n" });
    const other = path.join(parent, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'seed.txt'), 'seed\n');
    initGitRepo(other);
    fs.writeFileSync(path.join(other, 'dirty.txt'), 'dirty\n');

    const result = spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js')], {
      cwd: root,
      env: cleanGitEnv({ GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other, DHPK_TEST_JOBS: '1' }),
      encoding: 'utf8',
      timeout: 30000,
    });

    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.deepStrictEqual(headLines(result.stdout), [`HEAD: ${git(root, ['rev-parse', 'HEAD']).trim()}`]);
  });
});

run('dirty-tree-precondition');
