'use strict';

// Issue #2243: `dhpk-install update --reset` reinstalls the latest dhpk and
// removes dhpk-owned stale caches. `--purge` is the Cursor marketplace-cache
// opt-in.

const { test, run, assert } = require('./_lib/tinytest');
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

function claudeStub(env, { installExit = 0 } = {}) {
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
if [ "$1" = "plugin" ] && [ "$2" = "uninstall" ]; then
  rm -f "${registry}"
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "install" ]; then
  if [ "${installExit}" != "0" ]; then
    printf 'install failed\\n' >&2
    exit ${installExit}
  fi
  mkdir -p "${cacheRoot}/${SOURCE_VERSION}/.claude-plugin"
  printf '{"name":"dhpk","version":"%s"}\\n' "${SOURCE_VERSION}" > "${cacheRoot}/${SOURCE_VERSION}/.claude-plugin/plugin.json"
  mkdir -p "$(dirname "${registry}")"
  printf '{"version":2,"plugins":{"dhpk@dhpk":[{"scope":"user","installPath":"%s","version":"%s"}]}}\\n' "${cacheRoot}/${SOURCE_VERSION}" "${SOURCE_VERSION}" > "${registry}"
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "update" ]; then
  exit 0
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

test('update --reset offers no purge when the only Cursor cache is current', () => {
  const env = setup('cursor-current');
  claudeStub(env);
  const current = path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'current');
  writeJson(path.join(current, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
  const result = runCli([
    'cursor', 'update', '--reset', '--yes', '--project-root', env.project, '--json',
  ], env);
  const report = parseJson(result, 'current Cursor cache');
  assert.ok(report.rows.some((row) => row.kept.some((entry) => entry.path === current)));
  assert.ok(!report.hostActions.some((item) => item.surface === 'cursor'), JSON.stringify(report.hostActions));
});

test('update --reset without --purge leaves the Cursor marketplace cache byte-identical', () => {
  const env = setup('cursor-keep');
  claudeStub(env);
  const stale = path.join(env.home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk', 'stalehash');
  writeJson(path.join(stale, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: OLD_A });
  const before = snapshotTree(path.join(env.home, '.cursor'));

  const result = runCli([
    'cursor', 'update', '--reset', '--yes',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  assert.strictEqual(snapshotTree(path.join(env.home, '.cursor')), before);
  const report = parseJson(result, 'cursor reset no purge');
  const text = `${result.stdout}\n${JSON.stringify(report)}`;
  assert.match(text, /host-owned|marketplace cache|--purge/i);
  const action = report.hostActions.find((item) => item.surface === 'cursor');
  assert.ok(action, JSON.stringify(report.hostActions));
  assert.ok(
    action.action.includes(`dhpk-install cursor update --reset --purge --yes --project-root ${env.project}`),
    action.action,
  );
});

test('update --reset --purge --yes removes only non-target dhpk marketplace cache dirs', () => {
  const env = setup('cursor-purge');
  claudeStub(env);
  const cacheRoot = path.join(env.home, '.cursor', 'plugins', 'cache');
  const oldA = path.join(cacheRoot, 'dhpk', 'dhpk', 'hash-a');
  const oldB = path.join(cacheRoot, 'dhpk', 'dhpk', 'hash-b');
  const current = path.join(cacheRoot, 'dhpk', 'dhpk', 'hash-current');
  const foreign = path.join(cacheRoot, 'other-plugin', 'other-plugin', '1.0.0');
  writeJson(path.join(oldA, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: OLD_A });
  writeJson(path.join(oldB, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: OLD_B });
  writeJson(path.join(current, '.claude-plugin', 'plugin.json'), { name: 'dhpk', version: SOURCE_VERSION });
  writeJson(path.join(foreign, '.claude-plugin', 'plugin.json'), { name: 'other-plugin', version: '1.0.0' });

  const result = runCli([
    'cursor', 'update', '--reset', '--purge', '--yes',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 64, result.stderr);
  parseJson(result, 'cursor purge');
  assert.strictEqual(fs.existsSync(oldA), false);
  assert.strictEqual(fs.existsSync(oldB), false);
  assert.strictEqual(fs.existsSync(current), true);
  assert.strictEqual(fs.existsSync(foreign), true);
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

test('failed reinstall after cache removal reports BLOCKED with the rollback restore command', () => {
  const env = setup('reinstall-fail');
  claudeStub(env, { installExit: 7 });
  const fixture = seedClaudeResetFixture(env);

  const result = runCli([
    'claude', 'update', '--reset', '--yes', '--scope', 'user',
    '--project-root', env.project, '--json',
  ], env);
  assert.notStrictEqual(result.status, 0, result.stderr || result.stdout);
  const report = parseJson(result, 'reinstall fail');
  assert.strictEqual(report.verdict || report.lifecycle && report.lifecycle.verdict, 'BLOCKED');
  const text = `${result.stdout}\n${result.stderr}\n${JSON.stringify(report)}`;
  assert.match(text, /rollback/);
  const removed = listedPaths(report);
  assert.ok(removed.some((item) => item.includes(OLD_A)) || !fs.existsSync(fixture.oldA), JSON.stringify(report));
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
  const usedByThisProject = writeClaudeCache(env.home, '0.0.3');
  writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'dhpk@dhpk': [
        { scope: 'user', installPath: replaced, version: OLD_A },
        { scope: 'project', projectPath: env.project, installPath: usedByThisProject, version: '0.0.3' },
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

test('update --reset reinstalls the recorded copy mode and added skills unless --mode is given', () => {
  const env = setup('recorded-selection');
  installCursorCopy(env);
  const agent = path.join(env.project, '.cursor', 'agents', 'harness-reviser.md');
  const receipt = () => JSON.parse(fs.readFileSync(path.join(env.project, '.cursor', '.dhpk-installed.json'), 'utf8'));

  const kept = projectSyncReset(env, '--yes');
  assert.strictEqual(kept.report.rows[0].result, 'RESET', JSON.stringify(kept.report.rows));
  assert.strictEqual(receipt().mode, 'copy');
  assert.ok(fs.lstatSync(agent).isFile());
  assert.ok(fs.existsSync(path.join(env.project, '.cursor', 'skills', 'harness-setup', 'SKILL.md')));

  projectSyncReset(env, '--yes', ['--mode', 'symlink']);
  assert.strictEqual(receipt().mode, 'symlink');
  assert.ok(fs.lstatSync(agent).isSymbolicLink());
});

test('update --reset is blocked by a replaced skill link in the dry run and the real run', () => {
  const env = setup('changed-link');
  installCursorCopy(env);
  const link = path.join(env.project, '.cursor', 'skills', 'change-verdict');
  fs.rmSync(link, { recursive: true });
  fs.mkdirSync(link);
  const before = snapshotTree(env.project);

  for (const mode of ['--dry-run', '--yes']) {
    const { status, report } = projectSyncReset(env, mode);
    assert.deepStrictEqual([status, report.verdict, report.rows[0].result], [2, 'BLOCKED', 'BLOCKED'], mode);
    assert.strictEqual(snapshotTree(env.project), before, mode);
  }
});

test('update --reset from another source leaves out a recorded skill that the source cannot install', () => {
  const env = setup('other-source');
  installCursorCopy(env);
  const source = path.join(env.root, 'other-source');
  for (const entry of ['.claude-plugin', 'agents', 'cursor', 'docs', 'manifests', 'rules', 'scripts', 'skills']) {
    fs.cpSync(path.join(ROOT, entry), path.join(source, entry), { recursive: true });
  }
  const inventoryFile = path.join(source, 'manifests', 'distribution-inventory.json');
  const inventory = JSON.parse(fs.readFileSync(inventoryFile, 'utf8'));
  inventory.skills.find((skill) => skill.id === 'harness-setup').lifecycle = 'deprecated';
  writeJson(inventoryFile, inventory);

  const { report } = projectSyncReset(env, '--yes', ['--source', source]);
  assert.strictEqual(report.rows[0].result, 'RESET', JSON.stringify(report.rows));
  const receipt = JSON.parse(fs.readFileSync(path.join(env.project, '.cursor', '.dhpk-installed.json'), 'utf8'));
  assert.strictEqual(receipt.mode, 'copy');
});

test('the reset and uninstall dry runs do not stop at a Host receipt that the real run replaces', () => {
  const env = setup('damaged-receipt');
  installCursorCopy(env);
  const hostReceipt = path.join(env.project, '.cursor', '.dhpk-installed.json');
  const sharedReceipt = path.join(env.project, '.agents', '.dhpk-installed.json');
  const original = fs.readFileSync(hostReceipt, 'utf8');
  const dryRuns = () => {
    const uninstall = runCli(['cursor', 'uninstall', '--dry-run', '--project-root', env.project, '--json'], env);
    return [projectSyncReset(env, '--dry-run').report.rows[0].result, uninstall.status];
  };

  const { fingerprint_algorithm: _omitted, ...unmarked } = JSON.parse(original);
  for (const damaged of [JSON.stringify(unmarked), '{broken']) {
    fs.writeFileSync(hostReceipt, damaged);
    assert.deepStrictEqual(dryRuns(), ['BLOCKED', 0], damaged.slice(0, 80));
  }
  fs.writeFileSync(hostReceipt, JSON.stringify({ ...JSON.parse(original), profileId: 'minimal' }));
  assert.deepStrictEqual(dryRuns(), ['PLANNED', 0], 'profileId minimal');
  fs.writeFileSync(hostReceipt, original);
  const shared = fs.readFileSync(sharedReceipt, 'utf8');
  fs.writeFileSync(sharedReceipt, '{broken');
  assert.deepStrictEqual(dryRuns(), ['BLOCKED', 2]);

  fs.writeFileSync(sharedReceipt, shared);
  fs.writeFileSync(hostReceipt, JSON.stringify({ ...JSON.parse(original), profileId: 'minimal' }));
  assert.strictEqual(projectSyncReset(env, '--yes').report.rows[0].result, 'RESET');
});

test('update --reset dry-run reports BLOCKED when reinstall fails after uninstall', () => {
  const env = setup('reinstall-blocked');
  const installed = runCli(['codex-sync', 'install', '--mode', 'copy', '--project-root', env.project, '--yes', '--json'], env);
  assert.strictEqual(installed.status, 0, installed.stdout);
  writeStub(env.binDir, 'codex', [
    '#!/bin/sh',
    'if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then',
    `  printf '{"installed":[{"pluginId":"dhpk@dhpk","enabled":true,"version":"%s"}]}\\n'`,
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n').replace('%s', SOURCE_VERSION));
  const before = snapshotTree(env.project);

  const dry = runCli(['codex-sync', 'update', '--reset', '--dry-run', '--project-root', env.project, '--json'], env);
  const dryReport = parseJson(dry, 'reset reinstall-blocked dry-run');
  assert.strictEqual(dry.status, 2);
  assert.strictEqual(dryReport.verdict, 'BLOCKED');
  assert.deepStrictEqual([dryReport.rows[0].result, dryReport.rows[0].reasonCode], ['BLOCKED', 'CODEX_NATIVE_PLUGIN_ENABLED']);
  assert.ok(dryReport.rows[0].restoreCommand);
  assert.strictEqual(snapshotTree(env.project), before);

  const real = runCli(['codex-sync', 'update', '--reset', '--yes', '--project-root', env.project, '--json'], env);
  const realReport = parseJson(real, 'reset reinstall-blocked yes');
  assert.strictEqual(real.status, 2);
  assert.strictEqual(realReport.verdict, 'BLOCKED');
  assert.deepStrictEqual([realReport.rows[0].result, realReport.rows[0].reasonCode], ['BLOCKED', 'CODEX_NATIVE_PLUGIN_ENABLED']);
  assert.ok(realReport.rows[0].restoreCommand);
});

test('update --reset reports BLOCKED UNOWNED_COLLISION when receipt is deleted or a managed file is edited', () => {
  const { shellWord } = require('../scripts/lib/project-sync-command');
  for (const surface of ['codex-sync', 'cursor']) {
    const env = setup(`reset-missing-receipt-${surface}`);
    env.project = path.join(env.root, 'project dir');
    fs.mkdirSync(path.join(env.project, '.git'), { recursive: true });
    const hostDir = surface === 'codex-sync' ? '.codex' : '.cursor';
    const installed = runCli([surface, 'install', '--mode', 'copy', '--project-root', env.project, '--yes', '--json'], env);
    assert.strictEqual(installed.status, 0, installed.stdout);
    const receiptFile = path.join(env.project, hostDir, '.dhpk-installed.json');
    const firstAgent = Object.values(JSON.parse(fs.readFileSync(receiptFile, 'utf8')).managed_entries.agents)[0].destination;
    const sampleFile = path.join(env.project, hostDir, firstAgent);
    const sampleContent = fs.readFileSync(sampleFile, 'utf8');
    fs.rmSync(receiptFile);

    const beforeDry = snapshotTree(env.project);
    const dry = runCli([surface, 'update', '--reset', '--dry-run', '--project-root', env.project, '--json'], env);
    const dryReport = parseJson(dry, `reset missing receipt dry ${surface}`);
    assert.strictEqual(snapshotTree(env.project), beforeDry);
    assert.strictEqual(dry.status, 2, `${surface} dry status`);
    assert.strictEqual(dryReport.verdict, 'BLOCKED');
    assert.strictEqual(dryReport.restoreCommand, null);
    assert.strictEqual(dryReport.mutation.performed, false);
    assert.strictEqual(dryReport.rows[0].result, 'BLOCKED');
    assert.strictEqual(dryReport.rows[0].reasonCode, 'UNOWNED_COLLISION');
    assert.strictEqual(dryReport.rows[0].newVersion, SOURCE_VERSION);
    assert.strictEqual(dryReport.rows[0].restoreCommand, undefined);
    const expectedPlan = `dhpk-install ${surface} plan --project-root ${shellWord(env.project)}`;
    assert.ok(dryReport.rows[0].reason.includes(expectedPlan), dryReport.rows[0].reason);

    const real = runCli([surface, 'update', '--reset', '--yes', '--project-root', env.project, '--json'], env);
    const realReport = parseJson(real, `reset missing receipt real ${surface}`);
    assert.strictEqual(real.status, 2, `${surface} real status`);
    assert.strictEqual(realReport.verdict, 'BLOCKED');
    assert.strictEqual(realReport.restoreCommand, null);
    assert.strictEqual(realReport.mutation.performed, true);
    assert.strictEqual(realReport.rows[0].result, 'BLOCKED');
    assert.strictEqual(realReport.rows[0].reasonCode, 'UNOWNED_COLLISION');
    assert.strictEqual(realReport.rows[0].newVersion, SOURCE_VERSION);
    assert.strictEqual(realReport.rows[0].restoreCommand, undefined);
    assert.ok(realReport.rows[0].reason.includes(expectedPlan), realReport.rows[0].reason);
    assert.strictEqual(fs.readFileSync(sampleFile, 'utf8'), sampleContent);
  }

  const env = setup('reset-edited-file');
  const installed = runCli(['codex-sync', 'install', '--mode', 'copy', '--project-root', env.project, '--yes', '--json'], env);
  assert.strictEqual(installed.status, 0, installed.stdout);
  const receipt = JSON.parse(fs.readFileSync(path.join(env.project, '.codex', '.dhpk-installed.json'), 'utf8'));
  const entries = Object.values(receipt.managed_entries.agents);
  const editedPath = path.join(env.project, '.codex', entries[0].destination);
  const untouchedOther = path.join(env.project, '.codex', entries[1].destination);
  fs.writeFileSync(editedPath, 'local edit\n');
  fs.rmSync(untouchedOther);

  const dry = runCli(['codex-sync', 'update', '--reset', '--dry-run', '--project-root', env.project, '--json'], env);
  const dryReport = parseJson(dry, 'reset edited file dry');
  assert.strictEqual(dry.status, 2);
  assert.deepStrictEqual([dryReport.rows[0].result, dryReport.rows[0].reasonCode], ['BLOCKED', 'UNOWNED_COLLISION']);
  assert.match(dryReport.rows[0].reason, /^1 unowned entry/);
  assert.strictEqual(fs.existsSync(untouchedOther), false);

  const real = runCli(['codex-sync', 'update', '--reset', '--yes', '--project-root', env.project, '--json'], env);
  const realReport = parseJson(real, 'reset edited file real');
  assert.strictEqual(real.status, 2);
  assert.strictEqual(realReport.verdict, 'BLOCKED');
  assert.strictEqual(realReport.mutation.performed, true);
  assert.strictEqual(realReport.rows[0].result, 'BLOCKED');
  assert.strictEqual(realReport.rows[0].reasonCode, 'UNOWNED_COLLISION');
  assert.strictEqual(realReport.rows[0].newVersion, SOURCE_VERSION);
  assert.strictEqual(realReport.rows[0].restoreCommand, undefined);
  assert.strictEqual(fs.readFileSync(editedPath, 'utf8'), 'local edit\n');
  assert.strictEqual(fs.existsSync(untouchedOther), true, 'other managed entries must be reinstalled');
});

test('a blocked reset prints its reason and the plan command without --json', () => {
  const env = setup('reset-text');
  assert.strictEqual(runCli(['codex-sync', 'install', '--project-root', env.project, '--yes', '--json'], env).status, 0);
  fs.rmSync(path.join(env.project, '.codex', '.dhpk-installed.json'));
  for (const mode of ['--dry-run', '--yes']) {
    const result = runCli(['codex-sync', 'update', '--reset', mode, '--project-root', env.project], env);
    assert.strictEqual(result.status, 2, mode);
    assert.match(result.stdout, /^codex-sync\t.*\tBLOCKED$/m, mode);
    assert.match(result.stderr, /^dhpk-install: UNOWNED_COLLISION: \d+ unowned entries .*dhpk-install codex-sync plan --project-root /m, mode);
  }
});

test('a collision row does not hide the restore command of a later failed reinstall', () => {
  const env = setup('reset-restore');
  for (const surface of ['codex-sync', 'cursor']) {
    assert.strictEqual(runCli([surface, 'install', '--mode', 'copy', '--project-root', env.project, '--yes', '--json'], env).status, 0);
  }
  const agents = JSON.parse(fs.readFileSync(path.join(env.project, '.codex', '.dhpk-installed.json'), 'utf8')).managed_entries.agents;
  fs.writeFileSync(path.join(env.project, '.codex', Object.values(agents)[0].destination), 'local edit\n');
  const cursorReceipt = path.join(env.project, '.cursor', '.dhpk-installed.json');
  let cursorRemoved = false;
  const report = runLifecycle(env, ['update', '--all', '--reset', '--yes'], {
    installerHooks: {
      afterStep(step) {
        if (cursorRemoved && step === 1) throw new Error('cursor reinstall fails');
        cursorRemoved = cursorRemoved || !fs.existsSync(cursorReceipt);
      },
    },
  });
  const row = (surface) => report.rows.find((item) => item.surface === surface);
  assert.strictEqual(row('codex-sync').reasonCode, 'UNOWNED_COLLISION');
  assert.match(row('cursor').restoreCommand, /^dhpk-install cursor rollback /);
  assert.strictEqual(report.restoreCommand, row('cursor').restoreCommand);
});

test('update --reset dry-run inspects Claude skills directory alias on the real project root', () => {
  const env = setup('reset-alias-f5');
  const installed = runCli(['codex-sync', 'install', '--mode', 'copy', '--project-root', env.project, '--yes', '--json'], env);
  assert.strictEqual(installed.status, 0, installed.stdout);
  fs.mkdirSync(path.join(env.project, '.claude'), { recursive: true });
  fs.symlinkSync(path.join('..', '.agents', 'skills'), path.join(env.project, '.claude', 'skills'));
  writeJson(path.join(env.project, '.claude', 'settings.json'), { enabledPlugins: { 'dhpk@dhpk': true } });
  writeJson(path.join(env.home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { 'dhpk@dhpk': [{ scope: 'project', projectPath: env.project, installPath: path.join(env.home, 'cache'), version: SOURCE_VERSION }] },
  });
  writeStub(env.binDir, 'codex', [
    '#!/bin/sh',
    'if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then',
    `  printf '{"installed":[{"pluginId":"dhpk@dhpk","enabled":true,"version":"${SOURCE_VERSION}"}]}\\n'`,
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  const before = snapshotTree(env.project);

  const dry = runCli(['codex-sync', 'update', '--reset', '--dry-run', '--project-root', env.project, '--json'], env);
  const dryReport = parseJson(dry, 'reset alias dry');
  assert.strictEqual(snapshotTree(env.project), before);
  const real = runCli(['codex-sync', 'update', '--reset', '--yes', '--project-root', env.project, '--json'], env);
  const realReport = parseJson(real, 'reset alias real');

  assert.strictEqual(dry.status, 2);
  assert.strictEqual(real.status, 2);
  assert.deepStrictEqual(
    [dryReport.rows[0].result, dryReport.rows[0].reasonCode],
    [realReport.rows[0].result, realReport.rows[0].reasonCode],
  );
  assert.strictEqual(dryReport.rows[0].reasonCode, 'CLAUDE_SKILLS_DIRECTORY_ALIAS');
});

test('missing ledger blocks reset before uninstall and prints the same recovery for preview and apply', () => {
  const env = setup('missing-ledger');
  assert.strictEqual(runLifecycle(env, ['cursor', 'install', '--mode', 'copy', '--yes']).exitCode, 0);
  fs.unlinkSync(path.join(env.project, '.agents', '.dhpk-installed.json'));
  const args = ['cursor', 'update', '--reset'];
  const dry = runLifecycle(env, [...args, '--dry-run']);
  const real = runLifecycle(env, [...args, '--yes']);
  assert.deepStrictEqual(dry.rows, real.rows);
  assert.strictEqual(real.rows[0].restoreCommand, undefined);
  assert.deepStrictEqual(real.remediation, real.rows[0].remediation);
  const text = runCli([...args, '--yes', '--project-root', env.project], env);
  assert.strictEqual(text.status, 2);
  assert.ok(text.stdout.includes(real.remediation[0].command));
  assert.ok(!text.stdout.includes('restore:'));
});

test('a reset without the ledger that the preview blocks on an unowned entry reports no change', () => {
  const env = setup('missing-ledger-collision');
  const installed = runCli(['codex-sync', 'install', '--mode', 'copy', '--project-root', env.project, '--yes', '--json'], env);
  assert.strictEqual(installed.status, 0, installed.stdout);
  fs.rmSync(path.join(env.project, '.agents'), { recursive: true });
  fs.appendFileSync(path.join(env.project, '.codex', 'agents', 'architect.toml'), 'local edit\n');
  const before = snapshotTree(env.project);

  const args = ['codex-sync', 'update', '--reset'];
  const dry = runLifecycle(env, [...args, '--dry-run']);
  const real = runLifecycle(env, [...args, '--yes']);

  assert.strictEqual(snapshotTree(env.project), before);
  assert.strictEqual(real.exitCode, 2);
  assert.strictEqual(real.rows[0].reasonCode, 'UNOWNED_COLLISION');
  assert.deepStrictEqual(dry.rows, real.rows);
  assert.strictEqual(real.mutation.performed, false);
  assert.strictEqual(real.rows[0].newVersion, real.rows[0].oldVersion);
  assert.strictEqual(real.rows[0].restoreCommand, undefined);
});

run('dhpk-install-update-reset');
