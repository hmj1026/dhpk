'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { withFixture, runGate } = require('./_lib/delivery-gate-fixture');

const suite = 'tests/consumer-gate-cli.test.js';

for (const [added, body] of [[0, ''], [1, 'Journey contract:   \nOther text']]) {
  test('block undeclared deletion with ' + added + ' additions', () => {
    withFixture({ numstat: [[added, 1, suite]], pullBody: 'Closes #501\n' + body }, fixture => {
      const result = runGate(fixture);
      assert.strictEqual(result.status, 2, result.stderr);
      assert.match(result.stderr, /Journey contract:/);
    });
  });
}

test('unavailable diff blocks even with a declaration', () => withFixture({ realGit: true, pullBody: 'Journey contract: updated' }, fixture => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 2);
  assert.match(result.stderr, /diff/);
}));

run('journey declaration required');
