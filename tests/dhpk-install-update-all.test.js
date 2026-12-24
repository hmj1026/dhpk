'use strict';

const { test, run, assert } = require('./_lib/tinytest');

// Issue #2242: `dhpk-install update --all` updates every installed surface,
// skips absent ones, and keeps going after a surface failure. The cases for
// Claude plugin installations are in dhpk-install-update-all-claude.test.js and
// for Cursor in -cursor.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { writeOwnedAgyInstall } = require('./_lib/agy-owned-install-fixture');
const {
  ROOT, setup, updateAll, runCli,
} = require('./_lib/dhpk-install-update-fixtures');

const CANONICAL_AGY = path.join('.gemini', 'config', 'plugins', 'dhpk');

test('update --all dry-run plans no new version for the retired AGY install', () => {
  const env = setup('planned-version');
  writeOwnedAgyInstall(path.join(env.home, CANONICAL_AGY), { version: '0.0.1' });

  const report = updateAll(env);
  const row = report.rows.find((item) => item.surface === 'agy-plugin');

  assert.ok(row, JSON.stringify(report.rows));
  assert.deepStrictEqual([row.result, row.action], ['RETIRED', 'No action (RETIRED_ROUTE)']);
  assert.deepStrictEqual([row.oldVersion, row.newVersion], ['0.0.1', '0.0.1']);
});

test('update --all without dry-run keeps the existing four-column header', () => {
  const env = setup('non-dry-header');
  const result = runCli([
    'update', '--all', '--yes', '--project-root', env.project,
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  assert.strictEqual(result.stdout.split('\n')[0], 'surface\toldVersion\tnewVersion\tresult');
});

test('update --all skips Grok Build when there is no client', () => {
  const env = setup('no-grok');

  const report = updateAll(env);

  assert.ok(report.skipped.includes('grok'), JSON.stringify(report));
  assert.deepStrictEqual(report.hostActions.filter((item) => item.surface === 'grok'), []);
});

test('package.json exposes setup:update', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.scripts['setup:update'], 'node scripts/dhpk-install.js update --all --yes');
});

run('dhpk-install-update-all');
