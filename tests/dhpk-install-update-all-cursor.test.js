'use strict';

const { test, run, assert } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

// `dhpk-install update --all` on the Cursor surface. The other surface cases are
// in dhpk-install-update-all.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { writeJson } = require('./_lib/claude-status-fixtures');
const {
  SOURCE_VERSION, setup, runLifecycle, updateAll, installCodexSync, syncRow,
} = require('./_lib/dhpk-install-update-fixtures');

function installCursorUser(env) {
  writeJson(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk-cursor', '.cursor-plugin', 'plugin.json'), {
    name: 'dhpk-cursor',
    version: SOURCE_VERSION,
  });
}

function writeStaleCursorCache(env) {
  const stale = path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'stalehash');
  writeJson(path.join(stale, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: '0.0.1' });
  return stale;
}

test('a replaced Cursor link blocks uninstall in the dry run and the real run', () => {
  const env = setup('cross-host-link');
  installCodexSync(env);
  assert.strictEqual(runLifecycle(env, ['cursor', 'install', '--yes']).exitCode, 0);
  const link = path.join(env.project, '.cursor', 'skills', 'change-verdict');
  fs.unlinkSync(link);
  fs.mkdirSync(link);

  for (const mode of ['--dry-run', '--yes']) {
    const row = syncRow(updateAll(env, { mode }));
    assert.deepStrictEqual([row.result, row.reasonCode], ['RETIRED', 'RETIRED_ROUTE'], mode);
    assert.strictEqual(runLifecycle(env, ['cursor', 'uninstall', mode]).exitCode, 2, mode);
  }
});

test('update --all --yes keeps the stale Cursor cache host-owned', () => {
  const env = setup('cursor-update-all');
  installCursorUser(env);
  const stale = writeStaleCursorCache(env);

  const report = updateAll(env, { mode: '--yes' });
  const row = report.rows.find((item) => item.surface === 'cursor');

  assert.strictEqual(row.result, 'HOST_OWNED', JSON.stringify(row));
  assert.ok(!report.skipped.includes('cursor'));
  assert.ok(fs.existsSync(stale), stale);
});

// #2395: stale user-level Cursor packages are host-owned actions.
function installStaleCursorPackages(env) {
  const local = path.join(env.home, '.cursor', 'plugins', 'local');
  writeJson(path.join(local, 'dhpk-cursor', '.cursor-plugin', 'plugin.json'), { name: 'dhpk-cursor', version: '0.0.1' });
  writeJson(path.join(local, 'dhpk-agent', 'plugin.json'), { name: 'dhpk-agent', version: '0.0.1' });
}

function cursorActions(report) {
  return report.hostActions.filter((item) => item.surface === 'cursor').map((item) => item.action).join('\n');
}

test('update --all lists each stale Cursor package and keeps a package-only surface host-owned', () => {
  const env = setup('cursor-packages');
  installStaleCursorPackages(env);

  const report = updateAll(env, { mode: '--yes' });
  const row = report.rows.find((item) => item.surface === 'cursor');

  assert.deepStrictEqual([row.result, row.reasonCode], ['HOST_OWNED', 'VERSION_DRIFT'], JSON.stringify(row));
  assert.strictEqual(report.hostActions.filter((item) => item.surface === 'cursor').length, 2, JSON.stringify(report.hostActions));
  assert.match(cursorActions(report), /`dhpk-cursor`/);
  assert.match(cursorActions(report), /`dhpk-agent`/);
  assert.notStrictEqual(report.exitCode, 0);

  // A cache copy that matches a local package version is not CACHE_DRIFT.
  writeJson(path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'hash', '.claude-plugin', 'plugin.json'), {
    name: 'dhpk', version: '0.0.2',
  });
  const withCache = updateAll(env).rows.find((item) => item.surface === 'cursor');
  assert.strictEqual(withCache.reasonCode, 'CACHE_DRIFT', JSON.stringify(withCache));
});

run('dhpk-install-update-all-cursor');
