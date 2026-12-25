'use strict';

// Installed and available dhpk version as host-registry-state.js reads them from the local
// plugin state of Claude Code, and the version pin hook that uses the same module.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');

const ROOT = path.join(__dirname, '..');
const REGISTRY = path.join(ROOT, 'scripts', 'lib', 'host-registry-state.js');
const CHECK_VERSION = path.join(ROOT, 'scripts', 'hooks', 'check-plugin-version.sh');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function withDir(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-version-state-')));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes a plugins directory with these install records and one marketplace. */
function writePlugins(dir, { records = [{ scope: 'user', version: '0.28.17' }], available = '0.29.0', extra = [], source = './' } = {}) {
  const location = path.join(dir, 'marketplaces', 'dhpk');
  writeJson(path.join(dir, 'installed_plugins.json'), { version: 2, plugins: { 'dhpk@dhpk': records } });
  writeJson(path.join(dir, 'known_marketplaces.json'), { dhpk: { source: { source: 'github' }, installLocation: location } });
  writeJson(path.join(location, '.claude-plugin', 'marketplace.json'), { plugins: [...extra, { name: 'dhpk', source }] });
  writeJson(path.join(location, source, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: available });
  return location;
}

function readState(pluginsDir, projectRoot = pluginsDir) {
  const result = spawnSync(process.execPath, [REGISTRY, '--mode', 'session-freshness', '--project-root', projectRoot,
    '--plugins-dir', pluginsDir, '--plugin-key', 'dhpk@dhpk', '--plugin-name', 'dhpk'], { encoding: 'utf8', timeout: ANSWER_LIMIT_MS });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('the gap names the first version part that differs', () => {
  for (const [available, gap] of [['0.28.17', 'none'], ['0.28.18', 'patch'], ['0.29.0', 'minor'], ['1.0.0', 'major'], ['0.28.16', 'ahead']]) {
    withDir((dir) => {
      writePlugins(dir, { available });
      assert.strictEqual(readState(dir), `installed=0.28.17 available=${available} gap=${gap} scope=user`);
    });
  }
});

test('the dhpk entry is selected by name from a multi-plugin marketplace', () => {
  withDir((dir) => {
    const location = writePlugins(dir, { extra: [{ name: 'other', source: './other' }], source: './core' });
    writeJson(path.join(location, 'other', '.claude-plugin', 'plugin.json'), { name: 'other', version: '9.9.9' });
    assert.match(readState(dir), /available=0\.29\.0 /);
  });
});

test('the record of the exact project wins, and one of another project never applies', () => {
  const project = path.join(ROOT, 'tests');
  const user = { scope: 'user', version: '2.0.0' };
  const cases = [
    [[user, { scope: 'project', projectPath: project, version: '3.0.0' }], /installed=3\.0\.0 .*scope=project$/],
    [[{ scope: 'project', projectPath: ROOT, version: '1.0.0' }, { scope: 'local', project_path: project, version: '3.0.0' }], /installed=3\.0\.0 .*scope=local$/],
    [[{ scope: 'project', projectPath: ROOT, version: '1.0.0' }, user], /installed=2\.0\.0 .*scope=user$/],
    [[{ scope: 'project', projectPath: '/another/project', version: '1.0.0' }, user], /installed=2\.0\.0 .*scope=user$/],
    [[{ scope: 'project', projectPath: '/another/project', version: '1.0.0' }], /^$/],
  ];
  for (const [records, expected] of cases) {
    withDir((dir) => {
      writePlugins(dir, { records });
      assert.match(readState(dir, project), expected);
    });
  }
});

test('absent or unparseable plugin state prints nothing and exits 0', () => {
  assert.strictEqual(readState('/nonexistent/dhpk/plugins'), '');
  const damages = [
    (dir) => fs.writeFileSync(path.join(dir, 'installed_plugins.json'), '{'),
    (dir) => writeJson(path.join(dir, 'installed_plugins.json'), { plugins: {} }),
    (dir, location) => fs.writeFileSync(path.join(location, '.claude-plugin', 'marketplace.json'), '{'),
    (dir, location) => fs.rmSync(path.join(location, '.claude-plugin', 'plugin.json')),
  ];
  for (const damage of damages) {
    withDir((dir) => {
      damage(dir, writePlugins(dir));
      assert.strictEqual(readState(dir), '');
    });
  }
});

test('the version pin hook reports a version outside the verified ranges, and is silent without a pin file', () => {
  withDir((dir) => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: dir, CLAUDE_PLUGIN_ROOT: ROOT };
    const hook = () => spawnSync('bash', [CHECK_VERSION], { cwd: dir, encoding: 'utf8', env, timeout: ANSWER_LIMIT_MS });
    const silent = hook();
    assert.strictEqual(silent.status, 0, silent.stderr);
    assert.strictEqual(silent.stdout, '');
    writeJson(path.join(dir, '.claude', 'dhpk-versions.json'), { verified: [{ range: '0.27.x' }] });
    const advisory = hook();
    assert.strictEqual(advisory.status, 0, advisory.stderr);
    assert.match(advisory.stdout, /dhpk version advisory: \S+\(unverified\)/);
  });
});

run('marketplace-version-state');
