'use strict';

// tests/run-all.js puts the slowest case of each file, and the time of its hook
// batch, into the timing record (#2472).

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { withTmp, createRunAllFixture, runAll } = require('./_lib/run-all-checkout');

const TINYTEST = JSON.stringify(path.join(__dirname, '_lib', 'tinytest.js'));
const HOOKBATCH = JSON.stringify(path.join(__dirname, '_lib', 'hookbatch.js'));
const BUSY = 'const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end); };';
const lines = (...source) => `${source.join('\n')}\n`;

const CASES = lines(
  `const { test, run } = require(${TINYTEST});`,
  BUSY,
  "test('quick', () => {});",
  "test('slow one', () => busy(300));",
  "test('last', () => {});",
  "run('cases');",
);

// The first case waits for the whole batch; the hook of the batch takes about 1 s.
const BATCHED = lines(
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  `const { test, run } = require(${TINYTEST});`,
  `const { createHookBatch } = require(${HOOKBATCH});`,
  BUSY,
  "const hook = path.join(process.env.TMPDIR, 'slow-hook.sh');",
  "fs.writeFileSync(hook, `\"${process.execPath}\" -e 'const end = Date.now() + 1000; while (Date.now() < end);'\\n`);",
  'const batch = createHookBatch();',
  "const call = batch.add({ hook, payload: '{}', cwd: process.env.TMPDIR });",
  "test('reads the batch', async () => { await batch.result(call); fs.rmSync(hook); });",
  "test('own work', () => busy(300));",
  "run('batched');",
);

// No tinytest here: the nested run is not the outer file, so it must report nothing.
const NESTED = lines(
  "const { spawnSync } = require('node:child_process');",
  `const source = ${JSON.stringify(`const { test, run } = require(${TINYTEST}); test('inner', () => {}); run('inner');`)};`,
  "const child = spawnSync(process.execPath, ['-e', source], { stdio: 'ignore' });",
  "console.log(`nested: ${child.status === 0 ? 1 : 0}/1 passed`);",
);

const INHERITED = lines(
  `const { test, run, assert } = require(${TINYTEST});`,
  "test('children see no report channel', () => {",
  "  assert.deepStrictEqual(Object.keys(process.env).filter((key) => key.startsWith('DHPK_TEST_CASE_')), []);",
  '});',
  "run('inherited');",
);

function timingOf(jobs, testFiles) {
  return withTmp(`dhpk-case-timing-j${jobs}-`, (root) => {
    createRunAllFixture(root, testFiles);
    const timingFile = path.join(root, 'timing.json');
    const result = runAll(root, [], jobs, timingFile);
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
    return Object.fromEntries(report.files.map((entry) => [entry.file, entry]));
  });
}

test('each file records its slowest case, with one worker and with two', () => {
  for (const jobs of [1, 2]) {
    const files = timingOf(jobs, { 'cases.test.js': CASES, 'inherited.test.js': INHERITED });
    const slowest = files['cases.test.js'].slowest_case;
    assert.strictEqual(slowest.name, 'slow one', `jobs=${jobs}`);
    // Date.now and hrtime round differently, so the bound stays below the 300 ms of work.
    assert.ok(slowest.duration_ms >= 250, `jobs=${jobs}: ${slowest.duration_ms}`);
    assert.strictEqual(files['cases.test.js'].batch_duration_ms, undefined);
  }
});

test('the hook batch time is reported on its own and is not part of the slowest case', () => {
  const entry = timingOf(1, { 'batched.test.js': BATCHED })['batched.test.js'];
  assert.ok(entry.batch_duration_ms >= 900, `batch ${entry.batch_duration_ms}`);
  // With the batch counted, the case that reads it would be the slowest one.
  assert.strictEqual(entry.slowest_case.name, 'own work', JSON.stringify(entry.slowest_case));
});

test('a nested test run of a file without tinytest reports no case for that file', () => {
  const entry = timingOf(1, { 'nested.test.js': NESTED })['nested.test.js'];
  assert.strictEqual(entry.status, 'PASS');
  assert.strictEqual(entry.slowest_case, undefined);
});

run('run-all-case-timing');
