'use strict';

const { test, run, assert } = require('./_lib/tinytest');

// `dhpk-install update --all` on the Cursor surface. The other surface cases are
// in dhpk-install-update-all.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { writeJson } = require('./_lib/claude-status-fixtures');
const {
  SOURCE_VERSION, setup, updateAll, leftoverReceipt,
} = require('./_lib/dhpk-install-update-fixtures');

function installCursorUser(env) {
  writeJson(path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk', '.cursor-plugin', 'plugin.json'), {
    name: 'dhpk',
    version: SOURCE_VERSION,
  });
}

function writeStaleCursorCache(env) {
  const stale = path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'stalehash');
  writeJson(path.join(stale, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: '0.0.1' });
  return stale;
}

test('update --all gives a leftover project sync receipt a RETIRED row on each Host', () => {
  const env = setup('leftover-rows');
  leftoverReceipt(env, '.codex');
  leftoverReceipt(env, '.cursor');

  for (const mode of ['--dry-run', '--yes']) {
    const report = updateAll(env, { mode });
    for (const surface of ['codex-native', 'cursor']) {
      const row = report.rows.find((item) => item.surface === surface);
      assert.deepStrictEqual([row?.result, row?.reasonCode], ['RETIRED', 'RETIRED_ROUTE'], `${mode} ${surface}`);
      assert.match(row.remediation[0].summary, /This release cannot uninstall it/);
    }
    assert.strictEqual(report.mutation.performed, false, mode);
  }
  assert.strictEqual(fs.readFileSync(path.join(env.project, '.codex', '.dhpk-installed.json'), 'utf8'), '{}\n');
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

test('update --all prints the stale cache step and ignores the cache otherwise', () => {
  for (const userPackage of [true, false]) {
    const env = setup(`cursor-cache-only-${userPackage}`);
    if (userPackage) installCursorUser(env);
    const without = updateAll(env, { mode: '--yes' });
    writeStaleCursorCache(env);

    const report = updateAll(env, { mode: '--yes' });
    const row = report.rows.find((item) => item.surface === 'cursor');

    assert.strictEqual(report.exitCode, without.exitCode, JSON.stringify(report.rows));
    assert.deepStrictEqual(report.reasonCodes, without.reasonCodes);
    assert.match(cursorActions(report), /Plugins\/Marketplace UI/);
    assert.strictEqual(report.skipped.includes('cursor'), !userPackage);
    if (userPackage) assert.deepStrictEqual([row.result, row.reasonCode], ['HOST_OWNED', null], JSON.stringify(row));
    else assert.strictEqual(row, undefined);
  }
});

// The retired user-level Cursor packages (ADR-0045).
function installStaleCursorPackages(env) {
  const local = path.join(env.home, '.cursor', 'plugins', 'local');
  writeJson(path.join(local, 'dhpk-cursor', '.cursor-plugin', 'plugin.json'), { name: 'dhpk-cursor', version: '0.0.1' });
  writeJson(path.join(local, 'dhpk-agent', 'plugin.json'), { name: 'dhpk-agent', version: '0.0.1' });
}

function cursorActions(report) {
  return report.hostActions.filter((item) => item.surface === 'cursor').map((item) => item.action).join('\n');
}

test('update --all retires a package-only surface and keeps the cache action', () => {
  const env = setup('cursor-packages');
  installStaleCursorPackages(env);

  const report = updateAll(env, { mode: '--yes' });
  const row = report.rows.find((item) => item.surface === 'cursor');

  assert.deepStrictEqual([row.result, row.reasonCode], ['RETIRED', 'RETIRED_ROUTE'], JSON.stringify(row));
  assert.match(row.remediation[0].summary, /dhpk-cursor.*dhpk-agent/);
  assert.strictEqual(cursorActions(report), '');
  assert.notStrictEqual(report.exitCode, 0);

  // A cache copy that matches a local package version is not CACHE_DRIFT.
  writeJson(path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'hash', '.claude-plugin', 'plugin.json'), {
    name: 'dhpk', version: '0.0.2',
  });
  const withCache = updateAll(env);
  assert.strictEqual(withCache.rows.find((item) => item.surface === 'cursor').result, 'RETIRED');
  assert.match(cursorActions(withCache), /Plugins\/Marketplace UI/);
});

run('dhpk-install-update-all-cursor');
