'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { withFixture, runGate } = require('./_lib/delivery-gate-fixture');

const suite = 'tests/consumer-gate-cli.test.js';

for (const [name, added, deleted, body] of [
  ['declared deletion', 0, 1, 'Journey contract: $(exit 1)'],
  ['addition alone', 1, 0, ''],
]) {
  test(name, () => withFixture({ numstat: [[added, deleted, suite]], pullBody: 'Closes #501\n' + body }, fixture => {
    const result = runGate(fixture);
    assert.strictEqual(result.status, 0, result.stderr);
  }));
}

run('journey declaration allowed');
