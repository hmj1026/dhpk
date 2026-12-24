'use strict';

const { test, run, assert } = require('./_lib/tinytest');
require('./_lib/ungated-installer');

// js-projection-journal stage 5 (task 5.1): install-codex-skills.sh and
// install-cursor-harness.sh only parse options and exec the JS installer. The
// golden table in tests/install-shell-entry-parity.test.js pins what they do;
// this pins what they are.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fakePlugin } = require('./_lib/shared-projection-plugin');
const { CODEX_STUB_BIN } = require('./_lib/install-codex-skills-fixtures');
const { installerModuleIds, REPO_ROOT } = require('../scripts/lib/installer-modules');

const HOOKS = path.join(__dirname, '..', 'scripts', 'hooks');
const SCRIPTS = { codex: path.join(HOOKS, 'install-codex-skills.sh'), cursor: path.join(HOOKS, 'install-cursor-harness.sh') };

// The installer modules a packaged Skill ships, copied under `root` at their scripts/ paths.
function copyInstallerModules(root) {
  for (const id of installerModuleIds()) {
    fs.mkdirSync(path.dirname(path.join(root, id)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, id), path.join(root, id));
  }
}
// The usage block names only the kept actions of the retired project sync.
const FLAGS = ['--uninstall', '--recover', '--plan', '--json'];

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

for (const [host, script] of Object.entries(SCRIPTS)) {
  test(`testShell_${host}_isUnder150LinesAndMentionsNoPython`, () => {
    const text = fs.readFileSync(script, 'utf8');
    assert.ok(text.split('\n').length <= 150, `${path.basename(script)} has ${text.split('\n').length} lines`);
    assert.doesNotMatch(text, /python/i);
  });

  test(`testShell_${host}_helpPrintsTheWholeUsageBlock`, () => {
    const result = spawnSync('bash', [script, '--help'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n').filter((line) => line.length > 0);
    // Every printed line is a header comment line, in order, from the file's second line.
    const header = fs.readFileSync(script, 'utf8').split('\n').slice(1);
    const comment = header.slice(0, header.indexOf(''));
    assert.deepStrictEqual(lines, comment, 'help must print the complete header comment block');
    for (const flag of FLAGS) assert.ok(result.stdout.includes(flag), `help must name ${flag}`);
    assert.match(lines[0], new RegExp(`^# ${path.basename(script)} — `));
  });
}

// A checkout and a packaged copy both run install-adapters/codex-cli.js from the
// scripts/lib/ beside the script. Either way, node is all it needs.
test('testShell_codex_runsTheEntryBesideItAndNeedsOnlyNode', () => {
  const root = tempDir('dhpk-thin-packaged-');
  const plugin = fakePlugin();
  const project = tempDir('dhpk-thin-project-');
  const bin = tempDir('dhpk-thin-bin-');
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const lib = path.join(root, 'scripts', 'lib');
    fs.mkdirSync(lib, { recursive: true });
    fs.copyFileSync(SCRIPTS.codex, path.join(lib, 'install-codex-skills.sh'));
    // An entry that proves it was the one executed.
    fs.mkdirSync(path.join(lib, 'install-adapters'));
    fs.writeFileSync(path.join(lib, 'install-adapters', 'codex-cli.js'), 'process.stdout.write("entry beside the script ran\\n");\n');
    for (const tool of ['bash', 'dirname', 'sed', 'node']) {
      const found = tool === 'node' ? process.execPath : spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
      fs.symlinkSync(found, path.join(bin, tool));
    }
    const result = spawnSync('bash', [path.join(lib, 'install-codex-skills.sh'), '--copy', '--force'], {
      cwd: project,
      env: { PATH: `${CODEX_STUB_BIN}:${bin}`, DHPK_INSTALLER_ROOT: plugin },
      encoding: 'utf8',
    });
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.strictEqual(result.stdout, 'entry beside the script ran\n');
  } finally {
    for (const directory of [root, plugin, project, bin]) fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('testShell_codex_withoutAnyInstallerEntry_failsWithExit2', () => {
  const root = tempDir('dhpk-thin-noentry-');
  const plugin = fakePlugin();
  const project = tempDir('dhpk-thin-noentry-project-');
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const lib = path.join(root, 'scripts', 'lib');
    fs.mkdirSync(lib, { recursive: true });
    fs.copyFileSync(SCRIPTS.codex, path.join(lib, 'install-codex-skills.sh'));
    const result = spawnSync('bash', [path.join(lib, 'install-codex-skills.sh'), '--copy', '--force'], {
      cwd: project,
      env: { ...process.env, PATH: `${CODEX_STUB_BIN}:${process.env.PATH}`, DHPK_INSTALLER_ROOT: plugin },
      encoding: 'utf8',
    });
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /the JS installer is not under scripts\/lib\/install-adapters/);
    assert.strictEqual(fs.existsSync(path.join(project, '.codex')), false);
  } finally {
    for (const directory of [root, plugin, project]) fs.rmSync(directory, { recursive: true, force: true });
  }
});

// A symlinked entry would let whatever it points at run as the installer.
test('testShell_codex_refusesASymlinkedEntry', () => {
  const root = tempDir('dhpk-thin-symlink-');
  const plugin = fakePlugin();
  const project = tempDir('dhpk-thin-symlink-project-');
  const marker = path.join(root, 'marker');
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const lib = path.join(root, 'scripts', 'lib');
    fs.mkdirSync(lib, { recursive: true });
    fs.copyFileSync(SCRIPTS.codex, path.join(lib, 'install-codex-skills.sh'));
    fs.writeFileSync(path.join(root, 'elsewhere.cjs'), `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    fs.mkdirSync(path.join(lib, 'install-adapters'));
    fs.symlinkSync(path.join(root, 'elsewhere.cjs'), path.join(lib, 'install-adapters', 'codex-cli.js'));
    const result = spawnSync('bash', [path.join(lib, 'install-codex-skills.sh'), '--copy', '--force'], {
      cwd: project,
      env: { ...process.env, PATH: `${CODEX_STUB_BIN}:${process.env.PATH}`, DHPK_INSTALLER_ROOT: plugin },
      encoding: 'utf8',
    });
    assert.strictEqual(result.status, 2, result.stderr);
    assert.match(result.stderr, /JS installer .* is a symlink/);
    assert.strictEqual(fs.existsSync(marker), false);
  } finally {
    for (const directory of [root, plugin, project]) fs.rmSync(directory, { recursive: true, force: true });
  }
});

// The Skill adapter vets the helper it runs; the installer entry beside it gets the same vetting.
test('testAdapter_refusesASymlinkedEntryBesideTheHelper', () => {
  const skill = tempDir('dhpk-thin-adapter-');
  const artifact = fakePlugin();
  const project = tempDir('dhpk-thin-adapter-project-');
  const marker = path.join(skill, 'marker');
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const scripts = path.join(skill, 'scripts');
    fs.mkdirSync(path.join(scripts, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'skills', 'harness-setup', 'scripts', 'install-codex-project.sh'), path.join(scripts, 'install-codex-project.sh'));
    fs.copyFileSync(SCRIPTS.codex, path.join(scripts, 'lib', 'install-codex-skills.sh'));
    fs.chmodSync(path.join(scripts, 'lib', 'install-codex-skills.sh'), 0o755);
    fs.writeFileSync(path.join(skill, 'elsewhere.cjs'), `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    fs.mkdirSync(path.join(scripts, 'lib', 'install-adapters'));
    fs.symlinkSync(path.join(skill, 'elsewhere.cjs'), path.join(scripts, 'lib', 'install-adapters', 'codex-cli.js'));
    const result = spawnSync('bash', [path.join(scripts, 'install-codex-project.sh'), '--source-artifact', artifact, '--copy', '--force'], {
      cwd: project,
      env: { ...process.env, PATH: `${CODEX_STUB_BIN}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /BLOCKED_RESOURCE_MISSING/);
    assert.strictEqual(fs.existsSync(marker), false);
    assert.strictEqual(fs.existsSync(path.join(project, '.codex')), false);
  } finally {
    for (const directory of [skill, artifact, project]) fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('testShell_codex_runsTheShippedModulesAsTheInstaller', () => {
  const root = tempDir('dhpk-thin-real-modules-');
  const plugin = fakePlugin();
  const project = tempDir('dhpk-thin-real-project-');
  try {
    fs.mkdirSync(path.join(project, '.git'));
    const lib = path.join(root, 'scripts', 'lib');
    fs.mkdirSync(lib, { recursive: true });
    fs.copyFileSync(SCRIPTS.codex, path.join(lib, 'install-codex-skills.sh'));
    copyInstallerModules(root);
    const result = spawnSync('bash', [path.join(lib, 'install-codex-skills.sh'), '--copy', '--force'], {
      cwd: project,
      env: { ...process.env, PATH: `${CODEX_STUB_BIN}:${process.env.PATH}`, DHPK_INSTALLER_ROOT: plugin },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.ok(fs.existsSync(path.join(project, '.codex', '.dhpk-installed.json')));
    assert.ok(fs.existsSync(path.join(project, '.agents', '.dhpk-installed.json')));
  } finally {
    for (const directory of [root, plugin, project]) fs.rmSync(directory, { recursive: true, force: true });
  }
});

run('install-shell-entry-thin');
