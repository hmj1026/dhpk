'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { git, withTmp, createRunAllFixture, runAll, cleanGitEnv, initGitRepo } = require('./_lib/run-all-checkout');
const runner = require('./run-all');
const {
  sweepStaleScratch,
  defaultJobs,
  parseOptions,
  hookBatchJobsFor,
  leakPrefix,
  scanLeaks,
  formatLeakReport,
} = require('./run-all');
const { makeTempDir } = require('./_lib/temp-dir');
const { listDirtyCheckoutPaths, parsePorcelainV1Z } = require('../scripts/lib/platform-provenance');
const { buildPlan } = require('../scripts/ci/run-coverage');

// --- run all exit ---

// A checkout that still has what a test prebuild would need: a package library
// and a launcher. The launcher records every call.
function addBuildableTree(root) {
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'dhpk'), [
    '#!/usr/bin/env bash',
    'echo "$*" >> "$(dirname "$0")/../calls.log"',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'scripts', 'lib', 'on-demand-packages.js'), [
    "'use strict';",
    "const path = require('node:path');",
    "exports.ON_DEMAND_SURFACES = ['agent-plugin'];",
    "exports.onDemandPackageDir = (root, surface) => path.join(root, 'absent', surface);",
    '',
  ].join('\n'));
}

test('run-all exports no package prebuild', () => {
  assert.strictEqual(runner.ensureOnDemandPackages, undefined);
});

test('a full run never calls bin/dhpk distribution', () => {
  withTmp('dhpk-run-all-nobuild-', (root) => {
    createRunAllFixture(root, { 'ordinary.test.js': "console.log('ordinary: 1/1 passed');\n" });
    addBuildableTree(root);
    // Committed, so that no dirty tree stops a build before it starts.
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'buildable tree']);

    const result = runAll(root, []);

    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.strictEqual(fs.existsSync(path.join(root, 'calls.log')), false, 'run-all must not call bin/dhpk');
  });
});

test('a dirty checkout runs every selected file, whatever its header says', () => {
  for (const jobs of [1, 2]) {
    withTmp(`dhpk-run-all-dirty-j${jobs}-`, (root) => {
      const markedFlag = path.join(root, 'marked-ran.flag');
      createRunAllFixture(root, {
        'ordinary.test.js': "console.log('ordinary: 1/1 passed');\n",
        'marked.test.js': [
          "'use strict';",
          '// dhpk:requires-on-demand-packages',
          `require('node:fs').writeFileSync(${JSON.stringify(markedFlag)}, 'ran\\n');`,
          "console.log('marked: 1/1 passed');",
          '',
        ].join('\n'),
      });
      addBuildableTree(root);
      fs.writeFileSync(path.join(root, 'dirty-work.js'), '// uncommitted\n');
      const timingFile = path.join(root, 'timing.json');

      const passing = runAll(root, [], jobs, timingFile);

      assert.strictEqual(passing.status, 0, `jobs=${jobs}: ${passing.stdout}\n${passing.stderr}`);
      assert.ok(fs.existsSync(markedFlag), `jobs=${jobs}: the marked file must run`);
      assert.match(passing.stdout, /PASS: 2\/2 test file\(s\) passed\s*$/);
      const timing = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
      assert.deepStrictEqual(timing.totals, { files: 2, failed: 0 });
      assert.strictEqual(timing.precondition_skipped, undefined);

      fs.writeFileSync(path.join(root, 'tests', 'broken.test.js'), "console.log('broken: 0/1 passed'); process.exitCode = 1;\n");
      const failing = runAll(root, [], jobs);

      assert.strictEqual(failing.status, 1, `${failing.stdout}\n${failing.stderr}`);
      assert.strictEqual(failing.stderr.trim().split('\n').pop(), 'FAIL: 1/3 test file(s) failed: broken.test.js');
    });
  }
});

test('a failing git status marks HEAD dirty, and a tree without the helper prints no HEAD line', () => {
  withTmp('dhpk-run-all-status-', (root) => {
    createRunAllFixture(root, {
      'marked.test.js': "// dhpk:requires-on-demand-packages\nconsole.log('marked: 1/1 passed');\n",
    });
    const files = [path.join(root, 'tests', 'marked.test.js')];
    fs.writeFileSync(path.join(root, '.git', 'index'), 'invalid index');

    const unavailable = runAll(root, files);
    fs.rmSync(path.join(root, 'tests', '_lib'), { recursive: true });
    const absent = runAll(root, files);

    assert.strictEqual(unavailable.status, 0, unavailable.stdout + unavailable.stderr);
    assert.match(unavailable.stdout, /^HEAD: [a-f0-9]{40} \(dirty\)$/m);
    assert.match(unavailable.stdout, /PASS: 1\/1 test file\(s\) passed\s*$/);
    assert.strictEqual(absent.status, 0, absent.stderr);
    assert.match(absent.stdout, /PASS: 1\/1 test file\(s\) passed/);
    assert.doesNotMatch(absent.stdout, /^HEAD:/m);
  });
});

test('a free worker takes the next file while a slow file still runs', () => {
  withTmp('dhpk-run-all-queue-', (root) => {
    const flag = path.join(root, 'timing.json');
    // The slow file ends well only when another worker runs both other files meanwhile.
    const slow = [
      `const { pollUntil, hasContent } = require(${JSON.stringify(path.join(__dirname, '_lib', 'poll-until.js'))});`,
      `const seen = pollUntil(() => hasContent(${JSON.stringify(flag)}));`,
      "console.log(seen ? 'a-slow: 1/1 passed' : 'a-slow: 0/1 passed');",
      'if (!seen) process.exitCode = 1;',
      '',
    ].join('\n');
    createRunAllFixture(root, {
      'a-slow.test.js': slow,
      'b-quick.test.js': "console.log('b-quick: 1/1 passed');\n",
      'c-last.test.js': `require('node:fs').writeFileSync(${JSON.stringify(flag)}, 'ran');\nconsole.log('c-last: 1/1 passed');\n`,
    });

    const result = runAll(root, [], 2);

    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /PASS: 3\/3 test file\(s\) passed\s*$/);
  });
});

test('files that no worker started fail the run by name', () => {
  withTmp('dhpk-run-all-dead-workers-', (root) => {
    const kill = "process.kill(process.ppid, 'SIGKILL');\n";
    createRunAllFixture(root, { 'a.test.js': kill, 'b.test.js': kill, 'c.test.js': "console.log('c: 1/1 passed');\n" });

    const result = runAll(root, [], 2);

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr.trim().split('\n').pop(), /^FAIL: 3\/3 test file\(s\) failed: .*\bc\.test\.js\b/);
  });
});

test('a worker that stops before its first file fails the run', () => {
  withTmp('dhpk-run-all-early-stop-', (root) => {
    const quick = "console.log('quick: 1/1 passed');\n";
    createRunAllFixture(root, { 'a.test.js': quick, 'b.test.js': quick });
    // The runner loads this module first, so one of the two workers stops there.
    fs.appendFileSync(path.join(root, 'scripts', 'lib', 'test-schedule.js'), [
      "if (process.argv.includes('--claim-dir')) {",
      `  try { fs.mkdirSync(${JSON.stringify(path.join(root, 'timing.json'))}); process.kill(process.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'EEXIST') throw error; }`,
      '}',
      '',
    ].join('\n'));

    const result = runAll(root, [], 2);

    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /PASS: 2\/2 test file\(s\) passed/);
    assert.match(result.stderr.trim().split('\n').pop(), /^FAIL: 1\/3 test file\(s\) failed: worker [12] \(no file summary\)$/);
  });
});

// --- dirty tree precondition ---

// Coverage for issue #1728: dirty-tree precondition attribution at the head of
// `npm run check:generated` and in `tests/run-all.js` (`npm test`).

const REPO = path.resolve(__dirname, '..');
const CLEAN_CHECKOUT_CLI = path.join(REPO, 'scripts', 'ci', 'check-clean-checkout.js');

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

// --- run all markdownlint preflight ---

// Run-all must catch missing Markdown lint tooling before starting suites that
// invoke the validator, while leaving unrelated selections unaffected (#1802).

const INSTALL_COMMAND = 'npm ci --workspace=tools/typecheck --workspace=tools/markdown-lint --ignore-scripts';
const FIXTURES = [];

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-all-markdownlint-'));
  FIXTURES.push(root);
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(path.join(testsDir, '_lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts', 'ci'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tools', 'markdown-lint'), { recursive: true });
  fs.cpSync(path.join(REPO, 'scripts', 'lib'), path.join(root, 'scripts', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'tests', 'run-all.js'), path.join(testsDir, 'run-all.js'));
  fs.copyFileSync(path.join(REPO, 'tests', '_lib', 'tinytest.js'), path.join(testsDir, '_lib', 'tinytest.js'));
  fs.copyFileSync(
    path.join(REPO, 'scripts', 'ci', 'validate-markdown.js'),
    path.join(root, 'scripts', 'ci', 'validate-markdown.js'),
  );
  fs.copyFileSync(
    path.join(REPO, 'tools', 'markdown-lint', 'package.json'),
    path.join(root, 'tools', 'markdown-lint', 'package.json'),
  );
  return root;
}

function addTestFile(root, name) {
  const file = path.join(root, 'tests', name);
  fs.writeFileSync(file, [
    "const fs = require('node:fs');",
    "const { test, run } = require('./_lib/tinytest');",
    "test('writes the run marker', () => fs.writeFileSync(process.env.DHPK_RUN_ALL_MARKER, 'ran'));",
    "run('markdownlint-preflight-fixture');",
    '',
  ].join('\n'));
  return file;
}

function runRunner(root, file, marker) {
  return spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js'), path.relative(root, file)], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, DHPK_TEST_JOBS: '1', DHPK_RUN_ALL_MARKER: marker },
  });
}

function cleanup() {
  for (const root of FIXTURES.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}

test('fails before an affected selected suite runs when markdownlint-cli2 is missing', () => {
  const root = makeFixture();
  try {
    const marker = path.join(root, 'suite-ran');
    const file = addTestFile(root, 'validate-markdown.test.js');
    const result = runRunner(root, file, marker);

    assert.notStrictEqual(result.status, 0, `expected preflight failure, got stdout=${result.stdout}`);
    assert.ok(`${result.stdout}\n${result.stderr}`.includes(INSTALL_COMMAND));
    assert.strictEqual(fs.existsSync(marker), false, 'the selected suite must not start');
  } finally {
    cleanup();
  }
});

test('fails when the selected frontmatter suite has a mismatched markdownlint-cli2 version', () => {
  const root = makeFixture();
  try {
    const marker = path.join(root, 'suite-ran');
    const file = addTestFile(root, 'validate-markdown.test.js');
    const packageDir = path.join(root, 'node_modules', 'markdownlint-cli2');
    fs.mkdirSync(path.join(packageDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
      name: 'markdownlint-cli2',
      version: '0.0.0',
      bin: { 'markdownlint-cli2': './bin/cli.js' },
    }));
    fs.writeFileSync(path.join(packageDir, 'bin', 'cli.js'), '');
    const result = runRunner(root, file, marker);

    assert.notStrictEqual(result.status, 0, `expected version preflight failure, got stdout=${result.stdout}`);
    assert.ok(`${result.stdout}\n${result.stderr}`.includes(INSTALL_COMMAND));
    assert.strictEqual(fs.existsSync(marker), false, 'the selected suite must not start');
  } finally {
    cleanup();
  }
});

test('runs an unrelated selected suite when markdownlint-cli2 is missing', () => {
  const root = makeFixture();
  try {
    const marker = path.join(root, 'suite-ran');
    const file = addTestFile(root, 'unrelated.test.js');
    const result = runRunner(root, file, marker);

    assert.strictEqual(result.status, 0, `expected unrelated suite to pass, got stderr=${result.stderr}`);
    assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'ran');
  } finally {
    cleanup();
  }
});

process.once('exit', cleanup);

// --- run all scratch sweep ---

// Separate file by design: the subject is the
// tests/run-all.js scratch cleanup, not shard verification, and the owner suite
// tests/verify-test-shards.test.js is already past 1600 lines, twice the
// 800-line ceiling. Each case builds a throwaway temp root and ages directories
// with utimes, so it shares no setup with that suite.

const HOUR = 60 * 60 * 1000;

function mkRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-sweep-fixture-'));
}

function mkScratch(root, name, ageMs) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'x'), 'x');
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, when, when);
  return dir;
}

test('sweepStaleScratch removes old scratch dirs and keeps fresh ones owned by live runs', () => {
  const root = mkRoot();
  try {
    const stale = mkScratch(root, '.dhpk-test-scratch-old-abc123', 3 * HOUR);
    const fresh = mkScratch(root, '.dhpk-test-scratch-live-def456', 1000);
    const removed = sweepStaleScratch(root);
    assert.deepStrictEqual(removed, ['.dhpk-test-scratch-old-abc123']);
    assert.ok(!fs.existsSync(stale));
    assert.ok(fs.existsSync(fresh));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sweepStaleScratch leaves unrelated entries and symlinks alone', () => {
  const root = mkRoot();
  try {
    const other = mkScratch(root, 'keep-me', 3 * HOUR);
    const outside = mkScratch(root, 'outside', 3 * HOUR);
    fs.symlinkSync(outside, path.join(root, '.dhpk-test-scratch-link'));
    assert.deepStrictEqual(sweepStaleScratch(root), []);
    assert.ok(fs.existsSync(other));
    assert.ok(fs.existsSync(path.join(outside, 'x')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sweepStaleScratch tolerates a missing root', () => {
  assert.deepStrictEqual(sweepStaleScratch(path.join(os.tmpdir(), 'dhpk-no-such-root-x')), []);
});

test('default jobs is min(cpus, 4) and DHPK_TEST_JOBS overrides it', () => {
  assert.strictEqual(defaultJobs(), Math.max(1, Math.min(os.availableParallelism(), 4)));
  assert.strictEqual(parseOptions([], {}).jobs, defaultJobs());
  assert.strictEqual(parseOptions([], { DHPK_TEST_JOBS: '2' }).jobs, 2);
});

test('hookBatchJobsFor splits the cpus across run-all workers and keeps a user value', () => {
  assert.strictEqual(hookBatchJobsFor(4, 4, {}), '1');
  assert.strictEqual(hookBatchJobsFor(4, 2, {}), '2');
  assert.strictEqual(hookBatchJobsFor(2, 4, {}), '1');
  assert.strictEqual(hookBatchJobsFor(4, 4, { DHPK_HOOK_BATCH_JOBS: '' }), '1');
  assert.strictEqual(hookBatchJobsFor(4, 4, { DHPK_HOOK_BATCH_JOBS: '3' }), '3');
});

// --- run coverage ---

test('buildPlan resolves the raw V8 coverage dir to an absolute path', () => {
  const root = path.resolve('/tmp/some-root');
  const plan = buildPlan(root);
  assert.equal(plan.rawDir, path.join(root, '.coverage/raw'));
  assert.ok(path.isAbsolute(plan.rawDir));
  assert.ok(plan.reportArgs.includes('--all'));
  assert.equal(plan.reportArgs[plan.reportArgs.indexOf('--temp-directory') + 1], plan.rawDir);
});

// --- tmpdir leaks ---

// Issue #1322: tests must not leave dhpk-* directories in the shared temp root.
// The runner gives every test file its own TMPDIR and reports what remains.

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-leakcheck-'));
}

test('leakPrefix strips the six-character mkdtemp suffix', () => {
  assert.strictEqual(leakPrefix('dhpk-ldb-aB3xYz'), 'dhpk-ldb-');
  assert.strictEqual(leakPrefix('.dhpk-lock-Q1w2E3'), '.dhpk-lock-');
});

test('leakPrefix keeps names without a random suffix intact', () => {
  assert.strictEqual(leakPrefix('dhpk-fixed'), 'dhpk-fixed');
});

test('scanLeaks groups leftovers by prefix with counts', () => {
  const root = scratch();
  try {
    for (const name of ['dhpk-a-111111', 'dhpk-a-222222', 'dhpk-b-333333', 'unrelated']) {
      fs.mkdirSync(path.join(root, name));
    }
    assert.deepStrictEqual(scanLeaks(root), { 'dhpk-a-': 2, 'dhpk-b-': 1, unrelated: 1 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scanLeaks ignores the Node runtime compile cache', () => {
  const root = scratch();
  try {
    fs.mkdirSync(path.join(root, 'node-compile-cache'));
    assert.deepStrictEqual(scanLeaks(root), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scanLeaks ignores the Claude CLI per-user temp directory', () => {
  const root = scratch();
  try {
    fs.mkdirSync(path.join(root, `claude-${process.getuid()}`));
    assert.deepStrictEqual(scanLeaks(root), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scanLeaks reports an empty or missing root as clean', () => {
  const root = scratch();
  try {
    assert.deepStrictEqual(scanLeaks(root), {});
    assert.deepStrictEqual(scanLeaks(path.join(root, 'missing')), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('formatLeakReport names the file and each prefix, or is empty when clean', () => {
  assert.strictEqual(formatLeakReport('x.test.js', {}), '');
  const text = formatLeakReport('x.test.js', { 'dhpk-a-': 2 });
  assert.ok(text.includes('x.test.js'));
  assert.ok(text.includes('dhpk-a- x2'));
});

test('makeTempDir creates a dir under os.tmpdir() and removes it on exit', () => {
  const { spawnSync } = require('node:child_process');
  const root = scratch();
  try {
    const code = `
      const { makeTempDir } = require(${JSON.stringify(path.join(__dirname, '_lib', 'temp-dir'))});
      const dir = makeTempDir('dhpk-helper-');
      require('node:fs').writeFileSync(require('node:path').join(dir, 'f'), 'x');
      console.log(dir);`;
    const result = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, TMPDIR: root }, encoding: 'utf8',
    });
    assert.strictEqual(result.status, 0, result.stderr);
    const printed = result.stdout.trim();
    assert.ok(printed.startsWith(root), `created under TMPDIR: ${printed}`);
    assert.deepStrictEqual(fs.readdirSync(root), [], 'directory removed at process exit');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('makeTempDir returns a real directory with the requested prefix', () => {
  const dir = makeTempDir('dhpk-prefix-check-');
  assert.ok(fs.statSync(dir).isDirectory());
  assert.ok(path.basename(dir).startsWith('dhpk-prefix-check-'));
});

test('sweepOnExit removes new dirs with the prefix regardless of timestamps, keeping pre-existing and unrelated ones', () => {
  const { spawnSync } = require('node:child_process');
  const root = scratch();
  try {
    fs.mkdirSync(path.join(root, 'dhpk-sweep-old111'));
    // The new dir is back-dated to the epoch, as a filesystem without birthtime
    // support (many Linux setups) would make it look; names must decide.
    const code = `
      const fs = require('node:fs'); const path = require('node:path');
      const { sweepOnExit } = require(${JSON.stringify(path.join(__dirname, '_lib', 'temp-dir'))});
      sweepOnExit(['dhpk-sweep-']);
      for (const name of ['dhpk-sweep-new111', 'other-new111']) {
        const dir = path.join(process.env.TMPDIR, name);
        fs.mkdirSync(dir);
        fs.utimesSync(dir, 0, 0);
      }`;
    const result = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, TMPDIR: root }, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(fs.readdirSync(root).sort(), ['dhpk-sweep-old111', 'other-new111']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runner isolation hands each file a private TMPDIR and reports its leftovers', () => {
  const { beginFileTmpdir, endFileTmpdir } = require('./run-all');
  const root = scratch();
  try {
    const bare = beginFileTmpdir({}, 0);
    assert.strictEqual(bare.dir, null, 'no DHPK_TEST_TMP_ROOT means no isolation');
    const first = beginFileTmpdir({ DHPK_TEST_TMP_ROOT: root }, 0);
    const second = beginFileTmpdir({ DHPK_TEST_TMP_ROOT: root }, 1);
    assert.notStrictEqual(first.env.TMPDIR, second.env.TMPDIR);
    fs.mkdirSync(path.join(first.env.TMPDIR, 'dhpk-leaky-abc123'));
    assert.deepStrictEqual(endFileTmpdir(first), { 'dhpk-leaky-': 1 });
    assert.deepStrictEqual(endFileTmpdir(second), {});
    assert.deepStrictEqual(fs.readdirSync(root), [], 'per-file dirs are removed afterwards');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- run all temporary directory preflight ---

// A `.git` at or above TMPDIR makes what the tests put there part of a project,
// and ADR 0058 then leaves it out of PATH (#2787).
function runWithTmpdir(base, temporary, home) {
  const root = path.join(base, 'checkout');
  createRunAllFixture(root, { 'one.test.js': "console.log('one: 1/1 passed');\n" });
  fs.mkdirSync(temporary, { recursive: true });
  return spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js')], {
    cwd: root,
    env: cleanGitEnv({
      DHPK_TEST_JOBS: '1',
      TMPDIR: temporary,
      ...(home ? { HOME: home, USERPROFILE: home } : {}),
    }),
    encoding: 'utf8',
    timeout: 30000,
  });
}

for (const [name, at, makeEntry] of [
  ['an empty .git in TMPDIR', 'outer/inner', (entry) => fs.mkdirSync(entry)],
  ['an empty .git above TMPDIR', 'outer', (entry) => fs.mkdirSync(entry)],
  ['a .git file above TMPDIR', 'outer', (entry) => fs.writeFileSync(entry, '')],
  ['a broken .git link in TMPDIR', 'outer/inner', (entry) => fs.symlinkSync('absent', entry)],
]) {
  test(`run-all starts no test file with ${name}`, () => {
    withTmp('dhpk-run-all-tmp-repo-', (directory) => {
      const base = fs.realpathSync(directory);
      const temporary = path.join(base, 'outer', 'inner');
      fs.mkdirSync(temporary, { recursive: true });
      const entry = path.join(base, at, '.git');
      makeEntry(entry);

      const result = runWithTmpdir(base, temporary);

      const output = `${result.stdout}\n${result.stderr}`;
      assert.strictEqual(result.status, 1, output);
      assert.ok(result.stderr.includes(entry), output);
      assert.match(result.stderr, /remove it.*set TMPDIR/);
      assert.ok(!output.includes('one.test.js'), output);
      assert.deepStrictEqual(fs.readdirSync(temporary).filter((file) => file !== '.git'), []);
    });
  });
}

test('run-all runs the tests when the only .git above TMPDIR is in the home directory', () => {
  withTmp('dhpk-run-all-tmp-home-', (directory) => {
    const base = fs.realpathSync(directory);
    const home = path.join(base, 'home');
    fs.mkdirSync(path.join(home, '.git'), { recursive: true });

    const result = runWithTmpdir(base, path.join(home, 'tmp'), home);

    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /PASS: 1\/1 test file/);
  });
});

run('run-all-exit');
