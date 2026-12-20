'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { HEAD_LINE, runGate, withFixture } = require('./_lib/delivery-gate-fixture');

test('local log blocks an INCOMPLETE summary', () => withFixture({
  localLogContent: `${HEAD_LINE}INCOMPLETE: 1/1 executed test file(s) passed (0 failed; 1 NOT RUN due to dirty-tree precondition)\n`,
}, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2, result.stderr + result.stdout);
}));

run('maintainer-delivery-gate-incomplete');
