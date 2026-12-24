'use strict';

const { test, run, assert } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

// Issue #2243: `dhpk-install update --reset` reinstalls the latest dhpk and
// removes dhpk-owned stale caches. `--purge` is the Cursor marketplace-cache
// opt-in.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { snapshotTree } = require('./_lib/install-codex-skills-fixtures');
const { runLifecycle } = require('./_lib/dhpk-install-update-fixtures');
const { SOURCE_VERSION, writeFile, writeJson } = require('./_lib/claude-status-fixtures');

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

function projectSyncReset(env, mode, args = []) {
  const result = runCli(['cursor', 'update', '--reset', mode, '--project-root', env.project, '--json', ...args], env);
  return { status: result.status, report: parseJson(result, `reset ${mode}`) };
}

function installCursorCopy(env) {
  const result = runCli([
    'cursor', 'install', '--mode', 'copy', '--skill', 'harness-setup', '--project-root', env.project, '--yes', '--json',
  ], env);
  assert.strictEqual(result.status, 0, result.stdout);
}

run('dhpk-install-update-reset');
