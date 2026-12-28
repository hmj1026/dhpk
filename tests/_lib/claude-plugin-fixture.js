'use strict';

// Disposable Claude project fixtures shared by the Claude duplicate-discovery
// tests: a project and HOME tree, and a fake dhpk@dhpk plugin whose `claude`
// CLI reports it enabled (the state the Claude-targeted project update reads,
// ADR-0039).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { assert } = require('./tinytest');
const { makeTempDir } = require('./temp-dir');

const REPO = path.join(__dirname, '..', '..');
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
  const root = makeTempDir(`dhpk-claude-fx-${label}-`);
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, project, home };
}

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

// A provision descriptor that passes receipt validation: catalogDigest is bare
// 64-char hex, not a `sha256:`-prefixed string.
const TEST_PLUGIN_PROVISION = Object.freeze({
  schema: 'dhpk.claude-plugin-provision.v1', pluginId: 'dhpk@dhpk', pluginVersion: '1.0.0', catalogDigest: 'a'.repeat(64),
});

// Leave a real, supported Projection Journal by crashing a targeted Claude
// withdrawal at `crashStep`. Use it for any "writes nothing / no recovery"
// test: a hand-written journal is rejected before recovery runs, so the
// assertion would pass without reaching the code under test.
// Returns false when the withdrawal finished before reaching `crashStep`.
function crashClaudeWithdrawalAt(fixture, crashStep, stableIds = ['flow-guide']) {
  const publisher = require('../../scripts/lib/project-agent-projection-publisher');
  let crashed = false;
  try {
    publisher.withdrawClaudePluginBindings({
      projectRoot: fixture.project,
      stableIds,
      pluginProvision: TEST_PLUGIN_PROVISION,
      afterStep: { after: (step) => {
        if (step === crashStep) {
          crashed = true;
          throw new publisher.__testing.SimulatedCrash(step);
        }
      } },
    });
  } catch (error) {
    if (!(error instanceof publisher.__testing.SimulatedCrash)) throw error;
  }
  return crashed;
}

const CLI = path.join(REPO, 'scripts', 'dhpk-install.js');
const REMEDIATION = path.join(REPO, 'scripts', 'claude-duplicate-remediation.js');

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

// The generator writes the same files into each empty project (a receipt names no project path), so
// it runs once for each test process and each fixture gets a copy.
let syncedProject = null;
function syncedWhileInactive(label) {
  const fixture = pluginFixture(label);
  if (!syncedProject) {
    const template = newTree('synced-template');
    generate({ ...fixture, project: template.project }, ['--claude-plugin-state', 'inactive']);
    syncedProject = template.project;
  }
  fs.cpSync(syncedProject, fixture.project, { recursive: true, verbatimSymlinks: true });
  return fixture;
}

module.exports = {
  REPO, writeJson, writeSkill, link, newTree, pluginFixture, generate, TEST_PLUGIN_PROVISION, crashClaudeWithdrawalAt,
  CLI, REMEDIATION, status, duplicateDiagnostics, syncedWhileInactive,
};
