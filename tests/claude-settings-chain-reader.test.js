'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { readClaudePluginSettingsChain } = require('../scripts/lib/host-registry-state');

function withTree(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-settings-chain-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  try {
    return fn({ root, home, project });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('absent registry and settings give an absent registry and three valid empty layers', () => {
  withTree(({ home, project }) => {
    const { registry, layers } = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.strictEqual(registry.present, false);
    assert.deepStrictEqual(layers.map((layer) => layer.label), ['user', 'project', 'local']);
    for (const layer of layers) {
      assert.deepStrictEqual([layer.present, layer.valid, layer.unsafe, layer.error, layer.enabledPlugins], [false, true, false, null, {}]);
    }
  });
});

test('layers come back in user, project, local order with their enabledPlugins', () => {
  withTree(({ home, project }) => {
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"enabledPlugins":{"a@m":true}}');
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), '{}');
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), '{"enabledPlugins":{"a@m":false}}');
    const { layers } = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.deepStrictEqual(layers.map((layer) => layer.enabledPlugins), [{ 'a@m': true }, {}, { 'a@m': false }]);
    assert.strictEqual(layers[2].path, path.join(project, '.claude', 'settings.local.json'));
  });
});

test('invalid layers report valid false with an error and never throw', () => {
  withTree(({ home, project }) => {
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{nope');
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), '[]');
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), '{"enabledPlugins":[]}');
    const { layers } = readClaudePluginSettingsChain({ home, projectRoot: project });
    for (const layer of layers) assert.deepStrictEqual([layer.present, layer.valid, typeof layer.error], [true, false, 'string']);
    assert.strictEqual(layers[2].error, 'enabledPlugins must be an object');
  });
});

test('a symlinked settings layer is followed and a broken one is unsafe', () => {
  withTree(({ root, home, project }) => {
    fs.writeFileSync(path.join(root, 'shared.json'), '{"enabledPlugins":{"a@m":true}}');
    fs.symlinkSync(path.join(root, 'shared.json'), path.join(home, '.claude', 'settings.json'));
    fs.symlinkSync(path.join(root, 'gone.json'), path.join(project, '.claude', 'settings.json'));
    const { layers } = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.deepStrictEqual(layers[0].enabledPlugins, { 'a@m': true });
    assert.deepStrictEqual([layers[1].valid, layers[1].unsafe, layers[1].error], [false, true, 'symlink target does not exist (broken link)']);
  });
});

test('maxBytes caps registry and settings: 1 MiB rejects a 2 MiB file the default accepts', () => {
  withTree(({ home, project }) => {
    const padding = 'x'.repeat(2 * 1024 * 1024);
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'a@m': true }, padding }));
    const small = readClaudePluginSettingsChain({ home, projectRoot: project, maxBytes: 1024 * 1024 });
    assert.strictEqual(small.layers[0].valid, false);
    assert.match(small.layers[0].error, /file exceeds 1048576 bytes/);
    const normal = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.strictEqual(normal.layers[0].valid, true);
  });
});

test('a symlinked installed_plugins.json is still refused', () => {
  withTree(({ root, home, project }) => {
    fs.writeFileSync(path.join(root, 'reg.json'), '{"plugins":{}}');
    fs.symlinkSync(path.join(root, 'reg.json'), path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
    const { registry } = readClaudePluginSettingsChain({ home, projectRoot: project });
    assert.deepStrictEqual([registry.present, registry.unsafe, registry.valid, registry.error], [true, true, false, 'path is a symlink']);
  });
});

run('claude-settings-chain-reader');
