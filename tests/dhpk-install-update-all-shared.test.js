'use strict';

const { test, run, assert } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

// `dhpk-install update --all` when a part of the shared `.agents` projection is
// removed. The other surface cases are in dhpk-install-update-all.test.js.

const fs = require('node:fs');
const path = require('node:path');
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

run('dhpk-install-update-all-shared');
