'use strict';

// Claude baseline roots and physical-path merging (#1610, #1604). The baseline
// counts only entries Claude Code loads: user and project Claude skill
// directories plus enabled plugin skill roots. Shared projection trees count
// only through a Claude Host Binding link. All fixtures are disposable trees.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');

const REPO = path.join(__dirname, '..');
const CLI = path.join(REPO, 'scripts', 'ci', 'check-duplicate-discovery.js');
const GEN = path.join(REPO, 'scripts', 'ci', 'gen-agents-skills.js');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeSkill(parent, name) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `# ${name}\n`);
  return dir;
}

function link(target, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(target, file);
}

function newTree(label) {
  const root = makeTempDir(`dhpk-dup-claude-${label}-`);
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, project, home };
}

function enablePlugin({ home, root }, names) {
  const plugin = path.join(root, 'plugin');
  for (const name of names) writeSkill(path.join(plugin, 'skills'), name);
  writeJson(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'dhpk@dhpk': true } });
  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { 'dhpk@dhpk': [{ scope: 'user', installPath: plugin, version: '1.0.0' }] },
  });
  return plugin;
}

function receipt(project, names) {
  writeJson(path.join(project, '.agents', 'skills', '.dhpk-projection.json'), {
    entries: names.map((name) => ({ name, stableId: name })),
  });
}

function baseline({ project, home }) {
  const result = spawnSync(process.execPath, [
    CLI, '--host', 'claude', '--offline', '--project-root', project, '--home', home,
  ], { encoding: 'utf8', env: { ...process.env, HOME: home }, timeout: 20000 });
  assert.strictEqual(result.error, undefined, result.stderr);
  return JSON.parse(result.stdout).hosts.claude.baseline;
}

function sources(group) {
  return group.entries.map((entry) => entry.discoverySource).sort();
}

test('claude baseline ignores an unbound shared projection entry beside an enabled plugin skill', () => {
  const tree = newTree('shared');
  writeSkill(path.join(tree.project, '.agents', 'skills'), 'flow-guide');
  receipt(tree.project, ['flow-guide']);
  enablePlugin(tree, ['flow-guide']);
  const report = baseline(tree);
  assert.strictEqual(report.verdict, 'PASS', JSON.stringify(report.duplicates));
  assert.deepStrictEqual(report.duplicates, []);
});

test('claude baseline ignores an unbound sibling-artifact skill beside an enabled plugin skill', () => {
  const tree = newTree('sibling');
  writeSkill(path.join(tree.project, '.agents', 'claude-skills'), 'flow-guide');
  enablePlugin(tree, ['flow-guide']);
  assert.strictEqual(baseline(tree).verdict, 'PASS');
});

test('claude baseline counts a user-level shared skill only through a user Claude skill link', () => {
  const tree = newTree('user-shared');
  writeSkill(path.join(tree.home, '.agents', 'skills'), 'flow-guide');
  enablePlugin(tree, ['code-trace']);
  assert.strictEqual(baseline(tree).verdict, 'PASS');

  enablePlugin(tree, ['flow-guide']);
  link('../../.agents/skills/flow-guide', path.join(tree.home, '.claude', 'skills', 'flow-guide'));
  const report = baseline(tree);
  assert.strictEqual(report.duplicates.length, 1);
  const [group] = report.duplicates;
  assert.deepStrictEqual(sources(group), ['claude-user-skills', 'plugin']);
  assert.strictEqual(group.entries.find((entry) => entry.discoverySource === 'claude-user-skills').path,
    path.join(tree.home, '.claude', 'skills', 'flow-guide'));
});

test('claude baseline reports a project Host Binding once as receipt-owned and keeps the plugin pair a duplicate', () => {
  const tree = newTree('binding');
  writeSkill(path.join(tree.project, '.agents', 'skills'), 'flow-guide');
  receipt(tree.project, ['flow-guide']);
  link('../../.agents/skills/flow-guide', path.join(tree.project, '.claude', 'skills', 'flow-guide'));
  assert.strictEqual(baseline(tree).verdict, 'PASS');

  enablePlugin(tree, ['flow-guide']);
  const report = baseline(tree);
  assert.strictEqual(report.verdict, 'DUPLICATE');
  const [group] = report.duplicates;
  assert.deepStrictEqual(sources(group), ['claude-project-skills', 'plugin']);
  const binding = group.entries.find((entry) => entry.discoverySource === 'claude-project-skills');
  assert.strictEqual(binding.ownershipClass, 'receipt-owned');
  assert.strictEqual(binding.path, path.join(tree.project, '.claude', 'skills', 'flow-guide'));
});

test('claude baseline keeps a bare real project skill plus an enabled plugin skill a duplicate', () => {
  const tree = newTree('bare');
  writeSkill(path.join(tree.project, '.claude', 'skills'), 'flow-guide');
  enablePlugin(tree, ['flow-guide']);
  const report = baseline(tree);
  assert.strictEqual(report.verdict, 'DUPLICATE');
  assert.deepStrictEqual(sources(report.duplicates[0]), ['claude-project-skills', 'plugin']);
});

// Project update fixture: a fake claude CLI reports the plugin state the
// Claude-targeted project update reads (ADR-0039).
function pluginFixture(label) {
  const tree = newTree(label);
  const plugin = path.join(tree.root, 'plugin');
  const bin = path.join(tree.root, 'bin');
  const body = Buffer.from('---\nname: flow-guide\ndescription: fixture\n---\n');
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(plugin, 'skills', 'flow-guide'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  writeJson(path.join(plugin, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: '1.0.0' });
  fs.writeFileSync(path.join(plugin, 'skills', 'flow-guide', 'SKILL.md'), body);
  writeJson(path.join(plugin, 'provenance.json'), {
    schema: 'dhpk.claude-marketplace-catalog.v1',
    selectionDigest: 'f',
    publicEntryIds: ['flow-guide'],
    hostOnlyIds: [],
    files: [{
      skillId: 'flow-guide',
      ownerId: 'flow-guide',
      sourcePath: 'skills/flow-guide/SKILL.md',
      destination: 'skills/flow-guide/SKILL.md',
      kind: 'entry',
      sha256: crypto.createHash('sha256').update(body).digest('hex'),
    }],
  });
  const payload = path.join(tree.root, 'payload.json');
  writeJson(payload, [{ id: 'dhpk@dhpk', version: '1.0.0', scope: 'user', enabled: true, installPath: plugin }]);
  fs.writeFileSync(path.join(bin, 'claude'),
    `#!${process.execPath}\nprocess.stdout.write(require('fs').readFileSync(process.env.FAKE_PAYLOAD,'utf8'));\n`,
    { mode: 0o755 });
  writeJson(path.join(tree.home, '.claude', 'settings.json'), { enabledPlugins: { 'dhpk@dhpk': true } });
  writeJson(path.join(tree.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { 'dhpk@dhpk': [{ scope: 'user', installPath: plugin, version: '1.0.0' }] },
  });
  const env = { ...process.env, HOME: tree.home, PATH: `${bin}:${process.env.PATH}`, FAKE_PAYLOAD: payload };
  delete env.DHPK_CLAUDE_PLUGIN_STATE;
  return { ...tree, env };
}

function generate(fixture, extra) {
  const result = spawnSync(process.execPath, [
    GEN, '--source-root', REPO, '--project-root', fixture.project, '--profile', 'portable-core', ...extra,
  ], { cwd: REPO, encoding: 'utf8', env: fixture.env, timeout: 60000 });
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('claude baseline is clean after the project update withdraws the binding for an enabled plugin', () => {
  const fixture = pluginFixture('update-enabled');
  generate(fixture, ['--claude-plugin-state', 'inactive']);
  generate(fixture, ['--update']);
  assert.strictEqual(fs.existsSync(path.join(fixture.project, '.claude', 'skills', 'flow-guide')), false);
  const report = baseline(fixture);
  assert.strictEqual(report.verdict, 'PASS', JSON.stringify(report.duplicates.map((d) => [d.skillIdentity, sources(d)])));
});

test('claude baseline reports exactly the binding and plugin entry when the project was synced while the plugin was inactive', () => {
  const fixture = pluginFixture('update-inactive');
  generate(fixture, ['--claude-plugin-state', 'inactive']);
  const report = baseline(fixture);
  assert.strictEqual(report.verdict, 'DUPLICATE');
  assert.deepStrictEqual(report.duplicates.map((d) => d.skillIdentity), ['flow-guide']);
  assert.deepStrictEqual(sources(report.duplicates[0]), ['claude-project-skills', 'plugin']);
});

run('duplicate-discovery-claude-baseline');
