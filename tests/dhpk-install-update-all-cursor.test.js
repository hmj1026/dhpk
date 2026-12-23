'use strict';

// `dhpk-install update --all` on the Cursor surface. The other surface cases are
// in dhpk-install-update-all.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { writeJson } = require('./_lib/claude-status-fixtures');
const {
  SOURCE_VERSION, setup, runLifecycle, updateAll, installCodexSync,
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

function syncRow(report) {
  const row = report.rows.find((item) => item.surface === 'codex-sync');
  assert.ok(row, JSON.stringify(report.rows));
  return row;
}

test('update --all dry-run checks the Cursor skill links that --yes checks', () => {
  const cases = [
    { label: 'missing', change: () => {}, preview: ['PLANNED', null], applied: ['UPDATED', null] },
    { label: 'replaced', change: (link) => fs.mkdirSync(link), preview: ['BLOCKED', 'MANAGED_CONTENT_CHANGED'], applied: ['BLOCKED', 'MANAGED_CONTENT_CHANGED'] },
    { label: 'retargeted', change: (link, env) => fs.symlinkSync(env.home, link), preview: ['BLOCKED', 'MANAGED_CONTENT_CHANGED'], applied: ['BLOCKED', 'MANAGED_CONTENT_CHANGED'] },
  ];
  for (const item of cases) {
    const env = setup(`cursor-link-${item.label}`);
    assert.strictEqual(runLifecycle(env, ['cursor', 'install', '--yes']).exitCode, 0);
    const outcome = (mode) => {
      const row = updateAll(env, { mode }).rows.find(({ surface }) => surface === 'cursor');
      return [row.result, row.reasonCode];
    };
    assert.deepStrictEqual(outcome('--dry-run'), ['CURRENT', null], item.label);
    const link = path.join(env.project, '.cursor', 'skills', 'change-verdict');
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    fs.unlinkSync(link);
    item.change(link, env);
    assert.deepStrictEqual(outcome('--dry-run'), item.preview, item.label);
    assert.deepStrictEqual(outcome('--yes'), item.applied, item.label);
  }
});

test('a replaced Cursor link blocks codex-sync and uninstall in the dry run and the real run', () => {
  const env = setup('cross-host-link');
  installCodexSync(env);
  assert.strictEqual(runLifecycle(env, ['cursor', 'install', '--yes']).exitCode, 0);
  const link = path.join(env.project, '.cursor', 'skills', 'change-verdict');
  fs.unlinkSync(link);
  fs.mkdirSync(link);

  for (const mode of ['--dry-run', '--yes']) {
    const row = syncRow(updateAll(env, { mode }));
    assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'MANAGED_CONTENT_CHANGED'], mode);
    assert.strictEqual(runLifecycle(env, ['cursor', 'uninstall', mode]).exitCode, 2, mode);
  }
});

test('update --all host action gives Cursor drift a quoted purge command', () => {
  const env = setup('cursor-action');
  env.project = path.join(env.root, "project's root");
  fs.mkdirSync(path.join(env.project, '.git'), { recursive: true });
  installCursorUser(env);
  writeStaleCursorCache(env);

  const report = updateAll(env);
  const item = report.hostActions.find((action) => action.surface === 'cursor');
  const quotedProject = `'${env.project.replace(/'/g, "'\\''")}'`;

  assert.ok(item, JSON.stringify(report.hostActions));
  assert.match(item.action, /dhpk-install cursor update --reset --purge --yes --project-root/);
  assert.ok(item.action.includes(`--project-root ${quotedProject}`), item.action);
});

test('update --all --yes keeps the stale Cursor cache host-owned', () => {
  const env = setup('cursor-update-all');
  installCursorUser(env);
  const stale = writeStaleCursorCache(env);

  const report = updateAll(env, { mode: '--yes' });
  const row = report.rows.find((item) => item.surface === 'cursor');

  assert.strictEqual(row.result, 'HOST_OWNED', JSON.stringify(row));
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

test('update --all updates an installed Cursor projection while packages are stale', () => {
  const env = setup('cursor-packages-project');
  assert.strictEqual(runLifecycle(env, ['cursor', 'install', '--yes']).exitCode, 0);
  installStaleCursorPackages(env);
  const surface = runLifecycle(env, ['status', '--all']).surfaces.cursor;
  assert.strictEqual(surface.state, 'DRIFT', JSON.stringify(surface.diagnostics));
  const file = path.join(env.project, '.cursor', '.dhpk-installed.json');
  writeJson(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), plugin_version: '0.0.1' });

  const report = updateAll(env, { mode: '--yes' });

  assert.strictEqual(report.rows.find((item) => item.surface === 'cursor').result, 'UPDATED', JSON.stringify(report.rows));
  assert.match(cursorActions(report), /`dhpk-cursor`/);
  assert.match(cursorActions(report), /`dhpk-agent`/);
});

run('dhpk-install-update-all-cursor');
