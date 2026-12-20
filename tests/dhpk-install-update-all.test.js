'use strict';

// Issue #2242: `dhpk-install update --all` updates every installed surface,
// skips absent ones, and keeps going after a surface failure.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { writeJson } = require('./_lib/claude-status-fixtures');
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
