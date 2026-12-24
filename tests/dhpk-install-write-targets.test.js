'use strict';

const { test, run, assert } = require('./_lib/tinytest');

const path = require('node:path');
const { snapshotTree } = require('./_lib/snapshot-tree');
const { setup, runLifecycle, writeFile } = require('./_lib/dhpk-install-update-fixtures');

test('a user receipt cannot select a project for update', () => {
  const env = setup('user-only');
  const receipt = path.join(env.codexHome, '.dhpk-installed.json');
  const before = snapshotTree(env.project);
  for (const content of ['{}', 'invalid']) {
    writeFile(receipt, content);
    const report = runLifecycle(env, ['update', '--all', '--yes']);
    assert.deepStrictEqual(report.rows.map(row => row.surface), []);
    assert.ok(report.skipped.includes('codex-native'));
    assert.deepStrictEqual(snapshotTree(env.project), before);
  }
});

run('dhpk-install-write-targets');
