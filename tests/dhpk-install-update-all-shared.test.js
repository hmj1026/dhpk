'use strict';

// `dhpk-install update --all` when a part of the shared `.agents` projection is
// removed. The other surface cases are in dhpk-install-update-all.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  setup, runLifecycle, updateAll, installCodexSync,
} = require('./_lib/dhpk-install-update-fixtures');

const SHARED_SKILL = path.join('.agents', 'skills', 'change-verdict', 'SKILL.md');
const SHARED_LEDGER = path.join('.agents', '.dhpk-installed.json');

// The dry-run and real result of one surface after `removed` is deleted.
function outcomesWithout(surface, removed) {
  const env = setup(`shared-${surface}-${path.basename(removed)}`);
  if (surface === 'codex-sync') installCodexSync(env);
  else assert.strictEqual(runLifecycle(env, ['cursor', 'install', '--mode', 'copy', '--yes']).exitCode, 0);
  fs.rmSync(path.join(env.project, removed), { recursive: true });
  const rows = ['--dry-run', '--yes'].map((mode) => updateAll(env, { mode }).rows.find((row) => row.surface === surface));
  return { env, rows: rows.map((row) => [row.result, row.reasonCode]) };
}

test('update --all restores a removed shared projection of codex-sync', () => {
  const { env, rows } = outcomesWithout('codex-sync', '.agents');
  assert.deepStrictEqual(rows, [['PLANNED', null], ['UPDATED', null]]);
  assert.ok(fs.existsSync(path.join(env.project, SHARED_SKILL)));
});

test('update --all does not report a surface with an incomplete shared projection as current', () => {
  const blocked = ['BLOCKED', 'SHARED_LEDGER_MISSING'];
  for (const [surface, removed] of [['codex-sync', SHARED_LEDGER], ['cursor', SHARED_LEDGER], ['cursor', '.agents']]) {
    assert.deepStrictEqual(outcomesWithout(surface, removed).rows, [blocked, blocked], `${surface} ${removed}`);
  }
  for (const surface of ['codex-sync', 'cursor']) {
    for (const removed of [SHARED_SKILL, path.join('.agents', 'skills')]) {
      for (const row of outcomesWithout(surface, removed).rows) {
        assert.deepStrictEqual(row, ['BLOCKED', 'MANAGED_CONTENT_MISSING'], `${surface} ${removed}`);
      }
    }
    const marker = path.join('.agents', 'skills', '.dhpk-projection.json');
    assert.notStrictEqual(outcomesWithout(surface, marker).rows[0][0], 'CURRENT', `${surface} ${marker}`);
  }
});

run('dhpk-install-update-all-shared');
