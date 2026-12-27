'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { git, withTmp, createRunAllFixture, runAll } = require('./_lib/run-all-checkout');
const runner = require('./run-all');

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

run('run-all-exit');
