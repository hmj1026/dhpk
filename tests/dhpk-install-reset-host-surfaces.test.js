'use strict';
// dhpk:requires-on-demand-packages: agy-plugin

const fs = require('node:fs');
const path = require('node:path');
const { assert, test, run } = require('./_lib/tinytest');
const { ROOT, SOURCE_VERSION, setup, runLifecycle } = require('./_lib/dhpk-install-update-fixtures');
const { writeFile, writeJson } = require('./_lib/claude-status-fixtures');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { installAgyPlugin } = require('../scripts/lib/agy-plugin-install');
const { execute, parseRequest } = require('../scripts/lib/dhpk-install-lifecycle');

function fixture() {
  const env = setup('host-reset');
  const extraEnv = {
    XDG_CONFIG_HOME: path.join(env.home, 'config'),
    XDG_CACHE_HOME: path.join(env.home, 'cache'),
    XDG_DATA_HOME: path.join(env.home, 'data'),
  };
  for (const name of ['codex', 'cursor', 'agy', 'claude']) {
    writeFile(path.join(env.binDir, name), '#!/bin/sh\nexit 1\n', 0o755);
  }
  return { ...env, extraEnv, path: env.binDir + path.delimiter + NODE_BASH_ONLY_PATH };
}

function claudeFixture() {
  const env = fixture();
  const plugins = path.join(env.home, '.claude/plugins');
  const cache = path.join(plugins, 'cache/dhpk/dhpk/0.0.1');
  writeJson(path.join(cache, '.claude-plugin/plugin.json'), { name: 'dhpk', version: '0.0.1' });
  const log = path.join(env.home, 'calls');
  writeFile(log, '');
  const registry = path.join(plugins, 'installed_plugins.json');
  const loaded = path.join(env.home, 'loaded.json');
  writeJson(loaded, []);
  writeFile(path.join(env.binDir, 'claude'), `#!/bin/sh
echo "$PWD $*" >> "${log}"
case "$*" in
  "plugin list --json") cat "${loaded}" ;;
  "plugin update dhpk-stacks@"*) test ! -e "${registry}.fail" ;;
  "plugin update "*) cp "${registry}.next" "${registry}" ;;
esac
`, 0o755);
  return { env, registry, loaded, cache, calls: () => fs.readFileSync(log, 'utf8') };
}

function writeRegistry(file, plugins) {
  writeJson(file, { version: 2, plugins });
}

test('Claude updates in the project and cleans the cache after the registry changes', () => {
  const { env, registry, cache, calls } = claudeFixture();
  const record = { scope: 'project', projectPath: env.project, installPath: cache, version: '0.0.1' };
  writeRegistry(registry, { 'dhpk@dhpk': [record] });
  const next = { ...record, version: SOURCE_VERSION, installPath: path.join(cache, '..', SOURCE_VERSION) };
  writeRegistry(registry + '.next', { 'dhpk@dhpk': [next] });
  const args = ['claude', 'update', '--reset', '--scope', 'project'];
  assert.notStrictEqual(process.cwd(), env.project);
  const preview = runLifecycle(env, args).rows[0];
  assert.deepStrictEqual([preview.result, preview.wouldRemove], ['PLANNED', [cache]]);
  assert.doesNotMatch(calls(), /plugin update/);
  const row = runLifecycle(env, [...args, '--yes']).rows[0];
  assert.ok(calls().includes(env.project + ' plugin update dhpk@dhpk --scope project'), calls());
  assert.doesNotMatch(calls(), /uninstall|plugin install/);
  assert.strictEqual(row.result, 'RESET');
  assert.deepStrictEqual(row.removed, [cache]);
  assert.strictEqual(fs.existsSync(cache), false);
});

// Two stale user plugins, and another project that stays on an old version.
function stacksFixture() {
  const claude = claudeFixture();
  const packages = path.join(claude.cache, '../..');
  const cached = (name, version) => {
    const dir = path.join(packages, name, version);
    writeJson(path.join(dir, '.claude-plugin/plugin.json'), { name, version });
    return dir;
  };
  const stacks = cached('dhpk-stacks', '0.0.1');
  const elsewhere = cached('dhpk', '0.0.2');
  const other = { scope: 'project', projectPath: path.join(claude.env.home, 'other'), version: '0.0.2', installPath: elsewhere };
  const plugins = (version) => ({
    'dhpk@dhpk': [{ scope: 'user', version, installPath: path.join(packages, 'dhpk', version) }, other],
    'dhpk-stacks@dhpk': [{ scope: 'user', version, installPath: path.join(packages, 'dhpk-stacks', version) }],
  });
  writeRegistry(claude.registry, plugins('0.0.1'));
  writeRegistry(claude.registry + '.next', plugins(SOURCE_VERSION));
  return { ...claude, stacks, elsewhere, args: ['claude', 'update', '--reset', '--scope', 'user'] };
}

test('the Claude preview lists the caches that the real run removes', () => {
  const { env, cache, stacks, elsewhere, args } = stacksFixture();
  const preview = runLifecycle(env, args).rows[0];
  const real = runLifecycle(env, [...args, '--yes']).rows[0];
  assert.deepStrictEqual(real.removed, [cache, stacks]);
  assert.deepStrictEqual(preview.wouldRemove, real.removed);
  assert.deepStrictEqual(preview.kept, real.kept);
  assert.ok(fs.existsSync(elsewhere));
});

test('a failed plugin update removes no cache and reports the update that ran', () => {
  const { env, registry, cache, stacks, args } = stacksFixture();
  writeFile(registry + '.fail', '');
  const report = runLifecycle(env, [...args, '--yes']);
  assert.deepStrictEqual([report.rows[0].result, report.rows[0].reasonCode], ['BLOCKED', 'PLUGIN_UPDATE_FAILED']);
  assert.strictEqual(report.mutation.performed, true);
  assert.ok(fs.existsSync(cache) && fs.existsSync(stacks));
});

test('Claude keeps the copy that the Host still loads', () => {
  const { env, registry, loaded, cache } = claudeFixture();
  const args = ['claude', 'update', '--reset', '--scope', 'user'];
  const current = { 'dhpk@dhpk': [{ scope: 'user', version: SOURCE_VERSION, installPath: path.join(cache, '..', SOURCE_VERSION) }] };
  writeRegistry(registry, current);
  writeRegistry(registry + '.next', current);
  writeJson(loaded, [{ id: 'dhpk@dhpk', version: '0.0.1', scope: 'user', enabled: true, installPath: cache }]);
  const report = runLifecycle(env, [...args, '--yes']);
  assert.deepStrictEqual([report.rows[0].result, report.rows[0].reasonCode], ['BLOCKED', 'VERSION_NOT_REACHED']);
  assert.strictEqual(report.exitCode, 2);
  assert.ok(fs.existsSync(cache));

  // A scope that dhpk does not update.
  writeRegistry(registry, {});
  writeJson(loaded, [{ id: 'dhpk@dhpk', version: '0.0.1', scope: 'managed', enabled: true, installPath: cache }]);
  for (const mode of ['--dry-run', '--yes']) {
    const rows = runLifecycle(env, ['update', '--all', '--reset', mode]).rows;
    assert.strictEqual(rows.find((row) => row.surface === 'claude').result, 'HOST_OWNED', mode);
    assert.ok(fs.existsSync(cache), mode);
  }
});

test('Claude keeps a directory that a registry installPath names', () => {
  const { env, registry, cache } = claudeFixture();
  writeRegistry(registry, { 'dhpk@dhpk': [{ scope: 'user', version: SOURCE_VERSION, installPath: cache }] });
  const row = runLifecycle(env, ['claude', 'update', '--reset', '--scope', 'user', '--yes']).rows[0];
  assert.deepStrictEqual([row.result, row.removed], ['CURRENT', []]);
  assert.ok(fs.existsSync(cache));
});

test('Claude cleans an orphan cache without installing the plugin', () => {
  const { env, cache, calls } = claudeFixture();
  const row = runLifecycle(env, ['claude', 'update', '--reset', '--scope', 'user', '--yes']).rows[0];
  assert.doesNotMatch(calls(), /plugin (un)?install/);
  assert.strictEqual(row.result, 'RESET');
  assert.match(row.reason, /cache/i);
  assert.strictEqual(fs.existsSync(cache), false);
});

test('an invalid registry prevents Claude writes and cleanup', () => {
  const { env, registry, cache, calls } = claudeFixture();
  for (const document of ['{broken', '{"plugins":"x"}']) {
    writeFile(registry, document);
    runLifecycle(env, ['claude', 'update', '--reset', '--scope', 'user', '--yes']);
    assert.doesNotMatch(calls(), /plugin (update|marketplace|install|uninstall)/);
    assert.ok(fs.existsSync(cache));
  }
});

test('Claude and AGY stay absent without an install or cache', () => {
  const { env, cache } = claudeFixture();
  fs.rmSync(cache, { recursive: true });
  for (const surface of ['claude', 'agy-plugin']) {
    for (const mode of ['--dry-run', '--yes']) {
      const row = runLifecycle(env, [surface, 'update', '--reset', '--scope', 'user', mode]).rows[0];
      assert.strictEqual(row.result, 'ABSENT', surface + mode);
    }
  }
});

test('Claude keeps a newer user version and reports a missing CLI without cleanup', () => {
  const { env, registry, cache } = claudeFixture();
  writeRegistry(registry, { 'dhpk@dhpk': [{ scope: 'user', version: '0.0.1', installPath: cache }] });
  const args = ['claude', 'update', '--reset', '--scope', 'user', '--yes'];
  const preview = runLifecycle(env, [...args, '--dry-run'], { sourceVersion: '0.0.0' }).rows[0];
  assert.deepStrictEqual(preview.wouldRemove, []);
  const current = runLifecycle(env, args, { sourceVersion: '0.0.0' }).rows[0];
  assert.strictEqual(current.result, 'CURRENT');
  const missing = runLifecycle({ ...env, path: NODE_BASH_ONLY_PATH }, args).rows[0];
  assert.deepStrictEqual([missing.result, missing.reasonCode], ['UNAVAILABLE', 'CLI_NOT_FOUND']);
  assert.ok(fs.existsSync(cache));
});

const sourceRoot = path.join(ROOT, 'dist/on-demand/dhpk-agy');

test('AGY keeps its install when the missing package cannot be rebuilt', () => {
  const env = fixture();
  const targetRoot = path.join(env.home, '.gemini/config/plugins/dhpk');
  installAgyPlugin({ sourceRoot, targetRoot });
  // Give the real installer a checkout with neither a package nor a build script.
  fs.mkdirSync(path.join(env.root, 'scripts/ci'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/ci/install-agy-plugin.js'), path.join(env.root, 'scripts/ci/install-agy-plugin.js'));
  fs.symlinkSync(path.join(ROOT, 'scripts/lib'), path.join(env.root, 'scripts/lib'), 'dir');
  fs.symlinkSync(path.join(ROOT, 'manifests'), path.join(env.root, 'manifests'), 'dir');
  const request = parseRequest(['agy-plugin', 'update', '--reset', '--yes', '--project-root', env.project, '--json']);
  const report = execute(request, require('../manifests/distribution-inventory.json'), {
    root: env.root, sourceVersion: SOURCE_VERSION,
    env: { ...env.extraEnv, HOME: env.home, CODEX_HOME: env.codexHome, XDG_STATE_HOME: env.xdgState, PATH: env.path },
  });
  assert.ok(fs.existsSync(targetRoot), JSON.stringify(report.rows));
  assert.strictEqual(report.rows[0].reasonCode, 'PACKAGE_REBUILD_FAILED');
  assert.strictEqual(report.rows[0].restoreCommand, undefined);
});

test('AGY blocks ambiguous targets before preview and apply', () => {
  const env = fixture();
  const targets = ['config', 'antigravity-cli'].map((dir) => path.join(env.home, '.gemini', dir, 'plugins/dhpk'));
  for (const targetRoot of targets) installAgyPlugin({ sourceRoot, targetRoot });
  for (const mode of ['--dry-run', '--yes']) {
    const row = runLifecycle(env, ['agy-plugin', 'update', '--reset', mode]).rows[0];
    assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'AMBIGUOUS_TARGETS']);
    assert.ok(targets.every((dir) => fs.existsSync(dir)));
  }
});

run('dhpk-install-reset-host-surfaces');
