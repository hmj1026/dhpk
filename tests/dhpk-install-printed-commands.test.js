'use strict';

const { test, run, assert } = require('./_lib/tinytest');

const { setup, runCli } = require('./_lib/dhpk-install-update-fixtures');
const { snapshotTree } = require('./_lib/snapshot-tree');
const lifecycle = require('../scripts/lib/dhpk-install-lifecycle');

test('surface help lists reset after the read-only actions', () => {
  for (const surface of ['claude', 'codex-native']) {
    const lines = lifecycle.helpFor({ surface }).split('\n');
    assert.strictEqual(lines[lines.findIndex((line) => line.startsWith('actions:')) + 1],
      `reset: dhpk install ${surface} update --reset [--purge] [--dry-run] [--yes]`);
  }
});

test('a removed action fails before changing a project', () => {
  const env = setup('refuse-rollback');
  const before = snapshotTree(env.project);
  const result = runCli(['cursor', 'rollback', '--yes', '--json', '--project-root', env.project], env);
  assert.strictEqual(result.status, 64, result.stderr);
  assert.ok(result.stderr.includes("unknown action 'rollback'"), result.stderr);
  assert.strictEqual(snapshotTree(env.project), before);
});

run('dhpk-install-printed-commands');
