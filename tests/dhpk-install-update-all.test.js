'use strict';

// Issue #2242: `dhpk-install update --all` updates every installed surface,
// skips absent ones, and keeps going after a surface failure.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { textListing, writeJson } = require('./_lib/claude-status-fixtures');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { installAgyPlugin } = require('../scripts/lib/agy-plugin-install');
const {
  ROOT, SOURCE_VERSION, setup, runLifecycle, updateAll, runCli, parseJson, installCodexSync,
} = require('./_lib/dhpk-install-update-fixtures');

const COMMIT = 'c'.repeat(40);
const CANONICAL_AGY = path.join('.gemini', 'config', 'plugins', 'dhpk');

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function agyInventory() {
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills: [{ id: 'sample', path: 'skills/dhpk-sample', surfaces: ['agy-plugin'] }],
    modules: [],
    surface_membership: { 'agy-plugin': ['sample'] },
    agy_plugin: { agents: ['sample.md'], rules: ['rules/sample.md'] },
  };
}

function installAgy(env, version = SOURCE_VERSION) {
  const source = path.join(env.root, 'agy-source');
  const output = path.join(env.root, 'agy-package');
  writeFile(path.join(source, 'agents', 'sample.md'), '---\nname: sample\ndescription: Sample\ntools: ["view_file"]\nmodel: inherit\n---\n\n# Agent\n');
  writeFile(path.join(source, 'rules', 'sample.md'), '# Rule\n');
  writeFile(path.join(source, 'skills', 'dhpk-sample', 'SKILL.md'), '---\nname: dhpk-sample\ndescription: Sample\n---\n# Skill\n');
  materializeAgyPluginPackage({
    root: source,
    inventory: agyInventory(),
    outDir: output,
    version,
    sourceVersion: version,
    sourceCommit: COMMIT,
  });
  installAgyPlugin({
    sourceRoot: output,
    targetRoot: path.join(env.home, CANONICAL_AGY),
    mode: 'install',
  });
}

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

function snapshotFixture(env) {
  return {
    project: snapshotTree(env.project),
    home: snapshotTree(env.home),
    xdg: snapshotTree(env.xdgState),
    onDemand: fs.existsSync(path.join(ROOT, 'dist', 'on-demand'))
      ? snapshotTree(path.join(ROOT, 'dist', 'on-demand'))
      : null,
  };
}

function rowSurfaces(report) {
  return (report.rows || []).map((row) => row.surface);
}

test('update --all --dry-run leaves fixtures unchanged and reports one row per installed surface', () => {
  const env = setup('dry-run');
  installCodexSync(env);
  installAgy(env);
  const before = snapshotFixture(env);

  const status = runLifecycle(env, ['status', '--all']);
  const installed = Object.entries(status.surfaces)
    .filter(([, surface]) => surface.installed)
    .map(([name]) => name);

  const result = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'dry-run');
  const surfaces = rowSurfaces(report);

  assert.deepStrictEqual(snapshotFixture(env), before);
  assert.deepStrictEqual(surfaces, installed);
  assert.ok(installed.includes('codex-sync'), JSON.stringify(status.surfaces));
  assert.ok(installed.includes('agy-plugin'), JSON.stringify(status.surfaces));
  for (const row of report.rows) {
    assert.ok(Object.hasOwn(row, 'oldVersion'), JSON.stringify(row));
    assert.ok(Object.hasOwn(row, 'newVersion'), JSON.stringify(row));
    assert.ok(row.result, JSON.stringify(row));
    assert.notStrictEqual(row.result, 'BLOCKED', JSON.stringify(row));
    assert.ok(typeof row.action === 'string' && row.action.length > 0, JSON.stringify(row));
  }
  assert.ok(!surfaces.includes('cursor'), JSON.stringify(report.rows));
  assert.ok(!surfaces.includes('claude'), JSON.stringify(report.rows));

  const textResult = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project,
  ], env);
  assert.notStrictEqual(textResult.status, 64, textResult.stderr);
  const lines = textResult.stdout.trim().split('\n');
  assert.strictEqual(lines[0], 'surface\toldVersion\tnewVersion\tresult\tplannedAction');
  for (const row of report.rows) {
    const line = lines.find((item) => item.startsWith(`${row.surface}\t`));
    assert.ok(line, `${row.surface}: missing text row`);
    assert.strictEqual(line.split('\t')[4], row.action);
  }
  assert.deepStrictEqual(snapshotFixture(env), before);
});

test('update --all dry-run reports the source version as the planned target', () => {
  const env = setup('planned-version');
  installAgy(env, '0.0.1');

  const report = updateAll(env);
  const row = report.rows.find((item) => item.surface === 'agy-plugin');

  assert.ok(row, JSON.stringify(report.rows));
  assert.strictEqual(row.result, 'PLANNED');
  assert.strictEqual(row.oldVersion, '0.0.1');
  assert.strictEqual(row.newVersion, SOURCE_VERSION);
});

function editCodexReceipt(env, change) {
  const file = path.join(env.project, '.codex', '.dhpk-installed.json');
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, `${JSON.stringify({ ...receipt, ...change }, null, 2)}\n`);
}

function syncRow(report) {
  const row = report.rows.find((item) => item.surface === 'codex-sync');
  assert.ok(row, JSON.stringify(report.rows));
  return row;
}

// #2396: a shared receipt records IDs for a Host binding that the Host cannot install.
test('a recorded skill the Host surface cannot install does not block status or update --all', () => {
  const env = setup('uninstallable-recorded');
  const generated = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'ci', 'gen-agents-skills.js'),
    '--source-root', ROOT, '--project-root', env.project, '--profile', 'portable-core',
    '--host', 'claude', '--host', 'codex', '--host', 'cursor', '--host', 'agy',
  ], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME: env.home, CODEX_HOME: env.codexHome }, timeout: 120000 });
  assert.strictEqual(generated.status, 0, `${generated.stdout}\n${generated.stderr}`);
  const receipt = JSON.parse(fs.readFileSync(path.join(env.project, '.agents', '.dhpk-installed.json'), 'utf8'));
  assert.ok((receipt.hostBindings || receipt.bindings).codex.selectedStableIds.includes('deploy-list'));

  const surface = runLifecycle(env, ['status', '--all']).surfaces['codex-sync'];
  assert.notStrictEqual(surface.state, 'BLOCKED', JSON.stringify(surface.diagnostics));
  const row = syncRow(updateAll(env));
  assert.notStrictEqual(row.result, 'BLOCKED', JSON.stringify(row));

  const requested = runLifecycle(env, ['codex-sync', 'update', '--skill', 'deploy-list', '--dry-run']);
  assert.strictEqual(requested.exitCode, 2, JSON.stringify(requested.diagnostics));
});

test('update --all keeps an installable recorded overlay beside an uninstallable one', () => {
  const env = setup('kept-overlay');
  installCodexSync(env);
  const file = path.join(env.project, '.codex', '.dhpk-installed.json');
  const { selectedStableIds } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(selectedStableIds.includes('merge-prep'));
  editCodexReceipt(env, { selectedStableIds: [...selectedStableIds, 'deploy-list'], plugin_version: '0.0.1' });

  assert.strictEqual(syncRow(updateAll(env, { mode: '--yes' })).result, 'UPDATED');
  const after = JSON.parse(fs.readFileSync(file, 'utf8')).selectedStableIds;
  assert.ok(after.includes('merge-prep'), JSON.stringify(after));
  assert.ok(!after.includes('deploy-list'), JSON.stringify(after));
});

test('update --all dry-run plans a pending project-sync update that --yes then applies', () => {
  const env = setup('pending-sync');
  installCodexSync(env);
  editCodexReceipt(env, { plugin_version: '0.0.1' });
  const before = snapshotFixture(env);

  const preview = updateAll(env);

  assert.deepStrictEqual(snapshotFixture(env), before);
  assert.strictEqual(preview.exitCode, 0, JSON.stringify(preview.rows));
  const { reason, ...planned } = syncRow(preview);
  assert.deepStrictEqual(planned, {
    surface: 'codex-sync', oldVersion: '0.0.1', newVersion: SOURCE_VERSION,
    result: 'PLANNED', reasonCode: null, action: `Update to ${SOURCE_VERSION}`,
  });
  assert.strictEqual(syncRow(updateAll(env, { mode: '--yes' })).result, 'UPDATED');
});

test('update --all dry-run reports an up-to-date surface as current', () => {
  const env = setup('current-rows');
  installCodexSync(env);
  installAgy(env);

  const report = updateAll(env);

  assert.strictEqual(syncRow(report).result, 'CURRENT');
  assert.strictEqual(syncRow(report).newVersion, SOURCE_VERSION);
  assert.match(syncRow(report).action, /^No action \(already current\)$/);
});

test('update --all dry-run blocks a project-sync update that needs --migrate, as --yes does', () => {
  const env = setup('needs-migrate');
  installCodexSync(env);
  editCodexReceipt(env, { selectionFingerprint: 'changed' });

  const preview = updateAll(env);

  assert.strictEqual(preview.exitCode, 2);
  assert.strictEqual(syncRow(preview).result, 'BLOCKED');
  assert.strictEqual(syncRow(preview).reasonCode, 'STALE_RECEIPT');
  assert.strictEqual(syncRow(updateAll(env, { mode: '--yes' })).reasonCode, 'STALE_RECEIPT');
});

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

test('a single-surface update --dry-run predicts the outcome of the real update', () => {
  const env = setup('single-dry-run');
  installCodexSync(env);
  const update = ['codex-sync', 'update', '--skill', 'merge-prep', '--dry-run'];

  editCodexReceipt(env, { plugin_version: '0.0.1' });
  const pending = runLifecycle(env, update);
  assert.strictEqual(pending.exitCode, 0, JSON.stringify(pending.diagnostics));
  assert.strictEqual(pending.verdict, 'NOT_RUN');
  assert.deepStrictEqual(pending.reasonCodes, ['RECONCILIATION_PENDING']);
  assert.ok(!pending.installer.stdout.join('\n').includes('--migrate'), pending.installer.stdout.join('\n'));

  editCodexReceipt(env, { selectionFingerprint: 'changed' });
  const stale = runLifecycle(env, update);
  assert.strictEqual(stale.exitCode, 2);
  assert.deepStrictEqual(stale.reasonCodes, ['STALE_RECEIPT']);
  assert.match(stale.remediation[0].command, /^dhpk-install codex-sync update --migrate --mode copy --skill merge-prep /);
  assert.deepStrictEqual(stale.remediation, runLifecycle(env, ['codex-sync', 'update', '--skill', 'merge-prep', '--yes']).remediation);
  assert.match(stale.installer.stdout.join('\n'), /re-run with --migrate --update \(repeat each --skill to keep it\)/);

  const migrate = runLifecycle(env, [...update, '--migrate']);
  assert.strictEqual(migrate.exitCode, 0, JSON.stringify(migrate.diagnostics));
  assert.strictEqual(migrate.verdict, 'NOT_RUN');
});

test('update --all dry-run reports a current Claude plugin as current only when its CLI is available', () => {
  const env = setup('claude-current');
  const installPath = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', SOURCE_VERSION);
  writeJson(path.join(installPath, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
  writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { 'dhpk@dhpk': [{ scope: 'user', version: SOURCE_VERSION, installPath }] },
  });
  const claudeRow = () => updateAll(env).rows.find((item) => item.surface === 'claude');

  assert.strictEqual(claudeRow().result, 'UNAVAILABLE', JSON.stringify(claudeRow()));

  const listing = { id: 'dhpk@dhpk', version: SOURCE_VERSION, scope: 'user', enabled: true, installPath };
  fs.writeFileSync(path.join(env.binDir, 'claude'), [
    '#!/bin/sh',
    'case "$*" in',
    `  "plugin list --json") printf '%s' '${JSON.stringify([listing])}' ;;`,
    `  "plugin list") printf '%s' '${textListing([listing])}' ;;`,
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  env.path = `${env.binDir}${path.delimiter}${NODE_BASH_ONLY_PATH}`;
  assert.strictEqual(claudeRow().result, 'CURRENT', JSON.stringify(updateAll(env).status.surfaces.claude.diagnostics));
});

test('update --all dry-run uses a dash when the source version is unknown', () => {
  const env = setup('unknown-source-version');
  installAgy(env, '0.0.1');
  const result = updateAll(env, { sourceVersion: null });
  const row = result.rows.find((item) => item.surface === 'agy-plugin');

  assert.ok(row, JSON.stringify(result.rows));
  assert.strictEqual(row.result, 'PLANNED');
  assert.strictEqual(row.newVersion, '-');
  assert.strictEqual(row.action, 'Update to -');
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

test('update --all without dry-run keeps the existing four-column header', () => {
  const env = setup('non-dry-header');
  const result = runCli([
    'update', '--all', '--yes', '--project-root', env.project,
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  assert.strictEqual(result.stdout.split('\n')[0], 'surface\toldVersion\tnewVersion\tresult');
});

test('update --all skips an absent surface and continues after a failing surface', () => {
  const env = setup('continue');
  installAgy(env);
  writeFile(path.join(env.project, '.codex', '.dhpk-installed.json'), '{not-json\n');

  const report = updateAll(env);
  const bySurface = Object.fromEntries((report.rows || []).map((row) => [row.surface, row]));

  assert.ok(!rowSurfaces(report).includes('cursor'), JSON.stringify(report.rows));
  assert.ok(bySurface['codex-sync'], JSON.stringify(report.rows));
  assert.strictEqual(bySurface['codex-sync'].reasonCode, 'INVALID_RECEIPT');
  assert.ok(['BLOCKED', 'FAILED'].includes(bySurface['codex-sync'].result), JSON.stringify(bySurface['codex-sync']));
  assert.match(bySurface['codex-sync'].action, /^No action/);
  assert.ok(bySurface['agy-plugin'], JSON.stringify(report.rows));
  assert.notStrictEqual(bySurface['agy-plugin'].result, 'BLOCKED', JSON.stringify(bySurface['agy-plugin']));
});

test('package.json exposes setup:update', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.scripts['setup:update'], 'node scripts/dhpk-install.js update --all');
});

run('dhpk-install-update-all');
