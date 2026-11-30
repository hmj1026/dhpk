'use strict';

// #1615: Claude Code reads a symlinked settings.json, so status follows a symlink
// for the three Claude settings layers (user, project, local) when the target is a
// regular file within the size limit. Registry and receipt files stay strict.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const {
  SOURCE_VERSION, writeFile, writeJson, setupClaudeEnv, makeProject, runClaudeStatus, claudeSurface,
} = require('./_lib/claude-status-fixtures');

const DUPLICATE_CLI = path.join(__dirname, '..', 'scripts', 'ci', 'check-duplicate-discovery.js');
const MAX_BYTES = 4 * 1024 * 1024;

const LAYERS = Object.freeze([
  { label: 'user', file: (fx) => path.join(fx.home, '.claude', 'settings.json') },
  { label: 'project', file: (fx) => path.join(fx.project, '.claude', 'settings.json') },
  { label: 'local', file: (fx) => path.join(fx.project, '.claude', 'settings.local.json') },
]);

function setup(label) {
  const env = setupClaudeEnv(label);
  const project = makeProject(env.root, 'proj');
  writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { 'dhpk@dhpk': [{ scope: 'user', version: SOURCE_VERSION, enabled: true }] },
  });
  return { ...env, project, ssot: path.join(env.root, 'ssot') };
}

function link(fx, layer, target) {
  const file = layer.file(fx);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(target, file);
}

function status(fx) {
  return claudeSurface(runClaudeStatus(['--project-root', fx.project, '--offline'], fx), 'status');
}

function settingsDiagnostics(claude, label) {
  return claude.diagnostics.filter((d) => d.code === 'INVALID_CLAUDE_SETTINGS' && (!label || d.scope === label));
}

for (const layer of LAYERS) {
  test(`${layer.label} settings symlink to a regular file is read through the link`, () => {
    const fx = setup(`1615-follow-${layer.label}`);
    const target = path.join(fx.ssot, 'settings.json');
    writeJson(target, { enabledPlugins: { 'dhpk@dhpk': false } });
    link(fx, layer, target);
    const claude = status(fx);
    assert.deepStrictEqual(settingsDiagnostics(claude), []);
    assert.strictEqual(claude.scopes.user.enabled, false, 'enabledPlugins from the link target must take effect');
  });
}

test('status through symlinked settings performs zero filesystem writes', () => {
  const fx = setup('1615-zero-write');
  const target = path.join(fx.ssot, 'settings.json');
  writeJson(target, { enabledPlugins: { 'dhpk@dhpk': true } });
  for (const layer of LAYERS) link(fx, layer, target);
  const before = snapshotTree(fx.root);
  const claude = status(fx);
  assert.deepStrictEqual(settingsDiagnostics(claude), []);
  assert.strictEqual(snapshotTree(fx.root), before);
});

const FAILURES = Object.freeze([
  {
    name: 'broken symlink',
    make: (fx) => path.join(fx.ssot, 'missing.json'),
    message: /symlink target does not exist/,
  },
  {
    name: 'symlink to a directory',
    make: (fx) => { const dir = path.join(fx.ssot, 'dir'); fs.mkdirSync(dir, { recursive: true }); return dir; },
    message: /symlink target is not a regular file/,
  },
  {
    name: 'symlink loop',
    make: (fx) => { fs.mkdirSync(fx.ssot, { recursive: true }); const loop = path.join(fx.ssot, 'loop.json'); fs.symlinkSync(loop, loop); return loop; },
    message: /symlink loop/,
  },
  {
    name: 'symlink to an oversized file',
    make: (fx) => { const big = path.join(fx.ssot, 'big.json'); writeFile(big, Buffer.alloc(MAX_BYTES + 1, 0x20)); return big; },
    message: new RegExp(`file exceeds ${MAX_BYTES} bytes`),
  },
  {
    name: 'symlink to invalid JSON',
    make: (fx) => { const bad = path.join(fx.ssot, 'bad.json'); writeFile(bad, '{ not json'); return bad; },
    message: /JSON/,
  },
  {
    name: 'symlink to a non-object enabledPlugins',
    make: (fx) => { const bad = path.join(fx.ssot, 'bad-enabled.json'); writeJson(bad, { enabledPlugins: ['dhpk@dhpk'] }); return bad; },
    message: /enabledPlugins must be an object/,
  },
]);

for (const failure of FAILURES) {
  test(`${failure.name} yields INVALID_CLAUDE_SETTINGS naming the cause`, () => {
    for (const layer of LAYERS) {
      const fx = setup(`1615-fail-${layer.label}`);
      link(fx, layer, failure.make(fx));
      const claude = status(fx);
      const diagnostics = settingsDiagnostics(claude, layer.label);
      assert.strictEqual(diagnostics.length, 1, `${layer.label}: ${JSON.stringify(claude.diagnostics)}`);
      assert.match(diagnostics[0].message, failure.message, `${layer.label}: ${diagnostics[0].message}`);
      assert.strictEqual(claude.state, 'BLOCKED');
    }
  });
}

test('a non-link settings file that is not regular keeps its own message', () => {
  const fx = setup('1615-dir');
  fs.mkdirSync(path.join(fx.project, '.claude', 'settings.json'), { recursive: true });
  const diagnostics = settingsDiagnostics(status(fx), 'project');
  assert.strictEqual(diagnostics.length, 1);
  assert.match(diagnostics[0].message, /path is not a regular file/);
});

test('a symlinked installed_plugins.json is still refused', () => {
  const fx = setup('1615-registry');
  const registry = path.join(fx.home, '.claude', 'plugins', 'installed_plugins.json');
  const moved = path.join(fx.ssot, 'installed_plugins.json');
  writeFile(moved, fs.readFileSync(registry));
  fs.rmSync(registry);
  fs.symlinkSync(moved, registry);
  const claude = status(fx);
  const refusal = claude.diagnostics.find((d) => d.code === 'INVALID_CLAUDE_REGISTRY');
  assert.ok(refusal, JSON.stringify(claude.diagnostics));
  assert.match(refusal.message, /path is a symlink/);
});

function runDuplicateDiscovery(project, home) {
  const bin = path.join(path.dirname(project), 'bin');
  const result = spawnSync(process.execPath, [
    DUPLICATE_CLI, '--project-root', project, '--home', home, '--host', 'claude', '--offline',
  ], { encoding: 'utf8', env: { ...process.env, HOME: home, PATH: bin }, timeout: 20000 });
  assert.strictEqual(result.error, undefined, result.stderr);
  return JSON.parse(result.stdout).hosts.claude.baseline.duplicates;
}

test('duplicate-discovery observation reads symlinked settings the same way status does', () => {
  const root = makeTempDir('dhpk-dup-1615-');
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const plugin = path.join(root, 'plugin');
  writeFile(path.join(plugin, 'skills', 'flow-guide', 'SKILL.md'), '# flow-guide\n');
  writeFile(path.join(project, '.claude', 'skills', 'flow-guide', 'SKILL.md'), '# flow-guide\n');
  writeJson(path.join(project, '.agents', '.dhpk-installed.json'), { entries: [{ name: 'flow-guide', stableId: 'flow-guide' }] });
  writeJson(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'dhpk@dhpk': true } });
  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { 'dhpk@dhpk': [{ scope: 'user', installPath: plugin, version: '1.0.0' }] },
  });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  assert.strictEqual(runDuplicateDiscovery(project, home).length, 1, 'enabled plugin overlaps the project skill');

  const target = path.join(root, 'ssot', 'settings.json');
  writeJson(target, { enabledPlugins: { 'dhpk@dhpk': false } });
  fs.symlinkSync(target, path.join(project, '.claude', 'settings.json'));
  assert.strictEqual(runDuplicateDiscovery(project, home).length, 0, 'the linked file disables the plugin');
});

run('dhpk-install-status-claude-settings-symlink');
