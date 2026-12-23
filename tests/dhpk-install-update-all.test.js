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
  const realStale = runLifecycle(env, ['codex-sync', 'update', '--skill', 'merge-prep', '--yes']);
  assert.deepStrictEqual(stale.remediation, realStale.remediation);
  assert.match(stale.installer.stdout[0] || '', /temporary copy.*unchanged/i);
  assert.match(stale.installer.stderr.join('\n'), /ACTION REQUIRED: .*--migrate --update .*--skill merge-prep/);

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

// #2403 and #2404: a fake `claude` that logs each call with its cwd and, on
// `plugin update`, rewrites the registry record of that ID and scope.
const OLD_VERSION = '0.0.1';

function fakeClaudeSource(env) {
  return [
    `#!${process.execPath}`,
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const { textListing } = require(${JSON.stringify(path.join(__dirname, '_lib', 'claude-status-fixtures'))});`,
    `const registry = ${JSON.stringify(registryFile(env))};`,
    `const behaviorFile = ${JSON.stringify(path.join(env.root, 'behavior.json'))};`,
    "const behavior = JSON.parse(fs.readFileSync(behaviorFile, 'utf8'));",
    'const args = process.argv.slice(2);',
    "const command = args.join(' ');",
    '// A host still lists its plugin when the registry file cannot be parsed.',
    `const fallback = { plugins: { 'dhpk@dhpk': [{ scope: 'user', version: ${JSON.stringify(OLD_VERSION)} }] } };`,
    "const read = () => { try { return JSON.parse(fs.readFileSync(registry, 'utf8')); } catch (_) { return fallback; } };",
    "const applies = (record) => record.scope !== 'project' && record.scope !== 'local' || record.projectPath === process.cwd();",
    "if (command.startsWith('plugin list')) {",
    '  const listing = Object.entries(read().plugins).flatMap(([id, records]) => records.filter(applies)',
    "    .map((record) => ({ id, enabled: true, ...record, ...behavior.folder[id + ':' + record.scope] })));",
    "  process.stdout.write(args.includes('--json') ? JSON.stringify(listing) : textListing(listing));",
    '  process.exit(0);',
    '}',
    "if (command === '--version') process.exit(0);",
    `fs.appendFileSync(${JSON.stringify(path.join(env.root, 'claude.log'))}, command + '\\t' + process.cwd() + '\\n');`,
    "if (args[1] === 'marketplace' && !behavior.keepFolder) fs.writeFileSync(behaviorFile, JSON.stringify({ ...behavior, folder: {} }));",
    "if (args[1] === 'update') {",
    "  const key = args[2] + ':' + args[4];",
    "  if (behavior.fail.includes(key)) { process.stderr.write('host refused ' + key); process.exit(1); }",
    '  if (!behavior.noop.includes(key)) {',
    '    const document = read();',
    '    for (const record of document.plugins[args[2]]) {',
    `      if (record.scope === args[4] && applies(record)) record.version = ${JSON.stringify(SOURCE_VERSION)};`,
    '    }',
    '    fs.writeFileSync(registry, JSON.stringify(document));',
    '  }',
    '}',
    '',
  ].join('\n');
}

function registryFile(env) {
  return path.join(env.home, '.claude', 'plugins', 'installed_plugins.json');
}

// `stale` lists the `id:scope` copies that the host loads from an old folder;
// a marketplace update drops them unless `keepFolder` is set.
function installClaude(env, records, { fail = [], noop = [], stale = [], keepFolder = false } = {}) {
  const readFrom = path.join(env.root, 'folder-copy');
  const folder = Object.fromEntries(stale.map((key) => [key, { readFromFolder: readFrom, readFrom, folderVersion: OLD_VERSION }]));
  if (stale.length > 0) writeJson(path.join(readFrom, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: OLD_VERSION });
  const plugins = {};
  records.forEach(([id, scope, version, projectPath = env.project], index) => {
    const installPath = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', id.split('@')[0], `${index}`);
    writeJson(path.join(installPath, '.claude-plugin', 'plugin.json'), { name: id.split('@')[0], version });
    plugins[id] = [...(plugins[id] || []), {
      scope, version, installPath, ...(scope === 'user' ? {} : { projectPath }),
    }];
  });
  writeJson(registryFile(env), { version: 2, plugins });
  writeJson(path.join(env.root, 'behavior.json'), { fail, noop, folder, keepFolder });
  fs.writeFileSync(path.join(env.binDir, 'claude'), fakeClaudeSource(env), { mode: 0o755 });
  env.path = `${env.binDir}${path.delimiter}${NODE_BASH_ONLY_PATH}`;
}

function claudeCalls(env) {
  const log = path.join(env.root, 'claude.log');
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => line.split('\t'));
}

function claudeRowOf(report) {
  const row = report.rows.find((item) => item.surface === 'claude');
  assert.ok(row, JSON.stringify(report.rows));
  return row;
}

const MARKETPLACE_CALL = 'plugin marketplace update dhpk --json';

function updateCall(id, scope) {
  return `plugin update ${id} --scope ${scope} --json -y`;
}

function staleThreeTargets(env, behavior) {
  const other = path.join(env.root, 'other-project');
  fs.mkdirSync(path.join(other, '.git'), { recursive: true });
  installClaude(env, [
    ['dhpk@dhpk', 'user', OLD_VERSION],
    ['dhpk@dhpk', 'project', OLD_VERSION],
    ['dhpk-stacks@dhpk', 'project', OLD_VERSION],
    ['dhpk-stacks@dhpk', 'local', OLD_VERSION, other],
  ], behavior);
}

const THREE_UPDATES = [
  updateCall('dhpk@dhpk', 'user'),
  updateCall('dhpk@dhpk', 'project'),
  updateCall('dhpk-stacks@dhpk', 'project'),
];

test('update --all updates every stale Claude installation of the project root and no other', () => {
  const env = setup('claude-scopes');
  staleThreeTargets(env);
  assert.notStrictEqual(process.cwd(), env.project);

  const preview = claudeRowOf(updateAll(env));
  assert.strictEqual(preview.result, 'PLANNED', JSON.stringify(preview));
  assert.deepStrictEqual([preview.oldVersion, preview.newVersion], [OLD_VERSION, SOURCE_VERSION]);
  assert.deepStrictEqual(claudeCalls(env), []);

  const report = updateAll(env, { mode: '--yes' });
  const row = claudeRowOf(report);

  assert.strictEqual(row.result, 'UPDATED', JSON.stringify(row));
  assert.deepStrictEqual([row.oldVersion, row.newVersion], [OLD_VERSION, SOURCE_VERSION]);
  assert.strictEqual(report.mutation.performed, true);
  const [marketplace, ...updates] = claudeCalls(env);
  assert.strictEqual(marketplace[0], MARKETPLACE_CALL);
  assert.deepStrictEqual(updates, THREE_UPDATES.map((call) => [call, env.project]));
  const stacks = JSON.parse(fs.readFileSync(registryFile(env), 'utf8')).plugins['dhpk-stacks@dhpk'];
  assert.strictEqual(stacks.find((record) => record.scope === 'local').version, OLD_VERSION);
});

test('update --all blocks a Claude installation that a successful host command left behind', () => {
  const env = setup('claude-unchanged');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]], { noop: ['dhpk@dhpk:user'] });

  const report = updateAll(env, { mode: '--yes' });
  const row = claudeRowOf(report);

  assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'VERSION_NOT_REACHED'], JSON.stringify(row));
  assert.match(row.reason, /dhpk@dhpk \(user\)/);
  assert.strictEqual(report.mutation.performed, false);
});

test('update --all updates the remaining Claude installations after one fails', () => {
  const env = setup('claude-one-fails');
  staleThreeTargets(env, { fail: ['dhpk@dhpk:user'], noop: ['dhpk-stacks@dhpk:project'] });

  const report = updateAll(env, { mode: '--yes' });
  const row = claudeRowOf(report);

  assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'PLUGIN_UPDATE_FAILED'], JSON.stringify(row));
  assert.match(row.reason, /dhpk@dhpk \(user\): host refused/);
  assert.match(row.reason, /dhpk-stacks@dhpk \(project\)/);
  assert.doesNotMatch(row.reason, /dhpk@dhpk \(project\)/);
  assert.deepStrictEqual(claudeCalls(env).slice(1).map(([call]) => call), THREE_UPDATES);
  assert.strictEqual(report.mutation.performed, true);
});

test('update --all leaves current surfaces and their receipts untouched', () => {
  const env = setup('all-current');
  installCodexSync(env);
  assert.strictEqual(runLifecycle(env, ['cursor', 'install', '--yes']).exitCode, 0);
  installClaude(env, [['dhpk@dhpk', 'user', SOURCE_VERSION], ['dhpk-stacks@dhpk', 'project', SOURCE_VERSION]]);
  const receipts = () => ['.codex', '.cursor']
    .map((host) => fs.readFileSync(path.join(env.project, host, '.dhpk-installed.json')));
  const before = receipts();

  for (const mode of ['--dry-run', '--yes']) {
    const report = updateAll(env, { mode });
    const results = Object.fromEntries(report.rows.map((row) => [row.surface, row.result]));
    for (const surface of ['claude', 'codex-sync', 'cursor']) assert.strictEqual(results[surface], 'CURRENT', `${mode} ${surface}`);
    assert.strictEqual(report.mutation.performed, false, mode);
  }
  assert.deepStrictEqual(receipts(), before);
  assert.deepStrictEqual(claudeCalls(env), []);
});

test('update --all does not downgrade a Claude installation newer than the source', () => {
  const env = setup('claude-newer');
  installClaude(env, [['dhpk@dhpk', 'user', '999.0.0']]);

  assert.strictEqual(claudeRowOf(updateAll(env, { mode: '--yes' })).result, 'CURRENT');
  assert.deepStrictEqual(claudeCalls(env), []);
});

test('update --all judges Claude updates by the host exit status when the source version is unknown', () => {
  const env = setup('claude-unknown-source');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]], { noop: ['dhpk@dhpk:user'] });

  const row = claudeRowOf(updateAll(env, { mode: '--yes', sourceVersion: null }));

  assert.strictEqual(row.result, 'UPDATED', JSON.stringify(row));
  assert.deepStrictEqual(claudeCalls(env).map(([call]) => call), [MARKETPLACE_CALL, updateCall('dhpk@dhpk', 'user')]);
});

test('update --all runs no Claude update on an invalid plugin registry', () => {
  const env = setup('claude-invalid-registry');
  installClaude(env, [['dhpk@dhpk', 'user', OLD_VERSION]]);
  installCodexSync(env);
  writeFile(registryFile(env), '{not-json\n');

  const report = updateAll(env, { mode: '--yes' });

  assert.strictEqual(claudeRowOf(report).result, 'BLOCKED', JSON.stringify(report.rows));
  assert.deepStrictEqual(claudeCalls(env), []);
});

test('update --all refreshes a current Claude installation whose loaded copy is stale', () => {
  const env = setup('claude-stale-folder');
  installClaude(env, [['dhpk@dhpk', 'user', SOURCE_VERSION]], { stale: ['dhpk@dhpk:user'] });

  assert.strictEqual(claudeRowOf(updateAll(env)).result, 'PLANNED');
  assert.deepStrictEqual(claudeCalls(env), []);

  const report = updateAll(env, { mode: '--yes' });

  assert.strictEqual(claudeRowOf(report).result, 'UPDATED', JSON.stringify(report.rows));
  assert.strictEqual(report.mutation.performed, true);
  assert.deepStrictEqual(claudeCalls(env).map(([call]) => call), [MARKETPLACE_CALL, updateCall('dhpk@dhpk', 'user')]);
});

test('update --all blocks a stale loaded copy that the host commands leave behind', () => {
  const env = setup('claude-kept-folder');
  installClaude(env, [['dhpk@dhpk', 'user', SOURCE_VERSION]], { stale: ['dhpk@dhpk:user'], keepFolder: true });

  const report = updateAll(env, { mode: '--yes' });
  const row = claudeRowOf(report);

  assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'VERSION_NOT_REACHED'], JSON.stringify(row));
  assert.match(row.reason, /dhpk@dhpk \(user\).*\/plugin marketplace update dhpk/);
  assert.strictEqual(report.mutation.performed, false);
  assert.strictEqual(report.exitCode, 2);
});

test('update --all reports a stale Claude installation it does not update as host-owned', () => {
  for (const [id, scope] of [['dhpk-lite@dhpk', 'user'], ['dhpk@dhpk', 'managed']]) {
    const env = setup(`claude-host-owned-${scope}`);
    installClaude(env, [[id, scope, OLD_VERSION]]);

    for (const mode of ['--dry-run', '--yes']) {
      const row = claudeRowOf(updateAll(env, { mode }));
      assert.strictEqual(row.result, 'HOST_OWNED', `${mode} ${JSON.stringify(row)}`);
      assert.ok(row.reason.includes(`${id} (${scope})`), row.reason);
    }
    assert.deepStrictEqual(claudeCalls(env), []);
  }
});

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

test('update --all --yes reports a missing claude CLI even when Claude is current', () => {
  const env = setup('claude-missing-cli');
  installClaude(env, [['dhpk@dhpk', 'user', SOURCE_VERSION]]);
  fs.rmSync(path.join(env.binDir, 'claude'));

  const row = claudeRowOf(updateAll(env, { mode: '--yes' }));

  assert.deepStrictEqual([row.result, row.reasonCode], ['UNAVAILABLE', 'CLI_NOT_FOUND'], JSON.stringify(row));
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
  assert.strictEqual(pkg.scripts['setup:update'], 'node scripts/dhpk-install.js update --all');
});

run('dhpk-install-update-all');
