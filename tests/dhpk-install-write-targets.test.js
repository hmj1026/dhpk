'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { setup, runLifecycle, runCli, installCodexSync, writeFile, syncRow } = require('./_lib/dhpk-install-update-fixtures');

test('a user receipt cannot select a project for update', () => {
  const env = setup('user-only');
  const receipt = path.join(env.codexHome, '.dhpk-installed.json');
  const before = snapshotTree(env.project);
  for (const content of ['{}', 'invalid']) {
    writeFile(receipt, content);
    const report = runLifecycle(env, ['update', '--all', '--yes']);
    assert.deepStrictEqual(report.rows.map(row => row.surface), []);
    assert.ok(report.skipped.includes('codex-sync'));
    assert.deepStrictEqual(snapshotTree(env.project), before);
  }
});

test('update --all without --yes previews a stale project exactly like --dry-run', () => {
  const env = setup('preview');
  installCodexSync(env);
  const file = path.join(env.project, '.codex', '.dhpk-installed.json');
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  writeFile(file, JSON.stringify({ ...receipt, plugin_version: '0.0.1' }));
  const before = snapshotTree(env.project);
  const dry = runLifecycle(env, ['update', '--all', '--dry-run']);
  assert.strictEqual(syncRow(dry).result, 'PLANNED');
  const preview = runLifecycle(env, ['update', '--all']);
  assert.strictEqual(preview.dryRun, dry.dryRun);
  assert.deepStrictEqual(preview, dry);
  assert.deepStrictEqual(snapshotTree(env.project), before);
});

const cursor = setup('cursor');
assert.strictEqual(runLifecycle(cursor, ['cursor', 'install', '--skill', 'harness-setup', '--yes']).exitCode, 0);

test('cursor reset rejects user scope before touching the project', () => {
  const before = snapshotTree(cursor.project);
  const result = runCli(['cursor', 'update', '--scope', 'user', '--reset', '--yes', '--project-root', cursor.project], cursor);
  assert.strictEqual(result.status, 64);
  assert.match(result.stderr, /user/);
  assert.deepStrictEqual(snapshotTree(cursor.project), before);
});

test('a cursor install does not install agent-plugin', () => {
  const status = runLifecycle(cursor, ['agent-plugin', 'status']);
  assert.strictEqual(status.surfaceReport.state, 'ABSENT');
  const reset = runLifecycle(cursor, ['agent-plugin', 'update', '--scope', 'user', '--reset', '--yes']);
  assert.strictEqual(reset.rows[0].result, 'ABSENT');
  assert.strictEqual(reset.mutation.performed, false);
});

run('dhpk-install-write-targets');
