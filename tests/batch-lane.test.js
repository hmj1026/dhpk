'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { isHookBatchSuite, splitHookBatchLane } = require('./_lib/batch-lane');

function withTmp(prefix, body) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return body(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function writeFile(root, relativePath, content) {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

test('isHookBatchSuite matches hookreplay require patterns', () => {
  withTmp('dhpk-batch-lane-match-', (root) => {
    const match = writeFile(root, 'hooked.test.js', "const { batchTest: test } = require('./_lib/hookreplay');\n");
    const singleQuote = writeFile(root, 'hooked-single.test.js', "require('./_lib/hookreplay');\n");
    const noMatch = writeFile(root, 'plain.test.js', "console.log('no hookreplay here');\n");
    assert.strictEqual(isHookBatchSuite(match), true);
    assert.strictEqual(isHookBatchSuite(singleQuote), true);
    assert.strictEqual(isHookBatchSuite(noMatch), false);
  });
});

test('isHookBatchSuite returns false for unreadable paths', () => {
  assert.strictEqual(isHookBatchSuite(path.join(os.tmpdir(), 'dhpk-batch-lane-missing.test.js')), false);
});

test('splitHookBatchLane preserves order and isolates hook suites', () => {
  withTmp('dhpk-batch-lane-split-', (root) => {
    const a = writeFile(root, 'a.test.js', 'alpha\n');
    const hook = writeFile(root, 'hook.test.js', "require('./_lib/hookreplay');\n");
    const b = writeFile(root, 'b.test.js', 'beta\n');
    const c = writeFile(root, 'c.test.js', 'gamma\n');
    const d = writeFile(root, 'd.test.js', 'delta\n');
    const e = writeFile(root, 'e.test.js', 'epsilon\n');
    const files = [a, hook, b, c, d, e];
    const { lane, pooled } = splitHookBatchLane(files, 4);
    assert.deepStrictEqual(lane, [hook]);
    assert.deepStrictEqual(pooled, [a, b, c, d, e]);
  });
});

test('splitHookBatchLane disables when workerCount is 1', () => {
  withTmp('dhpk-batch-lane-one-', (root) => {
    const hook = writeFile(root, 'hook.test.js', "require('./_lib/hookreplay');\n");
    const plain = writeFile(root, 'plain.test.js', 'plain\n');
    const files = [hook, plain];
    assert.deepStrictEqual(splitHookBatchLane(files, 1), { lane: [], pooled: files });
  });
});

test('splitHookBatchLane disables when too few pooled files remain', () => {
  withTmp('dhpk-batch-lane-short-pool-', (root) => {
    const hook = writeFile(root, 'hook.test.js', "require('./_lib/hookreplay');\n");
    const a = writeFile(root, 'a.test.js', 'a\n');
    const b = writeFile(root, 'b.test.js', 'b\n');
    const c = writeFile(root, 'c.test.js', 'c\n');
    const files = [hook, a, b, c];
    assert.deepStrictEqual(splitHookBatchLane(files, 4), { lane: [], pooled: files });
  });
});

test('run-all schedules hook-replay suites in a batch lane without changing worker job count', () => {
  withTmp('dhpk-batch-lane-integration-', (directory) => {
    const testsDir = path.join(directory, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'run-all.js'), path.join(testsDir, 'run-all.js'));
    fs.cpSync(path.join(__dirname, '..', 'scripts', 'lib'), path.join(directory, 'scripts', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(testsDir, '_lib'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '_lib', 'batch-lane.js'), path.join(testsDir, '_lib', 'batch-lane.js'));
    const tinytestPath = path.join(__dirname, '_lib', 'tinytest');
    const hookLike = [
      "'use strict';",
      '// Fake suite source includes require("./_lib/hookreplay") without running hooks',
      `const { test, run, assert } = require(${JSON.stringify(tinytestPath)});`,
      "test('hook-like fixture passes', () => { assert.strictEqual(1, 1); });",
      "run('hook-like');",
      '',
    ].join('\n');
    const plain = [
      "'use strict';",
      `const { test, run, assert } = require(${JSON.stringify(tinytestPath)});`,
      "test('plain fixture passes', () => { assert.strictEqual(1, 1); });",
      "run('plain');",
      '',
    ].join('\n');
    const files = [
      path.join(testsDir, 'hook-like.test.js'),
      path.join(testsDir, 'one.test.js'),
      path.join(testsDir, 'two.test.js'),
      path.join(testsDir, 'three.test.js'),
      path.join(testsDir, 'four.test.js'),
    ];
    fs.writeFileSync(files[0], hookLike);
    for (let index = 1; index < files.length; index += 1) {
      fs.writeFileSync(files[index], plain.replace('plain', `plain-${index}`));
    }
    const timingFile = path.join(directory, 'timing.json');
    const jobs = 4;
    const childEnv = { ...process.env, DHPK_TEST_TIMING_FILE: timingFile, DHPK_TEST_JOBS: String(jobs) };
    delete childEnv.DHPK_TEST_TIMING_CHILD;
    const result = spawnSync(process.execPath, [path.join(testsDir, 'run-all.js')], {
      cwd: directory,
      env: childEnv,
      encoding: 'utf8',
      timeout: 120000,
    });
    const output = result.stdout + '\n' + result.stderr;
    assert.strictEqual(result.error, undefined, output);
    assert.strictEqual(result.status, 0, output);
    assert.match(output, /# hook batch lane/);
    const report = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
    const expectedWorkers = Math.min(jobs, files.length);
    assert.strictEqual(report.jobs.length, expectedWorkers);
    report.jobs.forEach((job, index) => assert.strictEqual(job.worker_index, index));
    const seen = new Set(report.files.map((entry) => entry.file));
    assert.strictEqual(seen.size, files.length);
    for (const file of files) {
      assert.ok(seen.has(path.basename(file)), path.basename(file));
    }
  });
});

run('batch-lane');