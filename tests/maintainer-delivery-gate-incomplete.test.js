'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { HEAD_LINE, runGate, withFixture } = require('./_lib/delivery-gate-fixture');

test('local log blocks an INCOMPLETE summary', () => withFixture({
  localLogContent: `${HEAD_LINE}INCOMPLETE: 1/1 executed test file(s) passed (0 failed; 1 NOT RUN due to dirty-tree precondition)
NOT RUN (precondition: dirty working tree): 1 test file(s) skipped because on-demand package prebuild was skipped:
  - tests/skipped.test.js
`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr, /local log has no recognized success summary/);
}));

run('maintainer-delivery-gate-incomplete');
