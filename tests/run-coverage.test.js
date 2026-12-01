'use strict';

const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { buildPlan } = require('../scripts/ci/run-coverage');

test('buildPlan resolves the raw V8 coverage dir to an absolute path', () => {
  const root = path.resolve('/tmp/some-root');
  const plan = buildPlan(root);
  assert.equal(plan.rawDir, path.join(root, '.coverage/raw'));
  assert.ok(path.isAbsolute(plan.rawDir));
  assert.ok(plan.reportArgs.includes('--all'));
  assert.equal(plan.reportArgs[plan.reportArgs.indexOf('--temp-directory') + 1], plan.rawDir);
});

run('run-coverage');
