'use strict';

// The project of a run is larger than its working directory: a command started
// in a subdirectory must not start a program that the rest of the project
// supplies. Covers the dhpk-install commands and the launchers in bin/, each
// with real directories, a temporary HOME and stub programs.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dhpk-install.js');
const BIN = path.join(ROOT, 'bin');
const LAUNCHERS = ['dhpk', 'dhpk-install', 'dhpk-distribution'];
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function makeDir(...parts) {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeExecutable(file, body) {
  makeDir(path.dirname(file));
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

function link(target, at) {
  makeDir(path.dirname(at));
  fs.symlinkSync(target, at);
  return at;
}

function logged(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

// Only these tools, so that nothing installed on this machine takes part.
function toolBin(base) {
  const bin = makeDir(base, 'tools');
  for (const name of ['bash', 'sh', 'git', 'readlink', 'dirname', 'cat', 'mktemp', 'rm', 'uname']) {
    const source = ['/usr/bin', '/bin'].map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file));
    assert.ok(source, `system tool not found: ${name}`);
    link(source, path.join(bin, name));
  }
  return bin;
}

// <home>/work/project is a repository; <globalBin> holds the real Host CLIs.
function fixture() {
  const base = fs.realpathSync(makeTempDir('dhpk-project-root-'));
  const home = makeDir(base, 'home');
  const project = makeDir(home, 'work', 'project');
  makeDir(project, '.git');
  const sub = makeDir(project, 'sub');
  const app = makeDir(project, 'packages', 'app');
  const marker = path.join(base, 'project-ran.log');
  const globalLog = path.join(base, 'global.log');
  const globalBin = makeDir(base, 'global', 'bin');
  for (const name of ['claude', 'codex', 'grok', 'agy']) writeGlobal(path.join(globalBin, name), globalLog, name);
  const nodeBin = makeDir(base, 'nodebin');
  link(process.execPath, path.join(nodeBin, 'node'));
  return { base, home, project, sub, app, marker, globalLog, globalBin, nodeBin, tools: toolBin(base) };
}

function writeGlobal(file, log, name) {
  return writeExecutable(file, `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> '${log}'\n`
    + 'case "$*" in "plugin list --json") printf "[]" ;; esac\nexit 0\n');
}

function plant(directory, marker, names) {
  for (const name of names) {
    writeExecutable(path.join(directory, name), `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> '${marker}'\nexit 0\n`);
  }
}

function environment(setup, entries) {
  return {
    HOME: setup.home,
    XDG_STATE_HOME: path.join(setup.base, 'state'),
    TMPDIR: process.env.TMPDIR || '/tmp',
    PATH: entries.join(':'),
  };
}

function seedClaudeInstall(setup) {
  const installPath = path.join(setup.home, '.claude', 'plugins', 'cache', 'dhpk', 'dhpk', '0');
  makeDir(installPath, '.claude-plugin');
  fs.writeFileSync(path.join(installPath, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'dhpk', version: '0.0.1' }));
  fs.writeFileSync(path.join(setup.home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2, plugins: { 'dhpk@dhpk': [{ scope: 'user', version: '0.0.1', installPath }] },
  }));
}

const COMMANDS = [
  ['update', '--all', '--yes'],
  ['claude', 'update', '--reset', '--dry-run'],
  ['status', '--all'],
  ['verify', '--consumer-probe'],
];

function runCommands(setup, cwd, entries, extra = []) {
  for (const command of COMMANDS) {
    const res = spawnSync(process.execPath, [CLI, ...command, ...extra], {
      cwd, env: environment(setup, entries), encoding: 'utf8', input: '', timeout: 120000,
    });
    assert.ok(res.status !== null, String(res.error));
    assert.strictEqual(logged(setup.marker), '', `${command.join(' ')} from ${cwd} ran a project program`);
  }
}

const HOST_NAMES = ['claude', 'codex', 'grok', 'agy'];

test('testCommands_FromSubdirectory_ProjectProgramNotStarted', () => {
  const setup = fixture();
  seedClaudeInstall(setup);
  plant(path.join(setup.project, 'bin'), setup.marker, HOST_NAMES);
  runCommands(setup, setup.sub, [path.join(setup.project, 'bin'), setup.globalBin, setup.nodeBin, setup.tools]);
  assert.match(logged(setup.globalLog), /^claude /m, 'the CLI outside the project is still used');
});

test('testCommands_FromWorkspacePackage_ProjectProgramNotStarted', () => {
  const setup = fixture();
  seedClaudeInstall(setup);
  plant(path.join(setup.project, 'node_modules', '.bin'), setup.marker, HOST_NAMES);
  runCommands(setup, setup.app, [
    path.join(setup.app, 'node_modules', '.bin'), path.join(setup.project, 'node_modules', '.bin'),
    setup.globalBin, setup.nodeBin, setup.tools,
  ]);
  assert.match(logged(setup.globalLog), /^claude /m);
});

test('testCommands_ProjectRootIsASubdirectory_ProjectProgramNotStarted', () => {
  const setup = fixture();
  seedClaudeInstall(setup);
  plant(path.join(setup.project, 'bin'), setup.marker, HOST_NAMES);
  const elsewhere = makeDir(setup.base, 'elsewhere');
  runCommands(setup, elsewhere, [path.join(setup.project, 'bin'), setup.globalBin, setup.nodeBin, setup.tools],
    ['--project-root', setup.sub]);
});

// The legitimate starts: the CLI is used.
function statusUsesClaude(setup, cwd, entries, extra = []) {
  fs.rmSync(setup.globalLog, { force: true });
  const res = spawnSync(process.execPath, [CLI, 'status', '--all', ...extra], {
    cwd, env: environment(setup, entries), encoding: 'utf8', timeout: 120000,
  });
  assert.ok(res.status !== null, String(res.error));
  assert.match(logged(setup.globalLog), /^claude plugin list/m, `claude not used from ${cwd} ${extra.join(' ')}\n${res.stdout}`);
}

test('testCommands_DotfilesRepositoryInHome_LocalBinStillUsed', () => {
  const setup = fixture();
  makeDir(setup.home, '.git');
  const localBin = makeDir(setup.home, '.local', 'bin');
  writeGlobal(path.join(localBin, 'claude'), setup.globalLog, 'claude');
  const entries = [localBin, setup.nodeBin, setup.tools];
  const plain = makeDir(setup.home, 'proj');
  statusUsesClaude(setup, plain, entries);
  statusUsesClaude(setup, setup.home, entries, ['--project-root', plain]);
  statusUsesClaude(setup, setup.sub, entries);
});

test('testCommands_RepositoryOutsideHome_GlobalCliUsed', () => {
  const setup = fixture();
  const repository = makeDir(setup.base, 'srv', 'repository');
  makeDir(repository, '.git');
  statusUsesClaude(setup, makeDir(repository, 'a'), [setup.globalBin, setup.nodeBin, setup.tools]);
});

// --- launchers ---------------------------------------------------------------

function launch(setup, argv, { cwd, entries }) {
  return spawnSync('/bin/bash', argv, {
    cwd, env: environment(setup, entries), encoding: 'utf8', input: '', timeout: 60000,
  });
}

test('testLaunchers_ProjectHelpersOnPath_NotStarted', () => {
  const setup = fixture();
  plant(path.join(setup.project, 'bin'), setup.marker, ['node', 'dirname', 'readlink']);
  const links = makeDir(setup.base, 'links');
  for (const name of LAUNCHERS) link(path.join(BIN, name), path.join(links, name));
  const entries = [path.join(setup.project, 'bin'), setup.nodeBin, setup.tools];
  for (const cwd of [setup.project, setup.sub]) {
    for (const directory of [BIN, links]) {
      for (const [name, args] of [['dhpk', ['--version']], ['dhpk-install', ['--help']], ['dhpk-distribution', ['--help']]]) {
        const res = launch(setup, [path.join(directory, name), ...args], { cwd, entries });
        assert.strictEqual(logged(setup.marker), '', `${name} from ${cwd} ran a project program`);
        assert.ok(res.status === 0 || res.status === 64, `${name}: ${res.status}\n${res.stderr}`);
      }
    }
  }
});

test('testLaunchers_DirectExecution_ProjectHelpersNotStarted', () => {
  const setup = fixture();
  plant(path.join(setup.project, 'bin'), setup.marker, ['node', 'dirname', 'readlink']);
  const res = spawnSync(path.join(BIN, 'dhpk-install'), ['--help'], {
    cwd: setup.sub, env: environment(setup, [path.join(setup.project, 'bin'), setup.nodeBin, setup.tools]), encoding: 'utf8',
  });
  assert.strictEqual(logged(setup.marker), '');
  assert.strictEqual(res.status, 0, res.stderr);
});

// The exit code and every reason, verdict and result that a command reports.
function diagnosis(res) {
  const found = [];
  const visit = (value) => {
    if (value === null || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (['reasonCode', 'verdict', 'result'].includes(key) && typeof item === 'string') found.push(`${key}=${item}`);
      visit(item);
    }
  };
  assert.ok(res.stdout.trim().startsWith('{'), `no report: ${res.status}\n${res.stdout}${res.stderr}`);
  visit(JSON.parse(res.stdout));
  return { status: res.status, found };
}

test('testDhpkInstall_ClaudeOnlyInsideProject_SameDiagnosisAsNode', () => {
  const setup = fixture();
  seedClaudeInstall(setup);
  plant(path.join(setup.project, 'bin'), setup.marker, ['claude', 'git', 'node', 'dirname', 'readlink']);
  const entries = [path.join(setup.project, 'bin'), setup.nodeBin, setup.tools];
  const commands = [['update', '--all'], ['status', '--all'], ['claude', 'update', '--reset', '--dry-run']];
  for (const cwd of [setup.project, setup.sub]) {
    for (const command of commands) {
      const argv = [...command, '--json'];
      const direct = spawnSync(process.execPath, [CLI, ...argv], {
        cwd, env: environment(setup, entries), encoding: 'utf8', input: '', timeout: 120000,
      });
      const launched = launch(setup, [path.join(BIN, 'dhpk-install'), ...argv], { cwd, entries });
      assert.deepStrictEqual(diagnosis(launched), diagnosis(direct), `${command.join(' ')} from ${cwd}`);
      assert.strictEqual(logged(setup.marker), '', `${command.join(' ')} from ${cwd} ran a project program`);
    }
  }
});

test('testDhpkCheck_ProjectGitOnPath_NotStarted', () => {
  const setup = fixture();
  const repository = makeDir(setup.base, 'checked');
  const git = spawnSync('git', ['init', '-q', repository], { encoding: 'utf8' });
  assert.strictEqual(git.status, 0, git.stderr);
  plant(path.join(repository, 'bin'), setup.marker, ['git']);
  const res = launch(setup, [path.join(BIN, 'dhpk'), 'check', 'js', '--staged'],
    { cwd: repository, entries: [path.join(repository, 'bin'), setup.nodeBin, setup.tools] });
  assert.ok(!/(^|\/)bin\/git (rev-parse|-C)/m.test(logged(setup.marker)), logged(setup.marker));
  assert.ok(res.status !== null, String(res.error));
});

test('testLaunchers_NodeOnlyInsideProject_ExitsWithMessage', () => {
  const setup = fixture();
  plant(path.join(setup.project, 'bin'), setup.marker, ['node']);
  for (const [name, args] of [['dhpk', ['--version']], ['dhpk-install', ['--help']], ['dhpk-distribution', ['--help']]]) {
    const res = launch(setup, [path.join(BIN, name), ...args],
      { cwd: setup.sub, entries: [path.join(setup.project, 'bin'), setup.tools] });
    assert.strictEqual(logged(setup.marker), '', name);
    assert.strictEqual(res.status, 127, `${name}: ${res.stderr}`);
    assert.match(res.stderr, /node was not found on PATH outside the project/, name);
  }
});

// A copy of the package, in a directory with spaces, whose scripts only answer.
function packageWithSpaces(setup) {
  const pkg = makeDir(setup.base, 'sp ace', 'the pkg');
  for (const name of LAUNCHERS) {
    writeExecutable(path.join(pkg, 'bin', name), fs.readFileSync(path.join(BIN, name), 'utf8'));
  }
  for (const script of ['dhpk-install.js', 'dhpk-distribution.js']) {
    makeDir(pkg, 'scripts');
    fs.writeFileSync(path.join(pkg, 'scripts', script), "process.stdout.write('started\\n');\n");
  }
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(pkg, 'package.json'));
  return pkg;
}

function expectVersion(setup, argv, options) {
  const res = launch(setup, argv, options);
  assert.strictEqual(res.status, 0, `${argv.join(' ')}: ${res.stderr}`);
  assert.strictEqual(res.stdout, `${VERSION}\n`);
}

test('testLaunchers_DocumentedWaysToStart_StillWork', () => {
  const setup = fixture();
  const links = makeDir(setup.home, '.local', 'bin');
  makeDir(setup.home, '.git');
  link(path.relative(links, path.join(BIN, 'dhpk')), path.join(links, 'dhpk'));
  const shim = writeExecutable(path.join(setup.base, 'shim', 'dhpk'), `#!/bin/sh\nexec "${path.join(BIN, 'dhpk')}" "$@"\n`);
  const entries = [links, setup.nodeBin, setup.tools];
  for (const cwd of [setup.sub, setup.home]) {
    expectVersion(setup, ['-c', 'dhpk --version'], { cwd, entries });
    expectVersion(setup, [shim, '--version'], { cwd, entries });
    expectVersion(setup, [path.join(BIN, 'dhpk'), '--version'], { cwd, entries });
  }
  expectVersion(setup, ['dhpk', '--version'], { cwd: BIN, entries });
  const pkg = packageWithSpaces(setup);
  expectVersion(setup, [path.join(pkg, 'bin', 'dhpk'), '--version'], { cwd: setup.sub, entries });
  for (const args of [['install'], ['distribution']]) {
    const res = launch(setup, [path.join(pkg, 'bin', 'dhpk'), ...args], { cwd: setup.sub, entries });
    assert.strictEqual(res.stdout, 'started\n', `${args[0]}: ${res.stderr}`);
  }
});

// The commands of the user keep the PATH of the user: only the launcher's own
// tools come from the filtered one. The stand-in scripts report what they get.
test('testDhpkCommandsOfTheUser_PathNotChanged', () => {
  const setup = fixture();
  const pkg = packageWithSpaces(setup);
  const report = "const { spawnSync } = require('node:child_process');\n"
    + "const found = spawnSync('/bin/sh', ['-c', 'command -v project-tool'], { encoding: 'utf8' });\n"
    + 'process.stdout.write(`${process.env.PATH}\\n${found.stdout}`);\n';
  makeDir(pkg, 'scripts', 'lib');
  const commands = [
    [['run', '--', 'project-tool'], 'lib/dhpk-run.js'], [['project', 'srt'], 'lib/dhpk-project-srt.js'],
    [['harness'], 'dhpk-harness.js'], [['check', 'paths'], 'lib/dhpk-check-paths.js'],
  ];
  const projectBin = path.join(setup.project, 'node_modules', '.bin');
  plant(projectBin, setup.marker, ['project-tool']);
  const entries = [projectBin, setup.nodeBin, setup.tools];
  for (const [args, script] of commands) {
    fs.writeFileSync(path.join(pkg, 'scripts', script), report);
    const res = launch(setup, [path.join(pkg, 'bin', 'dhpk'), ...args], { cwd: setup.project, entries });
    assert.strictEqual(res.stdout, `${entries.join(':')}\n${path.join(projectBin, 'project-tool')}\n`,
      `${args.join(' ')}: ${res.stderr}`);
  }
});

test('testLaunchers_NodeFromVersionManagers_Used', () => {
  const setup = fixture();
  const { home, base } = setup;
  const node = process.execPath;
  const nvm = link(node, path.join(home, '.nvm', 'versions', 'node', 'v1', 'bin', 'node'));
  writeExecutable(path.join(home, '.local', 'share', 'mise', 'mise'), `#!/bin/sh\nexec '${node}' "$@"\n`);
  const mise = link('../mise', path.join(home, '.local', 'share', 'mise', 'shims', 'node'));
  const asdf = writeExecutable(path.join(home, '.asdf', 'shims', 'node'), `#!/usr/bin/env bash\nexec '${node}' "$@"\n`);
  link(node, path.join(base, 'brew', 'Cellar', 'node', '1', 'bin', 'node'));
  const brew = link('../Cellar/node/1/bin/node', path.join(base, 'brew', 'bin', 'node'));
  for (const file of [nvm, mise, asdf, brew]) {
    expectVersion(setup, [path.join(BIN, 'dhpk'), '--version'], { cwd: setup.sub, entries: [path.dirname(file), setup.tools] });
  }
});

run('host-cli-project-root');
