'use strict';

// Issue #2242: `dhpk-install update --all` updates every installed surface,
// skips absent ones, and keeps going after a surface failure. The cases for
// Claude plugin installations are in dhpk-install-update-all-claude.test.js, for
// Cursor in -cursor.test.js and for the shared projection in -shared.test.js.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { materializeAgyPluginPackage } = require('../scripts/lib/agy-plugin-package');
const { installAgyPlugin } = require('../scripts/lib/agy-plugin-install');
const {
  ROOT, SOURCE_VERSION, setup, runLifecycle, updateAll, runCli, parseJson, installCodexSync, writeFile, syncRow,
} = require('./_lib/dhpk-install-update-fixtures');

const COMMIT = 'c'.repeat(40);
const CANONICAL_AGY = path.join('.gemini', 'config', 'plugins', 'dhpk');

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
  installAgy(env, '0.0.1');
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
  assert.strictEqual(lines[report.rows.length + 1], 'Nothing was changed. To update, run with --yes and without --dry-run.');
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
  const realStale = runLifecycle(env, ['codex-sync', 'update', '--skill', 'merge-prep', '--yes']);
  assert.deepStrictEqual(stale.remediation, realStale.remediation);
  assert.match(stale.installer.stdout[0] || '', /temporary copy.*unchanged/i);
  assert.match(stale.installer.stderr.join('\n'), /ACTION REQUIRED: .*--migrate --update .*--skill merge-prep/);

  const migrate = runLifecycle(env, [...update, '--migrate']);
  assert.strictEqual(migrate.exitCode, 0, JSON.stringify(migrate.diagnostics));
  assert.strictEqual(migrate.verdict, 'NOT_RUN');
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
  assert.strictEqual(bySurface['codex-sync'].reasonCode, 'STALE_RECEIPT');
  assert.ok(bySurface['codex-sync'].remediation?.some((entry) => entry.command?.includes('--migrate')),
    JSON.stringify(bySurface['codex-sync']));
  assert.ok(['BLOCKED', 'FAILED'].includes(bySurface['codex-sync'].result), JSON.stringify(bySurface['codex-sync']));
  assert.match(bySurface['codex-sync'].action, /^No action/);
  assert.ok(bySurface['agy-plugin'], JSON.stringify(report.rows));
  assert.notStrictEqual(bySurface['agy-plugin'].result, 'BLOCKED', JSON.stringify(bySurface['agy-plugin']));
});

test('update --all --yes updates a stale install when TMPDIR is inside the project, while --dry-run is blocked', () => {
  const env = setup('tmpdir-in-project');
  installCodexSync(env);
  editCodexReceipt(env, { plugin_version: '0.0.1' });
  const innerTmp = path.join(env.project, '.tmp');
  fs.mkdirSync(innerTmp, { recursive: true });
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = innerTmp;
  try {
    const dry = updateAll(env);
    assert.strictEqual(dry.exitCode, 2);
    assert.deepStrictEqual([syncRow(dry).result, syncRow(dry).reasonCode], ['BLOCKED', 'DRY_RUN_COPY_FAILED']);

    const real = updateAll(env, { mode: '--yes' });
    assert.strictEqual(real.exitCode, 0, JSON.stringify(real.rows));
    assert.strictEqual(syncRow(real).result, 'UPDATED', JSON.stringify(real.rows));
    assert.strictEqual(syncRow(real).newVersion, SOURCE_VERSION);
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  }
});

test('package.json exposes setup:update', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.scripts['setup:update'], 'node scripts/dhpk-install.js update --all --yes');
});

run('dhpk-install-update-all');
