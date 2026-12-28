'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { snapshotTree } = require('./_lib/snapshot-tree');
const { SOURCE_VERSION, writeFile, writeJson } = require('./_lib/claude-status-fixtures');
const {
  SOURCE_VERSION: HOST_SURFACES_SOURCE_VERSION,
  setup: setupHostSurfaces,
  runLifecycle,
  setup: setupWriteTargets,
  writeFile: writeFileWriteTargets,
} = require('./_lib/dhpk-install-update-fixtures');
const { NODE_BASH_ONLY_PATH } = require('./_lib/node-only-path');
const { writeOwnedAgyInstall } = require('./_lib/agy-owned-install-fixture');
const { consumerVerifyReport } = require('../scripts/lib/dhpk-install-consumer-verify');
const { REMEDIATION_BY_CODE } = require('../scripts/lib/dhpk-install-status-remediation');

// --- update reset ---

// Issue #2243: `dhpk-install update --reset` reinstalls the latest dhpk and
// removes dhpk-owned stale caches. `--purge` is the Cursor marketplace-cache
// opt-in.

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const OLD_A = '0.0.1';
const OLD_B = '0.0.2';

function writeStub(binDir, name, body) {
  writeFile(path.join(binDir, name), body, 0o755);
}

function setup(label) {
  const root = fs.realpathSync(makeTempDir(`dhpk-2243-${label}-`));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const xdgState = path.join(root, 'xdg-state');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });
  return { root, project, home, binDir, xdgState, codexHome: path.join(home, '.codex') };
}

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: env.project,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      HOME: env.home,
      CODEX_HOME: env.codexHome,
      PATH: `${env.binDir}:/usr/bin:/bin`,
      XDG_STATE_HOME: env.xdgState,
      DHPK_NO_INSTALL_HISTORY: '1',
    },
  });
}

function parseJson(result, label) {
  assert.ok(result.stdout, `${label}: empty stdout\nstatus=${result.status}\nstderr:\n${result.stderr}`);
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    assert.fail(`${label}: expected JSON (${error.message})\nstatus=${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
}

function claudeCacheDir(home, version) {
  return path.join(home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', version);
}

function writeClaudeCache(home, version, manifest) {
  const dir = claudeCacheDir(home, version);
  writeJson(path.join(dir, '.claude-plugin', 'plugin.json'), manifest || { name: 'dhpk', version });
  return dir;
}

function writeClaudeInstall(env, version) {
  const cacheInstall = writeClaudeCache(env.home, version);
  writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [{
        scope: 'user',
        installPath: cacheInstall,
        version,
        gitCommitSha: 'a'.repeat(40),
      }],
    },
  });
  writeJson(path.join(env.home, '.claude', 'settings.json'), {
    enabledPlugins: { 'dhpk@dhpk': true },
  });
  return cacheInstall;
}

function claudeStub(env, { updateExit = 0 } = {}) {
  const registry = path.join(env.home, '.claude', 'plugins', 'installed_plugins.json');
  const cacheRoot = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk');
  writeStub(env.binDir, 'claude', `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'claude 0.0.0\\n'
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  if [ -f "${registry}" ]; then
    printf '[{"id":"dhpk@dhpk","version":"%s","scope":"user","enabled":true,"installPath":"%s"}]\\n' "${SOURCE_VERSION}" "${cacheRoot}/${SOURCE_VERSION}"
  else
    printf '[]\\n'
  fi
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  printf 'Installed plugins:\\n'
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "marketplace" ]; then
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "update" ]; then
  if [ "${updateExit}" != "0" ]; then
    printf 'update failed\\n' >&2
    exit ${updateExit}
  fi
  mkdir -p "${cacheRoot}/${SOURCE_VERSION}/.claude-plugin"
  printf '{"name":"dhpk","version":"%s"}\\n' "${SOURCE_VERSION}" > "${cacheRoot}/${SOURCE_VERSION}/.claude-plugin/plugin.json"
  sed '/"scope": "user"/,/"version":/s/${OLD_A.replaceAll('.', '[.]')}/${SOURCE_VERSION}/g' "${registry}" > "${registry}.next"
  mv "${registry}.next" "${registry}"
  exit $?
fi
exit 2
`);
}

function seedClaudeResetFixture(env) {
  writeClaudeInstall(env, SOURCE_VERSION);
  const oldA = writeClaudeCache(env.home, OLD_A);
  const oldB = writeClaudeCache(env.home, OLD_B);
  const foreign = path.join(env.home, '.claude', 'plugins', 'cache', 'other-plugin', 'other-plugin', '1.0.0');
  writeJson(path.join(foreign, '.claude-plugin', 'plugin.json'), { name: 'other-plugin', version: '1.0.0' });
  const outside = path.join(env.root, 'outside-cache');
  writeJson(path.join(outside, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: '9.9.9' });
  const link = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', 'linked');
  fs.symlinkSync(outside, link);
  return { oldA, oldB, foreign, outside, link, target: claudeCacheDir(env.home, SOURCE_VERSION) };
}

function listedPaths(report) {
  const bags = [report.wouldRemove, report.removed, report.paths, report.removedPaths];
  const paths = [];
  for (const bag of bags) {
    if (!Array.isArray(bag)) continue;
    for (const item of bag) {
      const value = typeof item === 'string' ? item : item && item.path;
      if (value && !paths.includes(value)) paths.push(value);
    }
  }
  return paths;
}

test('update --reset --yes removes only non-target dhpk cache versions', () => {
  const env = setup('reset-yes');
  claudeStub(env);
  const fixture = seedClaudeResetFixture(env);

  const result = runCli([
    'claude', 'update', '--reset', '--yes', '--scope', 'user',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'reset yes');

  assert.strictEqual(fs.existsSync(fixture.oldA), false, 'old version 0.0.1 must be removed');
  assert.strictEqual(fs.existsSync(fixture.oldB), false, 'old version 0.0.2 must be removed');
  assert.strictEqual(fs.existsSync(fixture.target), true, 'target version cache must remain or be reinstalled');
  assert.strictEqual(fs.existsSync(fixture.foreign), true, 'non-dhpk plugin cache must stay');
  assert.strictEqual(fs.lstatSync(fixture.link).isSymbolicLink(), true, 'symlink cache path must stay');
  assert.strictEqual(fs.existsSync(fixture.outside), true, 'symlink target outside the cache root must stay');
  const removed = listedPaths(report);
  assert.ok(removed.some((item) => item.includes(OLD_A)), JSON.stringify(report));
  assert.ok(removed.some((item) => item.includes(OLD_B)), JSON.stringify(report));
  assert.ok(!removed.some((item) => item.includes('other-plugin')), JSON.stringify(removed));
});

test('update --reset --dry-run leaves the fixture byte-identical and lists removal paths', () => {
  const env = setup('reset-dry');
  claudeStub(env);
  seedClaudeResetFixture(env);
  const before = snapshotTree(env.root);

  const result = runCli([
    'claude', 'update', '--reset', '--dry-run', '--scope', 'user',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'reset dry-run');
  assert.strictEqual(snapshotTree(env.root), before);
  const listed = listedPaths(report);
  assert.ok(listed.some((item) => item.includes(OLD_A)), JSON.stringify(report));
  assert.ok(listed.some((item) => item.includes(OLD_B)), JSON.stringify(report));
});

test('update --reset without --yes removes nothing', () => {
  const env = setup('reset-no-yes');
  claudeStub(env);
  seedClaudeResetFixture(env);
  const before = snapshotTree(env.root);

  const result = runCli([
    'claude', 'update', '--reset', '--scope', 'user',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  assert.strictEqual(snapshotTree(env.root), before);
});

test('--purge without --reset exits non-zero and removes nothing', () => {
  const env = setup('purge-alone');
  claudeStub(env);
  seedClaudeResetFixture(env);
  const stale = path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'stalehash');
  writeJson(path.join(stale, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: OLD_A });
  const before = snapshotTree(env.root);

  const result = runCli([
    'claude', 'update', '--purge', '--yes', '--scope', 'user',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 0, result.stderr || result.stdout);
  assert.strictEqual(snapshotTree(env.root), before);
});

test('dhpk-install --help lists --purge', () => {
  const env = setup('help');
  const result = runCli(['--help'], env);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /--purge/);
  assert.match(result.stdout, /--reset/);
});

test('absent surface with no install and no cache is skipped as ABSENT', () => {
  const env = setup('absent');
  claudeStub(env);
  const result = runCli([
    'update', '--all', '--reset', '--yes',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'reset absent');
  const rows = report.rows || report.surfaces || [];
  const absent = Array.isArray(rows)
    ? rows.filter((row) => row.result === 'ABSENT' || row.state === 'ABSENT')
    : Object.values(rows).filter((row) => row && (row.result === 'ABSENT' || row.state === 'ABSENT'));
  assert.ok(absent.length > 0, JSON.stringify(report));
});

test('cache directory whose manifest is not dhpk is kept and reported', () => {
  const env = setup('invalid-manifest');
  claudeStub(env);
  writeClaudeInstall(env, SOURCE_VERSION);
  const impostor = writeClaudeCache(env.home, OLD_A, { name: 'not-dhpk', version: OLD_A });

  const result = runCli([
    'claude', 'update', '--reset', '--yes', '--scope', 'user',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  const report = parseJson(result, 'invalid manifest');
  assert.strictEqual(fs.existsSync(impostor), true);
  const text = JSON.stringify(report);
  assert.match(text, /not-dhpk|invalid|kept/i);
});

test('failed update reports BLOCKED and keeps the caches without a restore command', () => {
  const env = setup('update-fail');
  claudeStub(env, { updateExit: 7 });
  const fixture = seedClaudeResetFixture(env);
  writeClaudeInstall(env, OLD_A);

  const result = runCli([
    'claude', 'update', '--reset', '--yes', '--scope', 'user',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 0, result.stderr || result.stdout);
  const report = parseJson(result, 'update fail');
  assert.strictEqual(report.verdict || report.lifecycle && report.lifecycle.verdict, 'BLOCKED');
  assert.strictEqual(report.rows[0].reasonCode, 'PLUGIN_UPDATE_FAILED');
  assert.strictEqual(report.rows[0].restoreCommand, undefined);
  assert.deepStrictEqual(report.removed, []);
  assert.ok(fs.existsSync(fixture.oldA) && fs.existsSync(fixture.oldB));
});

// Issue #2412: the Claude plugin cache is shared by every project.
function seedSharedClaudeCache(env) {
  const other = path.join(env.root, 'other-project');
  fs.mkdirSync(path.join(other, '.git'), { recursive: true });
  const replaced = writeClaudeInstall(env, OLD_A);
  const usedByOther = writeClaudeCache(env.home, OLD_B);
  const stacksRoot = path.join(env.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk-stacks');
  const stacksUsed = path.join(stacksRoot, OLD_A);
  const stacksUnused = path.join(stacksRoot, OLD_B);
  writeJson(path.join(stacksUsed, '.claude-plugin', 'plugin.json'), { name: 'dhpk-stacks', version: OLD_A });
  writeJson(path.join(stacksUnused, '.claude-plugin', 'plugin.json'), { name: 'dhpk-stacks', version: OLD_B });
  // A newer project install stays in use when the user install updates.
  const projectVersion = '999.0.0';
  const usedByThisProject = writeClaudeCache(env.home, projectVersion);
  writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [
        { scope: 'user', installPath: replaced, version: OLD_A },
        { scope: 'project', projectPath: env.project, installPath: usedByThisProject, version: projectVersion },
        { scope: 'project', projectPath: other, installPath: usedByOther, version: OLD_B },
      ],
      'dhpk-stacks@dhpk': [{ scope: 'project', projectPath: other, installPath: stacksUsed, version: OLD_A }],
    },
  });
  return { replaced, usedByOther, usedByThisProject, stacksUsed, stacksUnused };
}

function claudeReset(env, mode) {
  const result = runCli([
    'claude', 'update', '--reset', mode, '--scope', 'user',
    '--project-root', env.project, '--json',
  ], env);
  return parseJson(result, `claude reset ${mode}`).rows[0];
}

test('update --reset keeps a cache version that another install still uses', () => {
  for (const mode of ['--dry-run', '--yes']) {
    const env = setup('reset-shared');
    claudeStub(env);
    const fixture = seedSharedClaudeCache(env);
    const row = claudeReset(env, mode);

    const kept = row.kept.filter((entry) => entry.reason === 'IN_USE_BY_OTHER_INSTALL').map((entry) => entry.path);
    const expected = [fixture.usedByOther, fixture.usedByThisProject, fixture.stacksUsed];
    assert.deepStrictEqual(kept.sort(), expected.sort(), mode);
    assert.strictEqual(fs.existsSync(fixture.usedByThisProject), true, mode);
    const gone = mode === '--yes' ? row.removed : row.wouldRemove;
    assert.deepStrictEqual(gone.slice().sort(), [fixture.replaced, fixture.stacksUnused].sort(), mode);
    assert.strictEqual(fs.existsSync(fixture.usedByOther), true, mode);
    assert.strictEqual(fs.existsSync(fixture.stacksUsed), true, mode);
    assert.strictEqual(fs.existsSync(fixture.replaced), mode !== '--yes', mode);
    assert.strictEqual(fs.existsSync(fixture.stacksUnused), mode !== '--yes', mode);
  }
});

test('update --reset removes no Claude cache when the plugin registry is invalid', () => {
  for (const mode of ['--dry-run', '--yes']) {
    const env = setup('reset-bad-registry');
    claudeStub(env);
    const fixture = seedClaudeResetFixture(env);
    writeFile(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), '{broken');
    const row = claudeReset(env, mode);

    assert.deepStrictEqual([row.removed, row.wouldRemove], [[], []], mode);
    const refused = row.refused.filter((entry) => entry.reason === 'INVALID_CLAUDE_REGISTRY').map((entry) => entry.path);
    assert.deepStrictEqual(refused.sort(), [fixture.oldA, fixture.oldB].sort(), mode);
    assert.ok(row.refused.some((entry) => entry.path === fixture.link && entry.reason === 'UNTRUSTED_SYMLINK'), mode);
    assert.strictEqual(fs.existsSync(fixture.oldA), true, mode);
    assert.strictEqual(fs.existsSync(fixture.oldB), true, mode);
  }
});

test('update --reset treats a registry without a plugins object as invalid', () => {
  for (const document of [{ version: 2, plugins: 'x' }, []]) {
    const env = setup('reset-shape');
    claudeStub(env);
    const fixture = seedClaudeResetFixture(env);
    writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), document);
    const row = claudeReset(env, '--dry-run');

    assert.deepStrictEqual(row.wouldRemove, [], JSON.stringify(document));
    const refused = row.refused.filter((entry) => entry.reason === 'INVALID_CLAUDE_REGISTRY').map((entry) => entry.path);
    assert.deepStrictEqual(refused.sort(), [fixture.oldA, fixture.oldB].sort(), JSON.stringify(document));
  }
});

// --- reset host surfaces ---

function fixture() {
  const env = setupHostSurfaces('host-reset');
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
  const next = { ...record, version: HOST_SURFACES_SOURCE_VERSION, installPath: path.join(cache, '..', HOST_SURFACES_SOURCE_VERSION) };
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
  writeRegistry(claude.registry + '.next', plugins(HOST_SURFACES_SOURCE_VERSION));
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
  const current = { 'dhpk@dhpk': [{ scope: 'user', version: HOST_SURFACES_SOURCE_VERSION, installPath: path.join(cache, '..', HOST_SURFACES_SOURCE_VERSION) }] };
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
  writeRegistry(registry, { 'dhpk@dhpk': [{ scope: 'user', version: HOST_SURFACES_SOURCE_VERSION, installPath: cache }] });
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
  for (const mode of ['--dry-run', '--yes']) {
    const row = runLifecycle(env, ['claude', 'update', '--reset', '--scope', 'user', mode]).rows[0];
    assert.strictEqual(row.result, 'ABSENT', mode);
    const all = runLifecycle(env, ['update', '--all', '--reset', mode]).rows;
    assert.strictEqual(all.find((item) => item.surface === 'agy-plugin').result, 'ABSENT', mode);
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

test('a reset of agy-plugin is refused and keeps the install', () => {
  const env = fixture();
  const targetRoot = path.join(env.home, '.gemini/config/plugins/dhpk');
  writeOwnedAgyInstall(targetRoot, { version: HOST_SURFACES_SOURCE_VERSION });
  const report = runLifecycle(env, ['agy-plugin', 'update', '--reset', '--yes']);
  assert.deepStrictEqual(report.reasonCodes, ['RETIRED_ROUTE']);
  assert.ok(fs.existsSync(path.join(targetRoot, 'provenance.json')));
});

test('a reset of every surface keeps ambiguous AGY targets BLOCKED in preview and apply', () => {
  const env = fixture();
  const targets = ['config', 'antigravity-cli'].map((dir) => path.join(env.home, '.gemini', dir, 'plugins/dhpk'));
  for (const targetRoot of targets) writeOwnedAgyInstall(targetRoot, { version: HOST_SURFACES_SOURCE_VERSION });
  for (const mode of ['--dry-run', '--yes']) {
    const row = runLifecycle(env, ['update', '--all', '--reset', mode]).rows.find((item) => item.surface === 'agy-plugin');
    assert.deepStrictEqual([row.result, row.reasonCode], ['BLOCKED', 'AMBIGUOUS_TARGETS']);
    assert.ok(targets.every((dir) => fs.existsSync(dir)));
  }
});

// --- write targets ---

test('a user receipt cannot select a project for update', () => {
  const env = setupWriteTargets('user-only');
  const receipt = path.join(env.codexHome, '.dhpk-installed.json');
  const before = snapshotTree(env.project);
  for (const content of ['{}', 'invalid']) {
    writeFileWriteTargets(receipt, content);
    const report = runLifecycle(env, ['update', '--all', '--yes']);
    assert.deepStrictEqual(report.rows.map(row => row.surface), []);
    assert.ok(report.skipped.includes('codex-native'));
    assert.deepStrictEqual(snapshotTree(env.project), before);
  }
});

// --- upgrade plan invariant ---

process.env.HOME = makeTempDir('upgrade-home-');

const projectRoot = makeTempDir('upgrade-project-');
const drift = { surface: 'claude', severity: 'drift' };

function verify(diagnostics, options = {}) {
  return consumerVerifyReport({ projectRoot, diagnostics }, { upgradePlan: true, ...options });
}

for (const code of Object.keys(REMEDIATION_BY_CODE)) {
  test(`failing verify cannot yield READY for ${code}`, () => {
    const { exitCode, upgradePlan } = verify([{ ...drift, code }]);
    assert.ok(exitCode === 0 || upgradePlan.verdict !== 'READY', code);
  });
}

test('empty status is ready unless a required surface is missing', () => {
  assert.deepStrictEqual(verify([]).upgradePlan, { verdict: 'READY', steps: [], blockers: [] });
  const report = verify([], { expectProjectSurfaces: ['claude'] });
  assert.strictEqual(report.exitCode, 1);
  assert.strictEqual(report.upgradePlan.verdict, 'BLOCKED');
  assert.deepStrictEqual(report.upgradePlan.blockers[0].codes, ['EXPECTED_PROJECT_SURFACE_ABSENT']);
});

test('unknown drift identifies the blocker even without remediation', () => {
  const { upgradePlan } = verify([{ ...drift, code: 'NEW_DRIFT' }]);
  assert.strictEqual(upgradePlan.verdict, 'BLOCKED');
  assert.deepStrictEqual(upgradePlan.blockers, [{ surface: 'claude', codes: ['NEW_DRIFT'], remediation: [] }]);
});

test('a blocker keeps its advice and suppresses updates on its surface', () => {
  const remediation = [{ summary: 'Inspect the link.' }];
  const { upgradePlan } = verify([
    { ...drift, code: 'BROKEN_LINK', remediation },
    { ...drift, code: 'VERSION_DRIFT', remediation: [{ command: 'dhpk-install claude update' }] },
  ]);
  assert.deepStrictEqual(upgradePlan.steps, []);
  assert.deepStrictEqual(upgradePlan.blockers, [{ surface: 'claude', remediation }]);
});

test('exempt drift still previews changes', () => {
  const registry = { ...drift, code: 'VERSION_DRIFT', driftKind: 'REGISTRY_BEHIND_FOLDER' };
  const report = verify([registry]);
  assert.strictEqual(report.exitCode, 0);
  assert.strictEqual(report.upgradePlan.verdict, 'CHANGES_PENDING');
});

test('summary-only drift cannot yield READY', () => {
  const report = consumerVerifyReport({ projectRoot, summary: { verdict: 'DRIFT' } }, { upgradePlan: true });
  assert.strictEqual(report.exitCode, 1);
  assert.notStrictEqual(report.upgradePlan.verdict, 'READY');
});

run('dhpk-install-update-reset');
