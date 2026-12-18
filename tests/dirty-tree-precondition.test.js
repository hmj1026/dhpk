'use strict';

// Coverage for issue #1728: dirty-tree precondition attribution at the head of
// `npm run check:generated` and in `tests/run-all.js` (`npm test`).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { listDirtyCheckoutPaths, parsePorcelainV1Z } = require('../scripts/lib/platform-provenance');
const { partitionOnDemandDependentFiles } = require('./_lib/on-demand-prebuild');

const REPO = path.resolve(__dirname, '..');
const CLEAN_CHECKOUT_CLI = path.join(REPO, 'scripts', 'ci', 'check-clean-checkout.js');

const LAUNCHER_OK = [
  '#!/usr/bin/env bash',
  'root="$(cd "$(dirname "$0")/.." && pwd)"',
  'case "$3" in agent-plugin) n=dhpk-agent;; cursor-plugin) n=dhpk-cursor;; agy-plugin) n=dhpk-agy;; esac',
  'mkdir -p "$root/dist/on-demand/$n"',
  'printf \'{"surface":"%s"}\\n\' "$3" > "$root/dist/on-demand/$n/built.json"',
  '',
].join('\n');

function cleanGitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_COMMON_DIR',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX',
    'DHPK_TEST_TIMING_CHILD',
    'DHPK_TEST_TIMING_FILE',
    'DHPK_TEST_SHARD_INDEX',
    'DHPK_TEST_SHARD_COUNT',
    'DHPK_TEST_TMP_ROOT',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(extra, key)) delete env[key];
  }
  return env;
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, env: cleanGitEnv(), encoding: 'utf8' });
}

function initGitRepo(root) {
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'dirty-precondition@example.invalid']);
  git(root, ['config', 'user.name', 'Dirty Precondition Test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'initial']);
}

function withTmp(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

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

function createRunAllFixture(root, testFiles) {
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'dhpk'), LAUNCHER_OK, { mode: 0o755 });
  for (const name of ['on-demand-packages.js', 'bounded-child-process.js', 'terminate-process-group.js', 'assertion-evidence.js', 'test-run-lock.js', 'test-schedule.js']) {
    fs.copyFileSync(path.join(REPO, 'scripts', 'lib', name), path.join(root, 'scripts', 'lib', name));
  }
  fs.copyFileSync(path.join(REPO, 'tests', 'run-all.js'), path.join(root, 'tests', 'run-all.js'));
  fs.copyFileSync(path.join(REPO, 'tests', '_lib', 'on-demand-prebuild.js'), path.join(root, 'tests', '_lib', 'on-demand-prebuild.js'));
  fs.writeFileSync(path.join(root, '.gitignore'), '/dist/on-demand/\n/timing.json\n/dependent-ran.flag\n');
  for (const [name, content] of Object.entries(testFiles)) {
    fs.writeFileSync(path.join(root, 'tests', name), content);
  }
  initGitRepo(root);
}

test('run-all separates dirty-tree NOT RUN suites from real failures and keeps clean checkout unchanged', () => {
  for (const jobs of [1, 2]) {
    withTmp(`dhpk-run-all-dirty-j${jobs}-`, (root) => {
      const dependentFlag = path.join(root, 'dependent-ran.flag');
      createRunAllFixture(root, {
        'ordinary.test.js': "console.log('ordinary: 1/1 passed');\n",
        'dependent.test.js': [
          "'use strict';",
          '// dhpk:requires-on-demand-packages',
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          `fs.writeFileSync(${JSON.stringify(dependentFlag)}, 'ran\\n');`,
          "const built = path.join(__dirname, '..', 'dist', 'on-demand', 'dhpk-agent', 'built.json');",
          "if (!fs.existsSync(built)) { console.error('missing prebuilt package'); process.exit(1); }",
          "console.log('dependent: 1/1 passed');",
          '',
        ].join('\n'),
      });

      // 1. Dirty checkout with 0 real failures: ordinary tests run & pass, dependent test is NOT RUN.
      fs.writeFileSync(path.join(root, 'dirty-work.js'), '// uncommitted\n');
      const timingFile = path.join(root, 'timing.json');
      const dirtyPass = spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js')], {
        cwd: root,
        env: cleanGitEnv({ DHPK_TEST_JOBS: String(jobs), DHPK_TEST_TIMING_FILE: timingFile }),
        encoding: 'utf8',
        timeout: 30000,
      });
      const dirtyPassOutput = `${dirtyPass.stdout}\n${dirtyPass.stderr}`;
      assert.strictEqual(dirtyPass.status, 0, `jobs=${jobs}: ${dirtyPassOutput}`);
      assert.strictEqual(fs.existsSync(dependentFlag), false, `jobs=${jobs}: dependent suite must not run when prebuild skipped`);
      assert.match(dirtyPass.stdout, /PASS: 1\/1 executed test file\(s\) passed \(0 failed; 1 NOT RUN due to dirty-tree precondition\)/);
      assert.match(dirtyPass.stdout, /NOT RUN \(precondition: dirty working tree\): 1 test file\(s\) skipped/);
      assert.match(dirtyPass.stdout, /dependent\.test\.js/);
      assert.match(dirtyPass.stdout, /Dirty paths \(1\):/);
      assert.match(dirtyPass.stdout, /dirty-work\.js/);
      assert.doesNotMatch(dirtyPassOutput, /^FAIL:/m);
      const dirtyTiming = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
      assert.deepStrictEqual(dirtyTiming.totals, { files: 1, failed: 0 });
      assert.strictEqual(dirtyTiming.precondition_skipped.reason, 'dirty-working-tree');
      assert.deepStrictEqual(dirtyTiming.precondition_skipped.dirty_paths, ['dirty-work.js']);
      assert.deepStrictEqual(dirtyTiming.precondition_skipped.files, ['dependent.test.js']);

      // 2. Dirty checkout with a real test failure: real failure is reported in FAIL,
      //    while dependent test stays separated in NOT RUN (never counted as a failure).
      fs.writeFileSync(path.join(root, 'tests', 'broken.test.js'), "console.log('broken: 0/1 passed'); process.exitCode = 1;\n");
      const dirtyFail = spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js')], {
        cwd: root,
        env: cleanGitEnv({ DHPK_TEST_JOBS: String(jobs) }),
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.strictEqual(dirtyFail.status, 1, `${dirtyFail.stdout}\n${dirtyFail.stderr}`);
      assert.strictEqual(fs.existsSync(dependentFlag), false);
      const failLine = dirtyFail.stderr.trim().split('\n').pop();
      assert.strictEqual(failLine, 'FAIL: 1/2 test file(s) failed: broken.test.js');
      assert.doesNotMatch(failLine, /dependent\.test\.js/);
      assert.match(dirtyFail.stdout, /NOT RUN \(precondition: dirty working tree\): 1 test file\(s\) skipped/);
      assert.match(dirtyFail.stdout, /dependent\.test\.js/);
      assert.match(dirtyFail.stdout, /dirty-work\.js/);
      assert.match(dirtyFail.stdout, /tests\/broken\.test\.js/);

      // 3. Clean checkout: prebuilds packages, executes dependent suite, unchanged PASS summary & timing.
      fs.rmSync(path.join(root, 'dirty-work.js'));
      fs.rmSync(path.join(root, 'tests', 'broken.test.js'));
      fs.rmSync(timingFile, { force: true });
      const cleanRun = spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js')], {
        cwd: root,
        env: cleanGitEnv({ DHPK_TEST_JOBS: String(jobs), DHPK_TEST_TIMING_FILE: timingFile }),
        encoding: 'utf8',
        timeout: 30000,
      });
      const cleanOutput = `${cleanRun.stdout}\n${cleanRun.stderr}`;
      assert.strictEqual(cleanRun.status, 0, `jobs=${jobs}: ${cleanOutput}`);
      assert.ok(fs.existsSync(dependentFlag), `jobs=${jobs}: clean checkout must execute dependent suite`);
      assert.match(cleanRun.stdout, /PASS: 2\/2 test file\(s\) passed\s*$/);
      assert.doesNotMatch(cleanOutput, /NOT RUN \(precondition: dirty working tree\)/);
      const cleanTiming = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
      assert.deepStrictEqual(cleanTiming.totals, { files: 2, failed: 0 });
      assert.strictEqual(cleanTiming.precondition_skipped, undefined);
    });
  }
});

function runAll(root, args, jobs = 1) {
  const parent = path.dirname(path.resolve(root));
  const ceilings = new Set([parent]);
  if (fs.existsSync(parent)) ceilings.add(fs.realpathSync(parent));
  return spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js'), ...args], {
    cwd: root,
    env: cleanGitEnv({
      DHPK_TEST_JOBS: String(jobs),
      GIT_CEILING_DIRECTORIES: [...ceilings].join(path.delimiter),
    }),
    encoding: 'utf8',
    timeout: 30000,
  });
}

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

test('repository suites that read dist/on-demand declare the on-demand package precondition marker', () => {
  const candidates = [
    path.join(REPO, 'tests', 'consumer-gate-cli.test.js'),
    path.join(REPO, 'tests', 'release-artifact-manifest.test.js'),
    path.join(REPO, 'tests', 'package-json-scripts.test.js'),
  ];
  const partitioned = partitionOnDemandDependentFiles(candidates, [{ surface: 'agent-plugin', condition: 'missing' }]);
  assert.deepStrictEqual(
    partitioned.skipped.map((file) => path.basename(file)).sort(),
    ['consumer-gate-cli.test.js', 'release-artifact-manifest.test.js'],
  );
  assert.deepStrictEqual(
    partitioned.runnable.map((file) => path.basename(file)),
    ['package-json-scripts.test.js'],
  );
});

run('dirty-tree-precondition');
