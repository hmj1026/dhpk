'use strict';

// Ownership classes for Duplicate Discovery (#1619). A same-name collision is
// dhpk drift only when it involves a dhpk capability: the Skill Identity is in
// the dhpk inventory, or an entry is plugin-owned, receipt-owned or an
// unmanaged copy of an inventory skill. Collisions between third-party or
// Codex system entries are reported in `foreignCollisions` and change no
// verdict, diagnostic, surface state or exit code. All fixtures are disposable.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { writeJson, writeSkill, newTree } = require('./_lib/claude-plugin-fixture');
const {
  createDuplicateDiscoveryReport, reportExitCode,
} = require('../scripts/lib/host-observation');

const REPO = path.join(__dirname, '..');
const INSTALL_CLI = path.join(REPO, 'scripts', 'dhpk-install.js');
const DISCOVERY_CLI = path.join(REPO, 'scripts', 'ci', 'check-duplicate-discovery.js');

function codexLayout(label) {
  const tree = newTree(label);
  const codexHome = path.join(tree.home, '.codex');
  return { ...tree, codexHome, userAgents: path.join(tree.home, '.agents', 'skills'), projectAgents: path.join(tree.project, '.agents', 'skills') };
}

function codexProbe(skills) {
  const roots = [...new Set(skills.map((skill) => skill.root))];
  const lines = ['<skills_instructions>', '### Skill roots'];
  roots.forEach((root, index) => lines.push(`- \`r${index}\` = \`${root}\``));
  lines.push('### Available skills');
  for (const skill of skills) lines.push(`- ${skill.name}: demo (file: r${roots.indexOf(skill.root)}/${skill.name}/SKILL.md)`);
  lines.push('</skills_instructions>');
  return {
    command: 'codex', args: ['debug', 'prompt-input'], exitCode: 0, signal: null, timedOut: false, durationMs: 1,
    stdoutTail: '', stderrTail: '', errorCode: null, outputLimited: false,
    stdout: JSON.stringify([{ content: [{ type: 'input_text', text: lines.join('\n') }] }]),
  };
}

function report(layout, { host = 'codex', inventory = [], probes = {}, offline = true } = {}) {
  return createDuplicateDiscoveryReport({
    projectRoot: layout.project,
    home: layout.home,
    codexHome: layout.codexHome,
    hosts: [host],
    offline,
    inventoryNames: new Set(inventory),
    probes,
  });
}

function enableCodexPlugin(layout, names) {
  const pluginRoot = path.join(layout.root, 'codex-plugin');
  for (const name of names) writeSkill(path.join(pluginRoot, 'skills'), name);
  writeJson(path.join(layout.codexHome, 'plugins', 'installed_plugins.json'), {
    installed: [{ pluginId: 'dhpk@dhpk', enabled: true, installPath: pluginRoot }],
  });
  return pluginRoot;
}

test('baseline: two third-party entries of one name are a foreign collision and the verdict stays PASS', () => {
  const layout = codexLayout('foreign-baseline');
  const user = writeSkill(layout.userAgents, 'vendor-skill');
  const project = writeSkill(layout.projectAgents, 'vendor-skill');
  fs.writeFileSync(path.join(project, 'SKILL.md'), '# different content\n');
  const result = report(layout);
  const { baseline } = result.hosts.codex;
  assert.strictEqual(baseline.verdict, 'PASS');
  assert.deepStrictEqual(baseline.duplicates, []);
  assert.strictEqual(baseline.foreignCollisions.length, 1, JSON.stringify(baseline));
  const [group] = baseline.foreignCollisions;
  assert.strictEqual(group.skillIdentity, 'vendor-skill');
  assert.strictEqual(group.managedByDhpk, false);
  assert.match(group.guidance, /does not manage/);
  assert.match(group.guidance, /remove or rename/);
  assert.deepStrictEqual(group.entries.map((entry) => [entry.path, entry.ownershipClass, entry.scope]).sort(), [
    [project, 'third-party', 'project'],
    [user, 'third-party', 'user'],
  ].sort());
  assert.strictEqual(reportExitCode(result), 0);
});

test('baseline: a dhpk inventory skill in the plugin and the project projection stays a drift duplicate', () => {
  const layout = codexLayout('dhpk-baseline');
  const pluginRoot = enableCodexPlugin(layout, ['change-verdict']);
  writeSkill(layout.projectAgents, 'change-verdict');
  const result = report(layout, { inventory: ['change-verdict'] });
  const { baseline } = result.hosts.codex;
  assert.strictEqual(baseline.verdict, 'DUPLICATE');
  assert.strictEqual(baseline.duplicates.length, 1);
  assert.deepStrictEqual(baseline.foreignCollisions, []);
  assert.ok(baseline.duplicates[0].entries.some((entry) => entry.ownershipClass === 'plugin' && entry.path === path.join(pluginRoot, 'skills', 'change-verdict')));
  assert.strictEqual(reportExitCode(result), 1);
});

test('baseline: two copies of an inventory skill name are dhpk-relevant even with no receipt or plugin', () => {
  const layout = codexLayout('inventory-name');
  writeSkill(layout.userAgents, 'change-verdict');
  writeSkill(layout.projectAgents, 'change-verdict');
  const { baseline } = report(layout, { inventory: ['change-verdict'] }).hosts.codex;
  assert.strictEqual(baseline.verdict, 'DUPLICATE');
  assert.deepStrictEqual(baseline.foreignCollisions, []);
});

test('baseline: a receipt-owned entry beside a third-party-looking name makes the group dhpk-relevant', () => {
  const layout = codexLayout('receipt');
  writeSkill(layout.userAgents, 'old-public-name');
  writeSkill(layout.projectAgents, 'old-public-name');
  writeJson(path.join(layout.project, '.agents', '.dhpk-installed.json'), { entries: [{ name: 'old-public-name', stableId: 'old-public-name' }] });
  const { baseline } = report(layout).hosts.codex;
  assert.strictEqual(baseline.verdict, 'DUPLICATE');
  assert.deepStrictEqual(baseline.duplicates[0].entries.map((entry) => entry.ownershipClass).sort(), ['receipt-owned', 'third-party']);
});

test('baseline: Claude third-party collisions use the same classification', () => {
  const layout = codexLayout('claude-foreign');
  writeSkill(path.join(layout.home, '.claude', 'skills'), 'vendor-skill');
  writeSkill(path.join(layout.project, '.claude', 'skills'), 'vendor-skill');
  const { baseline } = report(layout, { host: 'claude' }).hosts.claude;
  assert.strictEqual(baseline.verdict, 'PASS');
  assert.strictEqual(baseline.foreignCollisions.length, 1);
});

test('live: a Codex system skill and an unrelated user skill of one name are informational with host-system ownership', () => {
  const layout = codexLayout('live-system');
  const systemRoot = path.join(layout.codexHome, 'skills', '.system');
  const system = writeSkill(systemRoot, 'skill-creator');
  const user = writeSkill(layout.userAgents, 'skill-creator');
  const result = report(layout, {
    offline: false,
    probes: { codex: codexProbe([{ name: 'skill-creator', root: systemRoot }, { name: 'skill-creator', root: layout.userAgents }]) },
  });
  const { live, baseline } = result.hosts.codex;
  assert.strictEqual(baseline.verdict, 'PASS');
  assert.strictEqual(live.verdict, 'PASS', JSON.stringify(live));
  assert.deepStrictEqual(live.duplicates, []);
  assert.strictEqual(live.foreignCollisions.length, 1);
  const byPath = Object.fromEntries(live.foreignCollisions[0].entries.map((entry) => [entry.path, entry]));
  assert.strictEqual(byPath[system].ownershipClass, 'host-system');
  assert.strictEqual(byPath[user].ownershipClass, 'third-party');
  assert.strictEqual(byPath[user].scope, 'user');
  assert.strictEqual(live.foreignCollisions[0].managedByDhpk, false);
  assert.strictEqual(reportExitCode(result), 0);
});

test('live: entries that match no baseline path stay unclassified and the group is informational', () => {
  const layout = codexLayout('live-unclassified');
  const left = path.join(layout.root, 'live-a');
  const right = path.join(layout.root, 'live-b');
  const { live } = report(layout, {
    offline: false,
    probes: { codex: codexProbe([{ name: 'vendor-skill', root: left }, { name: 'vendor-skill', root: right }]) },
  }).hosts.codex;
  assert.strictEqual(live.verdict, 'PASS');
  assert.deepStrictEqual(live.foreignCollisions[0].entries.map((entry) => entry.ownershipClass), [null, null]);
});

test('live: a group with an entry that matches a plugin-owned baseline path is a drift duplicate', () => {
  const layout = codexLayout('live-plugin');
  const pluginRoot = enableCodexPlugin(layout, ['vendor-skill']);
  const user = writeSkill(layout.userAgents, 'vendor-skill');
  const result = report(layout, {
    offline: false,
    probes: { codex: codexProbe([{ name: 'vendor-skill', root: path.join(pluginRoot, 'skills') }, { name: 'vendor-skill', root: layout.userAgents }]) },
  });
  const { live } = result.hosts.codex;
  assert.strictEqual(live.verdict, 'DUPLICATE');
  assert.deepStrictEqual(live.foreignCollisions, []);
  const byPath = Object.fromEntries(live.duplicates[0].entries.map((entry) => [entry.path, entry]));
  assert.strictEqual(byPath[path.join(pluginRoot, 'skills', 'vendor-skill')].ownershipClass, 'plugin');
  assert.strictEqual(byPath[path.join(pluginRoot, 'skills', 'vendor-skill')].pluginId, 'dhpk@dhpk');
  assert.strictEqual(byPath[user].ownershipClass, 'third-party');
  assert.strictEqual(reportExitCode(result), 1);
});

test('live: a group with a receipt-owned baseline entry is a drift duplicate', () => {
  const layout = codexLayout('live-receipt');
  const project = writeSkill(layout.projectAgents, 'old-public-name');
  const user = writeSkill(layout.userAgents, 'old-public-name');
  writeJson(path.join(layout.project, '.agents', '.dhpk-installed.json'), { entries: [{ name: 'old-public-name', stableId: 'old-public-name' }] });
  const { live } = report(layout, {
    offline: false,
    probes: { codex: codexProbe([{ name: 'old-public-name', root: layout.projectAgents }, { name: 'old-public-name', root: layout.userAgents }]) },
  }).hosts.codex;
  assert.strictEqual(live.verdict, 'DUPLICATE');
  const byPath = Object.fromEntries(live.duplicates[0].entries.map((entry) => [entry.path, entry.ownershipClass]));
  assert.strictEqual(byPath[project], 'receipt-owned');
  assert.strictEqual(byPath[user], 'third-party');
});

test('live: unclassified entries of an inventory skill name stay a drift duplicate', () => {
  const layout = codexLayout('live-inventory');
  const left = path.join(layout.root, 'live-a');
  const right = path.join(layout.root, 'live-b');
  const { live } = report(layout, {
    inventory: ['flow-guide'],
    offline: false,
    probes: { codex: codexProbe([{ name: 'flow-guide', root: left }, { name: 'flow-guide', root: right }]) },
  }).hosts.codex;
  assert.strictEqual(live.verdict, 'DUPLICATE');
  assert.deepStrictEqual(live.foreignCollisions, []);
});

function runStatus(layout, args) {
  const env = { ...process.env, HOME: layout.home, PATH: NODE_BASH_ONLY_PATH };
  delete env.CODEX_HOME;
  const result = spawnSync(process.execPath, [
    INSTALL_CLI, 'status', '--all', ...args, '--project-root', layout.project, '--offline', '--json',
  ], { cwd: REPO, encoding: 'utf8', env, timeout: 60000 });
  assert.strictEqual(result.error, undefined, result.stderr);
  return { exitCode: result.status, json: JSON.parse(result.stdout) };
}

function duplicateDiagnostics(json) {
  return Object.values(json.surfaces).flatMap((surface) => surface.diagnostics || [])
    .filter((diagnostic) => diagnostic.code === 'DUPLICATE_DISCOVERY');
}

test('status --strict: a third-party collision adds no diagnostic, keeps the surface state and the exit code', () => {
  const layout = codexLayout('status-foreign');
  const control = runStatus(layout, ['--strict']);
  writeSkill(layout.userAgents, 'vendor-skill');
  writeSkill(layout.projectAgents, 'vendor-skill');
  writeSkill(path.join(layout.home, '.claude', 'skills'), 'other-vendor');
  writeSkill(path.join(layout.project, '.claude', 'skills'), 'other-vendor');
  const { exitCode, json } = runStatus(layout, ['--strict']);
  assert.deepStrictEqual(duplicateDiagnostics(json), []);
  assert.strictEqual(exitCode, control.exitCode);
  for (const surface of ['claude', 'codex-native']) {
    assert.strictEqual(json.surfaces[surface].state, control.json.surfaces[surface].state, surface);
    assert.deepStrictEqual(json.surfaces[surface].remediation, control.json.surfaces[surface].remediation, surface);
  }
  assert.strictEqual(json.surfaces['codex-native'].discovery.baseline.foreignCollisions[0].skillIdentity, 'vendor-skill');
  assert.strictEqual(json.surfaces.claude.discovery.baseline.foreignCollisions[0].skillIdentity, 'other-vendor');
  assert.strictEqual(json.summary.counts.duplicates, 0);
});

test('status: an inventory skill copied into both Codex roots still reports a drift diagnostic', () => {
  const layout = codexLayout('status-dhpk');
  writeSkill(layout.userAgents, 'flow-guide');
  writeSkill(layout.projectAgents, 'flow-guide');
  const { json } = runStatus(layout, []);
  const diagnostics = duplicateDiagnostics(json);
  assert.ok(diagnostics.length >= 1, JSON.stringify(json.surfaces['codex-native']));
  assert.ok(diagnostics.every((diagnostic) => diagnostic.severity === 'drift'));
});

test('check-duplicate-discovery exits 0 for a third-party collision and 1 for a dhpk one', () => {
  const layout = codexLayout('cli-exit');
  const run = () => spawnSync(process.execPath, [
    DISCOVERY_CLI, '--host', 'codex', '--offline', '--project-root', layout.project, '--home', layout.home, '--codex-home', layout.codexHome,
  ], { encoding: 'utf8', env: { ...process.env, HOME: layout.home, PATH: NODE_BASH_ONLY_PATH }, timeout: 20000 });
  writeSkill(layout.userAgents, 'vendor-skill');
  writeSkill(layout.projectAgents, 'vendor-skill');
  const foreign = run();
  assert.strictEqual(foreign.status, 0, foreign.stderr);
  assert.strictEqual(JSON.parse(foreign.stdout).hosts.codex.baseline.foreignCollisions.length, 1);
  writeSkill(layout.userAgents, 'flow-guide');
  writeSkill(layout.projectAgents, 'flow-guide');
  assert.strictEqual(run().status, 1);
});

run('host-skill-listing-ownership');
