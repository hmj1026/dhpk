'use strict';

// Install the repository's Portable Core package (dist/plugin/) with the
// real Codex CLI in a temporary CODEX_HOME. Remove the staged marketplace
// and verify the installed skill files still match the package. CI can skip
// this live integration test when the CLI is unavailable.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');

function codexAvailable() {
  const res = spawnSync('codex', ['--version'], { encoding: 'utf8' });
  return res.status === 0;
}

function findSymlinks(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fp = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) found.push(fp);
    else if (entry.isDirectory()) found.push(...findSymlinks(fp));
  }
  return found;
}

function relativeFiles(dir) {
  const files = [];
  function visit(currentDir) {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const absolutePath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) visit(absolutePath);
      else if (entry.isFile()) files.push(path.relative(dir, absolutePath));
    }
  }
  visit(dir);
  return files.sort();
}

if (!codexAvailable()) {
  console.log('SKIP - codex CLI not found on PATH; codex-native-install-smoke requires a live codex binary');
  console.log('codex-native-install-smoke: 0/0 passed (skipped)');
  process.exit(0);
}

const portablePluginDir = path.join(ROOT, 'dist', 'plugin');
const portableManifest = JSON.parse(fs.readFileSync(path.join(portablePluginDir, '.codex-plugin', 'plugin.json'), 'utf8'));
const expectedSkillNames = fs.readdirSync(path.join(portablePluginDir, 'skills')).sort();

const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-codex-smoke-stage-'));
const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-codex-smoke-home-'));
const marketName = 'dhpk-smoke-market';
const pluginName = portableManifest.name;

process.on('exit', () => {
  for (const d of [stageRoot, codexHome]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function codex(args) {
  return spawnSync('codex', args, { encoding: 'utf8', env: { ...process.env, CODEX_HOME: codexHome } });
}

// Mirror the repository marketplace's relative path to the Portable Core.
const pluginDir = path.join(stageRoot, 'dist', 'plugin');
fs.mkdirSync(path.dirname(pluginDir), { recursive: true });
fs.cpSync(portablePluginDir, pluginDir, { recursive: true });

fs.mkdirSync(path.join(stageRoot, '.agents', 'plugins'), { recursive: true });
fs.writeFileSync(
  path.join(stageRoot, '.agents', 'plugins', 'marketplace.json'),
  JSON.stringify({
    name: marketName,
    plugins: [{ name: pluginName, source: { source: 'local', path: './dist/plugin' } }],
  }, null, 2)
);

const addMarket = codex(['plugin', 'marketplace', 'add', stageRoot]);
test('codex plugin marketplace add succeeds against the staged package', () => {
  assert.strictEqual(addMarket.status, 0, addMarket.stdout + addMarket.stderr);
});

const addPlugin = codex(['plugin', 'add', `${pluginName}@${marketName}`]);
test('codex plugin add installs the staged package', () => {
  assert.strictEqual(addPlugin.status, 0, addPlugin.stdout + addPlugin.stderr);
});

const installedRootMatch = /Installed plugin root: (.+)/.exec(addPlugin.stdout || '');
const installedRoot = installedRootMatch ? installedRootMatch[1].trim() : null;
// Machine-parseable evidence line for callers (e.g. consumer-gate.js) that
// capture this test's stdout to record the exact cache path in release
// evidence (task 3.3) without depending on the CLI's human-readable phrasing.
if (installedRoot) console.log(`CODEX_NATIVE_INSTALLED_ROOT=${installedRoot}`);

test('the CLI reports an installed cache root distinct from the staged source, inside the sandboxed CODEX_HOME', () => {
  assert.ok(installedRoot, `could not parse installed plugin root from:\n${addPlugin.stdout}`);
  assert.notStrictEqual(installedRoot, pluginDir);
  // Defense-in-depth: if `codex` ever silently ignored CODEX_HOME and fell
  // back to the real ~/.codex, this would still report SOME installed root —
  // assert it is actually inside our sandbox, not just "not the deleted stage
  // dir", so a broken sandbox fails loudly here instead of quietly installing
  // into the user's real Codex state.
  // Compare canonical spellings: the CLI may report the installed root
  // through its realpath while codexHome still carries the OS alias (e.g.
  // macOS's /var -> /private/var), which otherwise misclassifies a genuinely
  // contained path as outside the sandbox (issue #436).
  assert.ok(
    fs.realpathSync(installedRoot).startsWith(`${fs.realpathSync(codexHome)}${path.sep}`),
    `installed root '${installedRoot}' is not inside the sandboxed CODEX_HOME '${codexHome}'`
  );
});

// Verify the cache with the staged marketplace removed.
fs.rmSync(stageRoot, { recursive: true, force: true });

test('every expected Portable Core skill materialized as a real (non-symlink) file in the installed cache after the staged marketplace is deleted', () => {
  const installedSkillsDir = path.join(installedRoot, 'skills');
  assert.ok(fs.existsSync(installedSkillsDir), `installed skills/ directory missing at ${installedSkillsDir}`);

  const installedNames = fs.readdirSync(installedSkillsDir).sort();
  assert.deepStrictEqual(installedNames, expectedSkillNames, 'installed skill directory names must exactly match Portable Core');

  assert.deepStrictEqual(findSymlinks(installedRoot), [], 'installed cache must contain zero symlinks');

  for (const name of expectedSkillNames) {
    const skillMd = path.join(installedSkillsDir, name, 'SKILL.md');
    assert.ok(fs.existsSync(skillMd) && fs.statSync(skillMd).size > 0, `${name}/SKILL.md missing or empty in installed cache`);

    const sourceSkillDir = path.join(portablePluginDir, 'skills', name);
    const installedSkillDir = path.join(installedSkillsDir, name);
    const sourceFiles = relativeFiles(sourceSkillDir);
    const installedFiles = relativeFiles(installedSkillDir);
    assert.deepStrictEqual(installedFiles, sourceFiles, `${name}: installed relative file set must match Portable Core`);
    for (const relativePath of sourceFiles) {
      assert.deepStrictEqual(
        fs.readFileSync(path.join(installedSkillDir, relativePath)),
        fs.readFileSync(path.join(sourceSkillDir, relativePath)),
        `${name}/${relativePath}: installed bytes must match Portable Core`,
      );
    }
  }
});

run('codex-native-install-smoke');
