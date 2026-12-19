'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { spawnSync } = require('node:child_process');
const { CLI } = require('./_lib/delivery-gate-fixture');
const { passes } = require('./_lib/simplification-pass-gate');

test('a diff below both thresholds passes without a simplificationPass record', () => passes({ numstat: [['20', '29', 'scripts/lib/a.js']] }));

test('two source files below the line threshold pass without it', () => passes({ numstat: [['1', '0', 'scripts/lib/a.js'], ['1', '0', 'scripts/lib/b.js']] }));

test('v1 evidence (release, sync, Brief-exempt) is never asked for it', () =>
  passes({ legacy: true, branch: 'release/x', numstat: [['30', '30', 'scripts/lib/example.js']] }));

test('--help documents the field and prints both constants and the source', () => {
  const result = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 0, result.stderr);
  for (const text of ['simplificationPass', 'SIMPLIFICATION_PASS_MIN_LINES = 50', 'SIMPLIFICATION_PASS_MIN_SOURCE_FILES = 3', 'scripts/lib/simplification-pass.js']) {
    assert.ok(result.stdout.includes(text), `help missing ${text}`);
  }
  assert.ok(!/cleanup/i.test(result.stdout), 'help must not use the avoided term');
});

run('maintainer-delivery-gate-simplification-pass');
