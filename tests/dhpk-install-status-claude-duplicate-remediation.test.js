'use strict';

// Remediation for a real Claude duplicate in `dhpk-install status` (#1608): a
// receipt-owned project binding beside an enabled plugin skill gets the
// Claude-targeted project update command; entries dhpk does not own and
// overlapping plugin families get manual remediation that never deletes.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const {
  REPO, writeJson, writeSkill, pluginFixture, generate,
} = require('./_lib/claude-plugin-fixture');

const CLI = path.join(REPO, 'scripts', 'dhpk-install.js');

function status(fixture, args = ['status', '--all']) {
  const result = spawnSync(process.execPath, [
    CLI, ...args, '--project-root', fixture.project, '--offline', '--json',
  ], { cwd: REPO, encoding: 'utf8', env: fixture.env, timeout: 60000 });
  assert.strictEqual(result.error, undefined, result.stderr);
  return JSON.parse(result.stdout);
}

function duplicateDiagnostics(claude) {
  return claude.diagnostics.filter((diagnostic) => diagnostic.code === 'DUPLICATE_DISCOVERY');
}

function syncedWhileInactive(label) {
  const fixture = pluginFixture(label);
  generate(fixture, ['--claude-plugin-state', 'inactive']);
  return fixture;
}

function hostTrees(project) {
  const trees = {};
  for (const relative of ['.agents/skills', '.codex', '.cursor', '.agy']) {
    const target = path.join(project, relative);
    if (fs.existsSync(target)) trees[relative] = snapshotTree(target);
  }
  return trees;
}

test('status gives an update remediation for a project binding beside an enabled plugin skill', () => {
  const fixture = syncedWhileInactive('update-remediation');
  const report = status(fixture);
  const claude = report.surfaces.claude;
  assert.strictEqual(claude.state, 'DRIFT');
  const [diagnostic] = duplicateDiagnostics(claude);
  assert.strictEqual(duplicateDiagnostics(claude).length, 1);
  assert.strictEqual(diagnostic.affectedPaths.length, 2);
  assert.match(diagnostic.message, /1 duplicate skill/);
  assert.match(diagnostic.message, /flow-guide/);
  const update = claude.remediation.find((entry) => entry.kind === 'update');
  assert.ok(update, JSON.stringify(claude.remediation));
  assert.strictEqual(typeof update.command, 'string');
  assert.ok(update.command.includes('gen-agents-skills.js'));
  assert.ok(update.command.includes('--update'));
  assert.ok(update.command.includes(fixture.project));
  assert.ok(!update.command.includes('--host'), 'the update must keep every Host binding in the receipt');
  assert.match(update.summary, /plugin entry stays/i);
  assert.match(update.summary, /Codex, Cursor and AGY/);
  assert.deepStrictEqual(report.remediation.filter((entry) => entry.command && entry.command.includes('gen-agents-skills.js')), [update]);
});

test('the update remediation command clears the duplicate and leaves other Host bindings and shared content unchanged', () => {
  const fixture = syncedWhileInactive('update-command');
  const update = status(fixture).surfaces.claude.remediation.find((entry) => entry.kind === 'update');
  const before = hostTrees(fixture.project);
  const result = spawnSync('sh', ['-c', update.command], { encoding: 'utf8', env: fixture.env, timeout: 60000 });
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const after = status(fixture);
  assert.deepStrictEqual(duplicateDiagnostics(after.surfaces.claude), []);
  assert.deepStrictEqual(hostTrees(fixture.project), before);
});

test('status gives manual remediation naming both paths for an unmanaged same-name skill beside a plugin skill', () => {
  const fixture = pluginFixture('manual-unmanaged');
  const own = writeSkill(path.join(fixture.project, '.claude', 'skills'), 'flow-guide');
  const claude = status(fixture).surfaces.claude;
  assert.strictEqual(duplicateDiagnostics(claude).length, 1);
  const manual = claude.remediation.filter((entry) => /more than once|overlapping plugins/.test(entry.summary));
  assert.strictEqual(manual.length, 1, JSON.stringify(claude.remediation));
  assert.strictEqual(manual[0].command, null);
  assert.ok(manual[0].summary.includes(own), manual[0].summary);
  assert.ok(manual[0].summary.includes(path.join(fixture.root, 'plugin', 'skills', 'flow-guide')), manual[0].summary);
  assert.ok(!claude.remediation.some((entry) => entry.kind === 'update'));
});

test('status gives no duplicate remediation when the plugin is absent', () => {
  const fixture = syncedWhileInactive('plugin-absent');
  fs.rmSync(path.join(fixture.home, '.claude', 'plugins', 'installed_plugins.json'));
  const claude = status(fixture).surfaces.claude;
  assert.deepStrictEqual(duplicateDiagnostics(claude), []);
  assert.deepStrictEqual(claude.remediation, []);
});

test('status points the update remediation at the recovery steps when the plugin catalog is unreadable', () => {
  const fixture = syncedWhileInactive('catalog-missing');
  fs.rmSync(path.join(fixture.root, 'plugin', 'provenance.json'));
  const update = status(fixture).surfaces.claude.remediation.find((entry) => entry.kind === 'update');
  assert.ok(update);
  assert.match(update.summary, /CLAUDE_PLUGIN_STATE_UNKNOWN/);
  assert.match(update.summary, /platform-installation\.md/);
  assert.match(update.summary, /0\.69\.0/);
});

test('status gives manual remediation to disable one plugin when two plugin families provide a skill', () => {
  const fixture = pluginFixture('two-plugins');
  const lite = path.join(fixture.root, 'lite-plugin');
  writeSkill(path.join(lite, 'skills'), 'flow-guide');
  writeJson(path.join(fixture.home, '.claude', 'settings.json'), {
    enabledPlugins: { 'dhpk@dhpk': true, 'dhpk-lite@claude-plugins-official': true },
  });
  writeJson(path.join(fixture.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [{ scope: 'user', installPath: path.join(fixture.root, 'plugin'), version: '1.0.0' }],
      'dhpk-lite@claude-plugins-official': [{ scope: 'user', installPath: lite, version: '1.0.0' }],
    },
  });
  const claude = status(fixture).surfaces.claude;
  const manual = claude.remediation.filter((entry) => /more than once|overlapping plugins/.test(entry.summary));
  assert.strictEqual(manual.length, 1, JSON.stringify(claude.remediation));
  assert.strictEqual(manual[0].command, null);
  assert.match(manual[0].summary, /disable/i);
  assert.match(manual[0].summary, /dhpk@dhpk/);
  assert.match(manual[0].summary, /dhpk-lite@claude-plugins-official/);
});

test('the single-surface claude report carries the same remediation as the aggregated result', () => {
  const fixture = syncedWhileInactive('single-surface');
  const all = status(fixture);
  const single = status(fixture, ['claude', 'status']);
  assert.deepStrictEqual(single.surfaces.claude.remediation, all.surfaces.claude.remediation);
  assert.deepStrictEqual(single.remediation, all.surfaces.claude.remediation);
});

run('dhpk-install-status-claude-duplicate-remediation');
