'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { withTmp, createRunAllFixture, runAll } = require('./_lib/run-all-checkout');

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
      const incomplete = runAll(root, [], jobs, timingFile);
      const incompleteOutput = `${incomplete.stdout}\n${incomplete.stderr}`;
      assert.strictEqual(incomplete.status, 3, `jobs=${jobs}: ${incompleteOutput}`);
      assert.strictEqual(fs.existsSync(dependentFlag), false, `jobs=${jobs}: dependent suite must not run when prebuild skipped`);
      assert.match(incomplete.stdout, /^INCOMPLETE: 1\/1 executed test file\(s\) passed \(0 failed; 1 NOT RUN due to dirty-tree precondition\)$/m);
      assert.match(incomplete.stdout, /NOT RUN \(precondition: dirty working tree\): 1 test file\(s\) skipped/);
      assert.match(incomplete.stdout, /dependent\.test\.js/);
      assert.match(incomplete.stdout, /Dirty paths \(1\):/);
      assert.match(incomplete.stdout, /dirty-work\.js/);
      assert.doesNotMatch(incompleteOutput, /^FAIL:/m);
      const dirtyTiming = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
      assert.deepStrictEqual(dirtyTiming.totals, { files: 1, failed: 0 });
      assert.strictEqual(dirtyTiming.precondition_skipped.reason, 'dirty-working-tree');
      assert.deepStrictEqual(dirtyTiming.precondition_skipped.dirty_paths, ['dirty-work.js']);
      assert.deepStrictEqual(dirtyTiming.precondition_skipped.files, ['dependent.test.js']);

      // 2. Dirty checkout with a real test failure: real failure is reported in FAIL,
      //    while dependent test stays separated in NOT RUN (never counted as a failure).
      fs.writeFileSync(path.join(root, 'tests', 'broken.test.js'), "console.log('broken: 0/1 passed'); process.exitCode = 1;\n");
      const dirtyFail = runAll(root, [], jobs);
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
      const cleanRun = runAll(root, [], jobs, timingFile);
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

test('explicit list reports NOT RUN when git status fails and runs normally without the helper', () => {
  withTmp('dhpk-run-all-status-', (root) => {
    createRunAllFixture(root, {
      'dependent.test.js': "// dhpk:requires-on-demand-packages\nconsole.log('dependent: 1/1 passed');\n",
    });
    const files = [path.join(root, 'tests', 'dependent.test.js')];
    fs.writeFileSync(path.join(root, '.git', 'index'), 'invalid index');
    const unavailable = runAll(root, files);
    fs.unlinkSync(path.join(root, 'tests', '_lib', 'on-demand-prebuild.js'));
    const absent = runAll(root, files);
    assert.strictEqual(absent.status, 0, absent.stderr);
    assert.match(absent.stdout, /PASS: 1\/1 test file\(s\) passed/);
    assert.strictEqual(unavailable.status, 3, unavailable.stdout + unavailable.stderr);
    assert.match(unavailable.stdout, /^INCOMPLETE: 0\/0 executed/m);
    assert.match(unavailable.stdout, /dependent\.test\.js/);
  });
});

run('run-all-exit');
