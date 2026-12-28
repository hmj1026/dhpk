'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const {
  makeProject,
  setupClaudeEnv,
  writeFile,
  writeJson,
  SOURCE_VERSION,
  textListing,
  runClaudeStatus,
  claudeSurface,
} = require('./_lib/claude-status-fixtures');
const {
  writeJson: writeJsonDuplicateRemediation,
  writeSkill,
  pluginFixture,
  status: statusDuplicateRemediation,
  duplicateDiagnostics,
  syncedWhileInactive,
} = require('./_lib/claude-plugin-fixture');
const { makeTempDir } = require('./_lib/temp-dir');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { inspectStatus } = require('../scripts/lib/dhpk-install-status');
const { consumerVerifyReport, formatConsumerVerifyReport } = require('../scripts/lib/dhpk-install-consumer-verify');

// --- status claude cache use ---

// Issue #2412: the Claude plugin cache is user-wide, so a version that any
// project installs is in use, not stale.

const ROOT = path.join(__dirname, '..');
const SOURCE = '1.0.0';
const OTHER = '0.9.0';

function setup(label) {
  const env = setupClaudeEnv(label);
  return { ...env, project: makeProject(env.root, 'project-a'), other: makeProject(env.root, 'project-b') };
}

function writeCache(env, pkg, version) {
  const dir = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', pkg, version);
  writeJson(path.join(dir, '.claude-plugin', 'plugin.json'), { name: pkg, version });
  return dir;
}

function writeRegistry(env, plugins) {
  writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), { version: 2, plugins });
}

function projectRecord(projectPath, version) {
  return { scope: 'project', projectPath, version };
}

function status(env) {
  return inspectStatus({
    request: { surface: 'claude', projectRoot: env.project, strict: true, offline: true },
    root: ROOT,
    inventory: null,
    profiles: null,
    sourceVersion: SOURCE,
    env: { HOME: env.home, PATH: env.binDir },
  });
}

function cacheDrift(report) {
  return report.surfaces.claude.diagnostics.filter((item) => item.code === 'CACHE_DRIFT');
}

test('a version that another project installs is not stale', () => {
  const env = setup('cache-other-project');
  writeCache(env, 'dhpk-stacks', OTHER);
  // A registry value can be a list or one record, and bad records are skipped.
  for (const value of [[null, 'bad', projectRecord(env.other, OTHER)], projectRecord(env.other, OTHER)]) {
    writeRegistry(env, { 'dhpk-stacks@dhpk': value });
    const report = status(env);
    assert.strictEqual(report.surfaces.claude.caches[0].stale, false);
    assert.deepStrictEqual(cacheDrift(report), []);
    assert.strictEqual(report.exitCode, 0, JSON.stringify(report.diagnostics));
  }
});

test('a version that no record installs still raises CACHE_DRIFT', () => {
  const env = setup('cache-unused');
  writeCache(env, 'dhpk-stacks', OTHER);
  const report = status(env);
  assert.strictEqual(report.surfaces.claude.caches[0].stale, true);
  assert.strictEqual(cacheDrift(report).length, 1);
  assert.strictEqual(report.exitCode, 1);
});

test('a record of the other package does not mark the same version as used', () => {
  const env = setup('cache-other-package');
  writeCache(env, 'dhpk-stacks', OTHER);
  writeRegistry(env, { 'dhpk@dhpk': [projectRecord(env.other, OTHER)] });
  const report = status(env);
  assert.strictEqual(report.surfaces.claude.caches[0].stale, true);
  assert.strictEqual(cacheDrift(report).length, 1);
});

test('version pins ignore the version that another project installs', () => {
  const env = setup('cache-pins');
  writeFile(path.join(env.project, '.claude', 'dhpk-versions.json'), JSON.stringify({ verified: [{ range: '1.0.x' }] }));
  writeRegistry(env, { 'dhpk@dhpk': [projectRecord(env.other, OTHER)] });
  const report = status(env);
  const codes = report.surfaces.claude.diagnostics.map((item) => item.code);
  assert.ok(!codes.includes('VERSION_PIN_MISMATCH'), codes.join(', '));
  assert.deepStrictEqual(report.surfaces.claude.versionPins.flagged, []);
});

// --- status claude duplicate remediation ---

// Remediation for a real Claude duplicate in `dhpk-install status` (#1608): a
// receipt-owned project binding beside an enabled plugin skill gets the
// Claude-targeted project update command; entries dhpk does not own and
// overlapping plugin families get manual remediation that never deletes.

test('status gives an update remediation for a project binding beside an enabled plugin skill', () => {
  const fixture = syncedWhileInactive('update-remediation');
  const report = statusDuplicateRemediation(fixture);
  const claude = report.surfaces.claude;
  assert.strictEqual(claude.state, 'DRIFT');
  const [diagnostic] = duplicateDiagnostics(claude);
  assert.strictEqual(duplicateDiagnostics(claude).length, 1);
  assert.strictEqual(diagnostic.affectedPaths.length, 2);
  assert.match(diagnostic.message, /1 duplicate skill/);
  assert.match(diagnostic.message, /flow-guide/);
  const update = claude.remediation.find((entry) => entry.kind === 'update');
  const preview = claude.remediation.find((entry) => entry.command && entry.command.includes('--preview'));
  assert.ok(update, JSON.stringify(claude.remediation));
  assert.ok(preview, JSON.stringify(claude.remediation));
  assert.ok(preview.command.includes('claude-duplicate-remediation.js'));
  assert.strictEqual(typeof update.command, 'string');
  assert.ok(update.command.includes('claude-duplicate-remediation.js'));
  assert.ok(update.command.includes('--apply'));
  assert.ok(update.command.includes(fixture.project));
  assert.ok(!update.command.includes('--host'), 'the update must keep every Host binding in the receipt');
  assert.match(update.summary, /plugin entry stays/i);
  assert.match(update.summary, /Codex, Cursor and AGY/);
  assert.deepStrictEqual(report.remediation.filter((entry) => entry.command && entry.command.includes('claude-duplicate-remediation.js')).length, 2);
});

test('status gives manual remediation naming both paths for an unmanaged same-name skill beside a plugin skill', () => {
  const fixture = pluginFixture('manual-unmanaged');
  const own = writeSkill(path.join(fixture.project, '.claude', 'skills'), 'flow-guide');
  const claude = statusDuplicateRemediation(fixture).surfaces.claude;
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
  const claude = statusDuplicateRemediation(fixture).surfaces.claude;
  assert.deepStrictEqual(duplicateDiagnostics(claude), []);
  assert.deepStrictEqual(claude.remediation, []);
});

test('status points the update remediation at the recovery steps when the plugin catalog is unreadable', () => {
  const fixture = syncedWhileInactive('catalog-missing');
  fs.rmSync(path.join(fixture.root, 'plugin', 'provenance.json'));
  const update = statusDuplicateRemediation(fixture).surfaces.claude.remediation.find((entry) => entry.kind === 'update');
  assert.ok(update);
  assert.match(update.summary, /CLAUDE_PLUGIN_STATE_UNKNOWN/);
  assert.match(update.summary, /platform-installation\.md/);
  assert.match(update.summary, /0\.69\.0/);
});

test('status gives manual remediation to disable one plugin when two plugin families provide a skill', () => {
  const fixture = pluginFixture('two-plugins');
  const lite = path.join(fixture.root, 'lite-plugin');
  writeSkill(path.join(lite, 'skills'), 'flow-guide');
  writeJsonDuplicateRemediation(path.join(fixture.home, '.claude', 'settings.json'), {
    enabledPlugins: { 'dhpk@dhpk': true, 'dhpk-lite@claude-plugins-official': true },
  });
  writeJsonDuplicateRemediation(path.join(fixture.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [{ scope: 'user', installPath: path.join(fixture.root, 'plugin'), version: '1.0.0' }],
      'dhpk-lite@claude-plugins-official': [{ scope: 'user', installPath: lite, version: '1.0.0' }],
    },
  });
  const claude = statusDuplicateRemediation(fixture).surfaces.claude;
  const manual = claude.remediation.filter((entry) => /more than once|overlapping plugins/.test(entry.summary));
  assert.strictEqual(manual.length, 1, JSON.stringify(claude.remediation));
  assert.strictEqual(manual[0].command, null);
  assert.match(manual[0].summary, /disable/i);
  assert.match(manual[0].summary, /dhpk@dhpk/);
  assert.match(manual[0].summary, /dhpk-lite@claude-plugins-official/);
});

test('status reports version drift, not a duplicate, for one plugin installed at two scopes', () => {
  const fixture = pluginFixture('two-scope');
  const projectPlugin = path.join(fixture.root, 'project-plugin');
  writeSkill(path.join(projectPlugin, 'skills'), 'flow-guide');
  writeJsonDuplicateRemediation(path.join(fixture.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [
        { scope: 'user', installPath: path.join(fixture.root, 'plugin'), version: '1.0.0' },
        { scope: 'project', projectPath: fixture.project, installPath: projectPlugin, version: '2.0.0' },
      ],
    },
  });
  const claude = statusDuplicateRemediation(fixture).surfaces.claude;
  assert.ok(claude.diagnostics.some((diagnostic) => diagnostic.code === 'VERSION_DRIFT'), JSON.stringify(claude.diagnostics));
  assert.deepStrictEqual(duplicateDiagnostics(claude), []);
  assert.ok(!claude.remediation.some((entry) => /disable/i.test(entry.summary)), JSON.stringify(claude.remediation));
});

test('the single-surface claude report carries the same remediation as the aggregated result', () => {
  const fixture = syncedWhileInactive('single-surface');
  const all = statusDuplicateRemediation(fixture);
  const single = statusDuplicateRemediation(fixture, ['claude', 'status']);
  assert.deepStrictEqual(single.surfaces.claude.remediation, all.surfaces.claude.remediation);
  assert.deepStrictEqual(single.remediation, all.surfaces.claude.remediation);
});

// --- status claude text attribution ---

// #1603: `claude plugin list` (plain text) lists project-scope and local-scope
// plugins of every project and carries no projectPath. Status must not attribute
// such an entry to the current project unless an applicable JSON or registry
// record corroborates it.

const ID = 'dhpk-stacks@dhpk';
const OLD_VERSION = '0.0.1';

function registryFor(home, records) {
  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), { version: 2, plugins: { [ID]: records } });
}

function projectRecordTextAttribution(projectPath, version, installPath) {
  return { id: ID, scope: 'project', projectPath, version, installPath, enabled: true };
}

function setupOtherProjectInstall(label) {
  const env = setupClaudeEnv(label);
  const projectA = makeProject(env.root, 'projA');
  const projectB = makeProject(env.root, 'projB');
  const installPath = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk-stacks', OLD_VERSION);
  writeJson(path.join(installPath, '.claude-plugin', 'plugin.json'), { name: 'dhpk-stacks', version: OLD_VERSION });
  const record = projectRecordTextAttribution(projectA, OLD_VERSION, installPath);
  registryFor(env.home, [record]);
  const jsonFile = path.join(env.root, 'claude.json');
  writeJson(jsonFile, [record]);
  const textFile = path.join(env.root, 'claude.txt');
  writeFile(textFile, textListing([{ id: ID, version: OLD_VERSION, readFrom: installPath, scope: 'project' }]));
  return { ...env, projectA, projectB, installPath, record, jsonFile, textFile };
}

function projectDrift(claude) {
  return claude.diagnostics.filter((d) => d.scope === 'project' && /DRIFT|MISMATCH/.test(d.code));
}

test('other project text entry: project B does not report the project scope installed or drifting', () => {
  const fx = setupOtherProjectInstall('1603-other');
  const claude = claudeSurface(runClaudeStatus(['--project-root', fx.projectB], fx), 'project B');
  assert.strictEqual(claude.scopes.project.installed, false, JSON.stringify(claude.scopes.project));
  assert.strictEqual(claude.scopes.project.installedVersion, null);
  assert.deepStrictEqual(projectDrift(claude), []);
  assert.deepStrictEqual(claude.cli.text.entries, [], 'unattributable text entry must not appear as evidence');
  assert.strictEqual(claude.cli.registry.entries.length, 0);
  assert.strictEqual(claude.cli.json.raw.length, 0);
});

test('own project text entry: project A keeps the version and enabled state from its own records', () => {
  const fx = setupOtherProjectInstall('1603-own');
  const claude = claudeSurface(runClaudeStatus(['--project-root', fx.projectA], fx), 'project A');
  assert.strictEqual(claude.scopes.project.installed, true);
  assert.strictEqual(claude.scopes.project.installedVersion, OLD_VERSION);
  assert.strictEqual(claude.scopes.project.enabled, true);
  assert.strictEqual(claude.cli.text.entries.length, 1, 'corroborated text entry stays as evidence');
  assert.ok(claude.diagnostics.some((d) => d.code === 'VERSION_DRIFT' && d.scope === 'project'),
    `source ${SOURCE_VERSION} vs installed ${OLD_VERSION} must still drift for the owning project`);
  assert.ok(!claude.diagnostics.some((d) => d.code === 'CLAUDE_SCOPE_UNATTRIBUTED'));
});

test('project and local text observations without structured evidence explain the attribution gap', () => {
  const fx = setupClaudeEnv('1637-text-only');
  const project = makeProject(fx.root, 'consumer');
  const textFile = path.join(fx.root, 'claude.txt');
  writeFile(textFile, textListing(['project', 'local'].map((scope) => ({ id: ID, version: OLD_VERSION, scope }))));
  const args = ['--project-root', project, '--strict'];
  const result = runClaudeStatus(args, { ...fx, textFile });
  const claude = claudeSurface(result, 'unattributed scopes');
  assert.equal(result.status, 0);
  assert.equal(claude.state, 'ABSENT');
  assert.deepEqual(claude.cli.text.entries, []);
  for (const scope of ['project', 'local']) {
    assert.equal(claude.scopes[scope].installed, false);
    assert.equal(claude.scopes[scope].enabled, null);
    const note = claude.diagnostics.find((item) => item.scope === scope);
    assert.equal(note?.code, 'CLAUDE_SCOPE_UNATTRIBUTED');
    assert.equal(note.severity, 'info');
    assert.match(note.message, /claude plugin list --json.*projectPath/);
  }
  const human = runClaudeStatus(args, { ...fx, textFile, human: true });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /\[CLAUDE_SCOPE_UNATTRIBUTED\].*claude plugin list --json/);
});

test('subdirectory of the owning project still attributes; sibling with a common prefix does not', () => {
  const fx = setupOtherProjectInstall('1603-subdir');
  const sub = path.join(fx.projectA, 'packages', 'app');
  writeFile(path.join(sub, '.keep'), '');
  const inside = claudeSurface(runClaudeStatus(['--project-root', sub], fx), 'subdir');
  assert.strictEqual(inside.scopes.project.installed, true, 'projectPath contains the project root');
  const sibling = makeProject(fx.root, 'projA-other');
  const outside = claudeSurface(runClaudeStatus(['--project-root', sibling], fx), 'sibling');
  assert.strictEqual(outside.scopes.project.installed, false);
  assert.deepStrictEqual(projectDrift(outside), []);
});

test('JSON probe failing and no applicable registry record: a project-scope text entry alone is ignored', () => {
  const fx = setupOtherProjectInstall('1603-jsonfail');
  writeJson(path.join(fx.home, '.claude', 'plugins', 'installed_plugins.json'), { version: 2, plugins: {} });
  const claude = claudeSurface(runClaudeStatus(['--project-root', fx.projectA], { ...fx, jsonExit: 1 }), 'json failure');
  assert.strictEqual(claude.scopes.project.installed, false, JSON.stringify(claude.scopes.project));
  assert.deepStrictEqual(claude.cli.text.entries, []);
});

test('JSON probe failing but an applicable registry record exists: the text entry is corroborated', () => {
  const fx = setupOtherProjectInstall('1603-regcorro');
  const claude = claudeSurface(runClaudeStatus(['--project-root', fx.projectA], { ...fx, jsonExit: 1 }), 'registry corroboration');
  assert.strictEqual(claude.scopes.project.installed, true);
  assert.strictEqual(claude.cli.text.entries.length, 1);
});

test('user-scope text entry still marks the user scope installed', () => {
  const env = setupClaudeEnv('1603-user');
  const project = makeProject(env.root, 'proj');
  const textFile = path.join(env.root, 'claude.txt');
  writeFile(textFile, textListing([{ id: ID, version: SOURCE_VERSION, scope: 'user' }]));
  const claude = claudeSurface(runClaudeStatus(['--project-root', project], { ...env, textFile }), 'user scope');
  assert.strictEqual(claude.scopes.user.installed, true);
  assert.strictEqual(claude.scopes.user.installedVersion, SOURCE_VERSION);
  assert.strictEqual(claude.scopes.project.installed, false);
});

test('two text entries with the same id and scope: only the one pairing uniquely with an applicable record is used', () => {
  const fx = setupOtherProjectInstall('1603-pair');
  const otherPath = path.join(fx.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk-stacks', '9.9.9');
  const ownRecord = projectRecordTextAttribution(fx.projectB, '1.2.3', path.join(fx.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk-stacks', '1.2.3'));
  registryFor(fx.home, [fx.record, ownRecord]);
  writeJson(fx.jsonFile, [fx.record, ownRecord]);
  writeFile(fx.textFile, textListing([
    { id: ID, version: '9.9.9', readFrom: otherPath, scope: 'project', enabled: false },
    { id: ID, version: '1.2.3', readFrom: ownRecord.installPath, scope: 'project' },
  ]));
  const claude = claudeSurface(runClaudeStatus(['--project-root', fx.projectB], fx), 'paired');
  assert.deepStrictEqual(claude.cli.text.entries.map((e) => e.version), ['1.2.3']);
  assert.strictEqual(claude.scopes.project.installedVersion, '1.2.3');
  assert.strictEqual(claude.scopes.project.enabled, true);
});

test('two indistinguishable text entries for one applicable record are ambiguous and ignored', () => {
  const fx = setupOtherProjectInstall('1603-ambiguous');
  writeFile(fx.textFile, textListing([
    { id: ID, version: OLD_VERSION, readFrom: fx.installPath, scope: 'project' },
    { id: ID, version: OLD_VERSION, readFrom: fx.installPath, scope: 'project', enabled: false },
  ]));
  const claude = claudeSurface(runClaudeStatus(['--project-root', fx.projectA], fx), 'ambiguous');
  assert.deepStrictEqual(claude.cli.text.entries, []);
  assert.strictEqual(claude.scopes.project.installed, true, 'the JSON and registry records still install the scope');
  assert.strictEqual(claude.scopes.project.enabled, true, 'enabled state comes from the JSON record, not an ambiguous text entry');
});

// --- claude version drift ---

const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const VERSION_DRIFT_SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function writeJsonVersionDrift(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function inspectClaude({ registryVersion, cliVersion, folderVersion, broken, failed }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-claude-version-'));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const installPath = path.join(home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', registryVersion || 'none');
  const folderPath = folderVersion === undefined ? null : path.join(root, 'dist', 'plugin');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  if (folderPath) fs.mkdirSync(folderPath, { recursive: true });

  if (registryVersion !== null) {
    writeJsonVersionDrift(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: { 'dhpk@dhpk': [{ scope: 'user', version: registryVersion, installPath }] },
    });
  }
  const cliRecord = { id: 'dhpk@dhpk', scope: 'user', version: cliVersion, installPath };
  if (folderPath) {
    cliRecord.readFromFolder = folderPath;
    cliRecord.folderVersion = folderVersion;
  }
  if (broken) fs.writeFileSync(path.join(home, '.claude/plugins/installed_plugins.json'), '{');
  const payload = JSON.stringify({ plugins: registryVersion === null || cliVersion === undefined ? [] : [cliRecord] });
  const listing = folderPath ? `dhpk@dhpk\nVersion: ${folderVersion}\nRead from: ${folderPath}\nScope: user` : '';
  const fakeClaude = path.join(bin, 'claude');
  fs.writeFileSync(fakeClaude, `#!/bin/sh
if [ "$3" = "--json" ]; then
  ${failed ? 'exit 1' : 'echo "$JSON_LIST"'}
else
  echo "$TEXT_LIST"
fi
`);
  fs.chmodSync(fakeClaude, 0o755);

  try {
    const result = spawnSync(process.execPath, [CLI, 'claude', 'status', '--project-root', project, '--json'], {
      cwd: project,
      encoding: 'utf8',
      timeout: 10000,
      env: { JSON_LIST: payload, TEXT_LIST: listing, HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
    assert.strictEqual(result.error, undefined, result.stderr);
    assert.strictEqual(result.status, 0, `${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('statusClaudeVersionDrift_ReportsSourcesAndClassifiesFolderCurrentAsRegistryBehind', () => {
  const report = inspectClaude({ registryVersion: '0.102.0', cliVersion: '0.102.0', folderVersion: VERSION_DRIFT_SOURCE_VERSION });
  const diagnostic = report.diagnostics.find(({ code }) => code === 'VERSION_DRIFT');
  assert.ok(diagnostic, JSON.stringify(report.diagnostics));
  const verify = consumerVerifyReport(report, { upgradePlan: true });
  assert.strictEqual(verify.exitCode, 0, JSON.stringify(verify.classified));
  assert.strictEqual(verify.structural.verdict, 'CURRENT');
  assert.deepStrictEqual(verify.structural.reasonCodes, []);
  assert.strictEqual(verify.classified.pendingConsumerActions.length, 1);
  assert.strictEqual(verify.classified.pendingConsumerActions[0].actionOwner, 'consumer');
  assert.match(formatConsumerVerifyReport(verify), /pendingConsumerActions [(]1[)]:[\s\S]*marketplace update dhpk/);
  assert.ok(verify.upgradePlan.steps.some(step => step.hostSide));
  assert.ok(diagnostic.message.includes(`source ${VERSION_DRIFT_SOURCE_VERSION}`));
  assert.strictEqual(diagnostic.driftKind, 'REGISTRY_BEHIND_FOLDER');
  assert.deepStrictEqual(diagnostic.versionSources, [
    { source: 'registry', version: '0.102.0', path: diagnostic.versionSources[0].path },
    { source: 'CLI install path', version: '0.102.0', path: diagnostic.versionSources[1].path },
    { source: 'folder', version: VERSION_DRIFT_SOURCE_VERSION, path: diagnostic.versionSources[2].path },
  ]);
  for (const { version, path: sourcePath } of diagnostic.versionSources) {
    assert.ok(diagnostic.message.includes(version));
    assert.ok(diagnostic.message.includes(sourcePath));
  }
});

test('statusClaudeVersionDrift_ReportsStaleCacheWithoutFolderEvidence', () => {
  const report = inspectClaude({ registryVersion: '0.102.0', cliVersion: '0.102.0' });
  const diagnostic = report.diagnostics.find(({ code }) => code === 'VERSION_DRIFT');
  assert.ok(diagnostic, JSON.stringify(report.diagnostics));
  assert.ok(diagnostic.message.includes(`source ${VERSION_DRIFT_SOURCE_VERSION}`));
  assert.strictEqual(diagnostic.driftKind, 'STALE_CACHE');
  const verify = consumerVerifyReport(report);
  assert.strictEqual(verify.exitCode, 1);
  assert.strictEqual(verify.classified.upgradeRequired[0].actionOwner, 'consumer');
});

test('statusClaudeVersionDrift_ReportsStaleCacheWhenFolderIsBehindSource', () => {
  const report = inspectClaude({ registryVersion: '0.102.0', cliVersion: '0.102.0', folderVersion: '0.102.0' });
  const diagnostic = report.diagnostics.find(({ code }) => code === 'VERSION_DRIFT');
  assert.ok(diagnostic, JSON.stringify(report.diagnostics));
  assert.strictEqual(diagnostic.driftKind, 'STALE_CACHE');
  const verify = consumerVerifyReport(report);
  assert.strictEqual(verify.exitCode, 1);
  assert.strictEqual(verify.classified.upgradeRequired[0].actionOwner, 'consumer');
});

test('statusClaudeVersionDrift_NonStringVersionDoesNotClaimRegistryBehindFolder', () => {
  const report = inspectClaude({ registryVersion: '0.102.0', cliVersion: 102, folderVersion: VERSION_DRIFT_SOURCE_VERSION });
  const diagnostic = report.diagnostics.find(({ code }) => code === 'VERSION_DRIFT');
  assert.ok(diagnostic, JSON.stringify(report.diagnostics));
  assert.strictEqual(diagnostic.driftKind, 'STALE_CACHE');
  const verify = consumerVerifyReport(report);
  assert.strictEqual(verify.exitCode, 1);
  assert.strictEqual(verify.classified.upgradeRequired[0].actionOwner, 'consumer');
  assert.strictEqual(diagnostic.versionSources.find(({ source }) => source === 'CLI install path').version, null);
});

test('absence, invalid registry and failed JSON probe retain their severity', () => {
  assert.strictEqual(inspectClaude({ registryVersion: null }).surfaces.claude.state, 'ABSENT');
  const invalid = inspectClaude({ registryVersion: '0.102.0', broken: true });
  assert.ok(invalid.diagnostics.some(d => d.code === 'INVALID_CLAUDE_REGISTRY' && d.message.includes('JSON')));
  const failed = inspectClaude({ registryVersion: '0.102.0', failed: true });
  assert.ok(failed.diagnostics.some(d => d.code === 'CLAUDE_JSON_PROBE_FAILED'));
  assert.ok(failed.diagnostics.some(d => d.driftKind === 'STALE_CACHE'));
  assert.strictEqual(consumerVerifyReport(failed).exitCode, 2);
});

for (const [name, versions] of [
  ['registry alone', { registryVersion: '99.0.0' }],
  ['loaded folder', { registryVersion: VERSION_DRIFT_SOURCE_VERSION, cliVersion: VERSION_DRIFT_SOURCE_VERSION, folderVersion: '99.0.0' }],
]) {
  test(`newer Claude version from ${name} requires updating the checkout`, () => {
    const status = inspectClaude(versions);
    const verify = consumerVerifyReport(status, { upgradePlan: true });
    assert.strictEqual(verify.exitCode, 1);
    const finding = verify.classified.upgradeRequired.find(item => item.code === 'VERSION_DRIFT');
    assert.strictEqual(finding.driftKind, 'NEWER_THAN_SOURCE');
    assert.strictEqual(finding.severity, 'drift');
    assert.strictEqual(finding.actionOwner, 'consumer');
    assert.ok(finding.message.includes(`source ${VERSION_DRIFT_SOURCE_VERSION}`));
    assert.match(finding.message, /update the dhpk source checkout/i);
    assert.doesNotMatch(finding.message, /disagrees across sources/);
    assert.match(finding.remediation[0].summary, /update the dhpk source checkout/i);
    assert.doesNotMatch(JSON.stringify([finding, verify.upgradePlan]), /marketplace update/);
  });
}

// --- status legacy links ---

// Legacy-link classification by path shape (#1606) in `dhpk-install status`.

const LEGACY_LINKS_SOURCE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function setupLegacyLinks(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-status-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, project, home, codexHome: path.join(home, '.codex') };
}

function runCli(cli, args, { home, codexHome, cwd = ROOT }) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      HOME: home,
      CODEX_HOME: codexHome,
      PATH: NODE_BASH_ONLY_PATH,
      XDG_STATE_HOME: path.join(path.dirname(home), 'xdg-state'),
    },
  });
}

function statusReport(surface, env, { cli = CLI, extra = [] } = {}) {
  const res = runCli(cli, [surface, 'status', '--project-root', env.project, '--offline', '--json', ...extra], env);
  assert.ok(res.stdout, `${surface} status produced no stdout: ${res.stderr}`);
  return { exit: res.status, report: JSON.parse(res.stdout).surfaces[surface] };
}

function legacyDiagnostics(report) {
  return report.diagnostics.filter((d) => d.code === 'LEGACY_MIGRATED_LINK');
}

// Link `.claude/skills/<name>` at `target` (created as a directory) and return the legacy diagnostics.
function legacyDiagnosticsForTarget(label, targetFor) {
  const env = setupLegacyLinks(label);
  const target = targetFor(env);
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.join(env.project, '.claude', 'skills'), { recursive: true });
  fs.symlinkSync(target, path.join(env.project, '.claude', 'skills', 'probe'));
  return legacyDiagnostics(statusReport('claude', env).report);
}

for (const [label, targetFor] of [
  ['marketplace-checkout', (env) => path.join(env.home, '.claude', 'plugins', 'marketplaces', 'dhpk', 'cursor', 'agents')],
  ['plugin-cache', (env) => path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', LEGACY_LINKS_SOURCE_VERSION, 'skills', 'flow-guide')],
  ['user-agents-plugin-root', (env) => path.join(env.home, '.agents', 'plugins', 'dhpk-agent')],
  ['checkout-portable-core', (env) => path.join(env.root, 'checkout', 'dist', 'plugin', 'skills')],
  ['agy-config-canonical', (env) => path.join(env.home, '.gemini', 'config', 'plugins', 'dhpk')],
  ['cursor-local-plugin', (env) => path.join(env.home, '.cursor', 'plugins', 'local', 'dhpk-agent')],
]) {
  test(`legacy classifier: ${label} target is not a LEGACY_MIGRATED_LINK`, () => {
    const found = legacyDiagnosticsForTarget(label, targetFor);
    assert.deepStrictEqual(found, [], `unexpected legacy diagnostics: ${JSON.stringify(found)}`);
  });
}

for (const [label, targetFor, reason] of [
  ['plugins/dhpk', (env) => path.join(env.root, 'checkout', 'plugins', 'dhpk', 'skills'), 'retired-codex-package-target'],
  ['plugins/dhpk-agent', (env) => path.join(env.root, 'checkout', 'plugins', 'dhpk-agent'), 'legacy-plugins-target'],
  ['plugins/dhpk-agy', (env) => path.join(env.root, 'checkout', 'plugins', 'dhpk-agy'), 'legacy-plugins-target'],
  ['plugins/dhpk-cursor', (env) => path.join(env.root, 'checkout', 'plugins', 'dhpk-cursor', 'skills'), 'legacy-plugins-target'],
  ['generated', (env) => path.join(env.root, 'checkout', 'generated', 'skills', 'flow-guide'), 'legacy-generated-target'],
  ['agy-antigravity-cli', (env) => path.join(env.home, '.gemini', 'antigravity-cli', 'plugins', 'dhpk'), 'legacy-agy-config-target'],
]) {
  test(`legacy classifier: retired ${label} target stays LEGACY_MIGRATED_LINK`, () => {
    const found = legacyDiagnosticsForTarget(`retired-${reason}`, targetFor);
    assert.strictEqual(found.length, 1, `expected one legacy diagnostic: ${JSON.stringify(found)}`);
    assert.ok(found[0].message.includes(`(${reason})`), found[0].message);
  });
}

for (const [label, segments, legacy] of [
  ['retired directory', ['checkout', 'plugins', 'dhpk'], true],
  ['retired symlink target', ['checkout', 'plugins', 'dhpk'], true],
  ['Portable Core', ['checkout', 'dist', 'plugin'], false],
  ['Claude plugin directory', ['home', '.claude', 'plugins', 'dhpk'], false],
  ['user agent plugin directory', ['home', '.agents', 'plugins', 'dhpk-agent'], false],
]) {
  test(`codex-native status classifies the ${label} binding`, () => {
    const env = setupLegacyLinks('codex-native-binding');
    const target = path.join(env.root, ...segments);
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(path.join(env.codexHome, 'plugins'), { recursive: true });
    const installPath = label === 'retired symlink target' ? path.join(env.codexHome, 'plugin-link') : target;
    if (installPath !== target) fs.symlinkSync(target, installPath);
    fs.writeFileSync(path.join(env.codexHome, 'plugins', 'installed_plugins.json'), JSON.stringify({
      installed: [{ pluginId: 'dhpk@dhpk', installPath, version: LEGACY_LINKS_SOURCE_VERSION }],
    }));

    const { report } = statusReport('codex-native', env);
    assert.strictEqual(legacyDiagnostics(report).length, legacy ? 1 : 0);
    assert.strictEqual(report.state, legacy ? 'DRIFT' : 'CURRENT');
    assert.strictEqual(report.remediation.some((entry) => /reinstall.*dist\/plugin/i.test(entry.summary)), legacy);
  });
}

test('agent-plugin status reads the documented ~/.cursor/plugins/local link into a marketplace checkout as retired', () => {
  const env = setupLegacyLinks('agent-plugin-link');
  const onDemand = path.join(env.home, '.claude', 'plugins', 'marketplaces', 'dhpk', 'dist', 'on-demand', 'dhpk-agent');
  fs.mkdirSync(onDemand, { recursive: true });
  fs.writeFileSync(path.join(onDemand, 'plugin.json'), `${JSON.stringify({ name: 'dhpk-agent', version: LEGACY_LINKS_SOURCE_VERSION })}\n`);
  const localDir = path.join(env.home, '.cursor', 'plugins', 'local');
  fs.mkdirSync(localDir, { recursive: true });
  fs.symlinkSync(onDemand, path.join(localDir, 'dhpk-agent'));

  const { report } = statusReport('agent-plugin', env);
  assert.deepStrictEqual(report.diagnostics.map((d) => d.code), ['RETIRED_ROUTE']);
  assert.strictEqual(report.state, 'DRIFT');
});

run('dhpk-install-status-claude');
