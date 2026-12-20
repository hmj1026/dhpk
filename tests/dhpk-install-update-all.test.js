'use strict';

// Issue #2242: `dhpk-install update --all` updates every installed surface,
// skips absent ones, and keeps going after a surface failure.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { snapshotTree, runInstaller } = require('./_lib/install-codex-skills-fixtures');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { installAgyPlugin } = require('../scripts/lib/agy-plugin-install');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const COMMIT = 'c'.repeat(40);
const CANONICAL_AGY = path.join('.gemini', 'config', 'plugins', 'dhpk');

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function setup(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-2242-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const xdgState = path.join(root, 'xdg-state');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });
  return { root, project, home, xdgState, codexHome: path.join(home, '.codex') };
}

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: env.project,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      HOME: env.home,
      CODEX_HOME: env.codexHome,
      PATH: NODE_BASH_ONLY_PATH,
      XDG_STATE_HOME: env.xdgState,
      DHPK_NO_INSTALL_HISTORY: '1',
    },
  });
}

function parseJson(result, label) {
  assert.ok(result.stdout, `${label}: empty stdout\nstatus=${result.status}\nstderr:\n${result.stderr}`);
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`${label}: expected JSON (${error.message})\nstatus=${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
}

function installCodexSync(env) {
  const result = runInstaller(env.project, ['--copy', '--force'], ROOT, {
    HOME: env.home,
    CODEX_HOME: env.codexHome,
  });
  assert.strictEqual(result.status, 0, `codex-sync install: ${result.stdout}\n${result.stderr}`);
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

  const status = parseJson(runCli([
    'status', '--all', '--project-root', env.project, '--json',
  ], env), 'status');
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
  }
  assert.ok(!surfaces.includes('cursor'), JSON.stringify(report.rows));
  assert.ok(!surfaces.includes('claude'), JSON.stringify(report.rows));
  for (const row of report.rows) {
    assert.ok(typeof row.action === 'string' && row.action.length > 0, JSON.stringify(row));
  }
});

test('update --all dry-run reports the source version as the planned target', () => {
  const env = setup('planned-version');
  installAgy(env, '0.0.1');

  const result = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'planned version');
  const row = report.rows.find((item) => item.surface === 'agy-plugin');

  assert.ok(row, JSON.stringify(report.rows));
  assert.strictEqual(row.result, 'PLANNED');
  assert.strictEqual(row.oldVersion, '0.0.1');
  assert.strictEqual(row.newVersion, SOURCE_VERSION);
});

test('update --all dry-run text prints an action for each row', () => {
  const env = setup('planned-actions');
  installCodexSync(env);
  installAgy(env);

  const jsonResult = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  const report = parseJson(jsonResult, 'planned actions JSON');
  assert.ok(report.rows.every((row) => typeof row.action === 'string' && row.action.length > 0), JSON.stringify(report.rows));

  const textResult = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project,
  ], env);
  assert.notStrictEqual(textResult.status, 64, textResult.stderr);
  const lines = textResult.stdout.trim().split('\n');
  assert.strictEqual(lines[0], 'surface\toldVersion\tnewVersion\tresult\tplannedAction');
  for (const row of report.rows) {
    const line = lines.find((item) => item.startsWith(`${row.surface}\t`));
    assert.ok(line, `${row.surface}: missing text row`);
    assert.ok(line.split('\t')[4], `${row.surface}: missing text action (${line})`);
  }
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
  installCodexSync(env);
  installAgy(env);
  fs.writeFileSync(path.join(env.project, '.codex', '.dhpk-installed.json'), '{not-json\n');

  const result = runCli([
    'update', '--all', '--dry-run', '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'continue');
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
