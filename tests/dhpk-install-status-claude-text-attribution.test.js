'use strict';

// #1603: `claude plugin list` (plain text) lists project-scope and local-scope
// plugins of every project and carries no projectPath. Status must not attribute
// such an entry to the current project unless an applicable JSON or registry
// record corroborates it.

const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const {
  SOURCE_VERSION, writeFile, writeJson, setupClaudeEnv, makeProject, textListing, runClaudeStatus, claudeSurface,
} = require('./_lib/claude-status-fixtures');

const ID = 'dhpk-stacks@dhpk';
const OLD_VERSION = '0.0.1';

function registryFor(home, records) {
  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), { version: 2, plugins: { [ID]: records } });
}

function projectRecord(projectPath, version, installPath) {
  return { id: ID, scope: 'project', projectPath, version, installPath, enabled: true };
}

function setupOtherProjectInstall(label) {
  const env = setupClaudeEnv(label);
  const projectA = makeProject(env.root, 'projA');
  const projectB = makeProject(env.root, 'projB');
  const installPath = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk-stacks', OLD_VERSION);
  writeJson(path.join(installPath, '.claude-plugin', 'plugin.json'), { name: 'dhpk-stacks', version: OLD_VERSION });
  const record = projectRecord(projectA, OLD_VERSION, installPath);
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
  const ownRecord = projectRecord(fx.projectB, '1.2.3', path.join(fx.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk-stacks', '1.2.3'));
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

run('dhpk-install-status-claude-text-attribution');
