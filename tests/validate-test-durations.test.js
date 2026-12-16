'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { validateTestDurations } = require('../scripts/ci/validate-test-durations');

function withRoot(table, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-durations-'));
  try {
    fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'a.test.js'), '// fixture\n');
    if (table !== null) fs.writeFileSync(path.join(root, 'tests', '_lib', 'test-durations.json'), table);
    return body(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a table that matches the test files passes', () => {
  withRoot('{"a.test.js": 1.5}', (root) => assert.deepStrictEqual(validateTestDurations(root), []));
});

test('a missing, malformed, non-positive or stale table fails with the regenerate command', () => {
  for (const table of [null, '{oops', '{"a.test.js": 0}', '{"a.test.js": 1, "gone.test.js": 2}']) {
    withRoot(table, (root) => {
      const errors = validateTestDurations(root);
      assert.strictEqual(errors.length, 1, String(table));
      assert.match(errors[0], /regenerate-test-durations\.js --run <run-id>/, String(table));
    });
  }
});

run('validate-test-durations');
