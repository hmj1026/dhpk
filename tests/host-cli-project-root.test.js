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
    TMPDIR: setup.base,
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

// The three commands of a start that names no root, with a Host CLI below the
// home directory. Returns what each start reported and whether it used the CLI.
const HOME_COMMANDS = [['update', '--all', '--dry-run'], ['claude', 'update', '--reset', '--dry-run'], ['status', '--all']];

function fromHomeOrAbove(setup, cwd, extra, check) {
  const entries = [path.join(setup.home, '.local', 'bin'), setup.nodeBin, setup.tools];
  const options = { cwd, env: environment(setup, entries), encoding: 'utf8', input: '', timeout: 120000 };
  for (const command of HOME_COMMANDS) {
    for (const [file, first] of [[process.execPath, [CLI]], ['/bin/bash', [path.join(BIN, 'dhpk-install')]]]) {
      fs.rmSync(setup.globalLog, { force: true });
      const res = spawnSync(file, [...first, ...command, '--json', ...extra], options);
      check(diagnosis(res), `${path.basename(first[0])} ${command.join(' ')} ${extra.join(' ')} from ${cwd}`);
    }
  }
}

test('testCommands_FromHomeOrAboveWithoutNamedRoot_CliBelowHomeUsed', () => {
  const setup = fixture();
  seedClaudeInstall(setup);
  writeGlobal(path.join(setup.home, '.local', 'bin', 'claude'), setup.globalLog, 'claude');
  const used = ({ status, found }, label) => {
    assert.match(logged(setup.globalLog), /^claude plugin list/m, `${label}: claude not used`);
    assert.ok(!found.includes('reasonCode=CLAUDE_TEXT_PROBE_FAILED'), `${label}: ${found.join(' ')}`);
    assert.strictEqual(status, 0, label);
  };
  const homeLink = link(setup.home, path.join(setup.base, 'home-link'));
  for (const cwd of [setup.home, homeLink, setup.base]) fromHomeOrAbove(setup, cwd, [], used);
  // A dotfiles repository in the home directory changes nothing.
  makeDir(setup.home, '.git');
  fromHomeOrAbove(setup, setup.home, [], used);
});

test('testCommands_HomeNamedAsProjectRoot_CliBelowHomeRefused', () => {
  const setup = fixture();
  seedClaudeInstall(setup);
  writeGlobal(path.join(setup.home, '.local', 'bin', 'claude'), setup.globalLog, 'claude');
  const refused = ({ status, found }, label) => {
    assert.strictEqual(logged(setup.globalLog), '', `${label}: claude was used`);
    assert.ok(found.includes('verdict=BLOCKED'), `${label}: ${found.join(' ')}`);
    if (label.includes('--reset')) {
      assert.strictEqual(status, 2, label);
      assert.ok(found.includes('reasonCode=CLAUDE_TEXT_PROBE_FAILED'), `${label}: ${found.join(' ')}`);
    }
  };
  for (const extra of [['--project-root', '.'], ['--project-root', setup.home]]) {
    fromHomeOrAbove(setup, setup.home, extra, refused);
  }
  // From an ordinary directory the named home directory is strict too.
  fromHomeOrAbove(setup, makeDir(setup.base, 'elsewhere'), ['--project-root', setup.home], refused);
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
      // `status` reports and exits 0; the two update commands exit 2. These
      // reports name the failed probe, not the lookup reason behind it.
      const { status, found } = diagnosis(direct);
      assert.strictEqual(status, command[0] === 'status' ? 0 : 2, `${command.join(' ')} from ${cwd}`);
      assert.ok(found.includes('verdict=BLOCKED'), found.join(' '));
      if (status === 2) assert.ok(found.includes('reasonCode=CLAUDE_TEXT_PROBE_FAILED'), found.join(' '));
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

// The scripts get the filtered PATH, and the PATH of the caller beside it. A
// launcher that they start again replaces the second one.
test('testDhpkCommands_ScriptsGetFilteredPath', () => {
  const setup = fixture();
  const pkg = packageWithSpaces(setup);
  const nested = path.join(pkg, 'bin', 'dhpk');
  const report = "const { spawnSync } = require('node:child_process');\n"
    + "if (process.argv.includes('nested')) { process.stdout.write(`${process.env.DHPK_CALLER_PATH}\\n`); process.exit(0); }\n"
    + 'process.stdout.write(`${process.env.PATH}\\n${process.env.DHPK_CALLER_PATH}\\n`);\n'
    + `const again = spawnSync('/bin/bash', [${JSON.stringify(nested)}, 'harness', 'nested'], { encoding: 'utf8' });\n`
    + 'process.stdout.write(again.stdout + again.stderr);\n';
  makeDir(pkg, 'scripts', 'lib');
  const commands = [
    [['run', '--', 'project-tool'], 'lib/dhpk-run.js'], [['project', 'srt'], 'lib/dhpk-project-srt.js'],
    [['harness'], 'dhpk-harness.js'], [['check', 'paths'], 'lib/dhpk-check-paths.js'],
    [['install'], 'dhpk-install.js'], [['distribution'], 'dhpk-distribution.js'],
  ];
  const projectBin = path.join(setup.project, 'node_modules', '.bin');
  plant(projectBin, setup.marker, ['project-tool']);
  const entries = [projectBin, setup.nodeBin, setup.tools];
  const filtered = [setup.nodeBin, setup.tools].join(':');
  for (const [args, script] of commands) {
    fs.writeFileSync(path.join(pkg, 'scripts', 'dhpk-harness.js'), report);
    fs.writeFileSync(path.join(pkg, 'scripts', script), report);
    const res = spawnSync('/bin/bash', [nested, ...args], {
      cwd: setup.project,
      env: { ...environment(setup, entries), DHPK_CALLER_PATH: '/stale' },
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.strictEqual(res.stdout, `${filtered}\n${entries.join(':')}\n${filtered}\n`, `${args.join(' ')}: ${res.stderr}`);
  }
});

// --- one filter for every program of a launcher -------------------------------

const PROJECT_PROGRAMS = ['node', 'git', 'readlink', 'dirname', 'mktemp', 'rm', 'bash', 'sh', 'env', 'srt', 'bwrap', 'agy',
  'codex', 'claude', 'grok', 'python3', 'asdf', 'mise', 'npx', 'npm', 'cat', 'uname', 'jq', 'timeout', 'perl'];

// A real repository, with a sandbox policy, whose `bin/` holds marker programs.
function plantedRepository(setup) {
  fs.rmSync(path.join(setup.project, '.git'), { recursive: true });
  const init = spawnSync('git', ['init', '-q', setup.project], { encoding: 'utf8' });
  assert.strictEqual(init.status, 0, init.stderr);
  fs.writeFileSync(path.join(setup.project, '.agent-safety.json'), JSON.stringify({
    version: 1, protected: ['locked'], writable: ['out/**'], read: [], env: [], capabilities: [], network: [],
  }));
  makeDir(setup.home, '.config', 'agent-safety');
  fs.writeFileSync(path.join(setup.home, '.config', 'agent-safety', 'profile.json'),
    JSON.stringify({ version: 1, network: [], env: [], capabilities: {} }));
  plant(path.join(setup.project, 'bin'), setup.marker, PROJECT_PROGRAMS);
  for (const args of [['add', '-A'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']]) {
    const res = spawnSync('git', ['-C', setup.project, ...args], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stderr);
  }
  return path.join(setup.project, 'bin');
}

test('testLauncherSubcommands_ProjectToolsOnPath_NoneStarted', () => {
  const setup = fixture();
  seedClaudeInstall(setup);
  const inside = plantedRepository(setup);
  writeExecutable(path.join(setup.tools, 'srt'), '#!/bin/sh\nexit 0\n');
  const entries = ['bin', '', inside, setup.nodeBin, setup.tools];
  const dhpk = [['--version'], ['--help'], ['harness'], ['harness', 'preflight'],
    ['harness', 'probe', '--surface', 'codex-native'], ['distribution', '--help'], ['install', '--help'],
    ['install', 'status', '--all', '--json'], ['project', 'srt', '--print'], ['check', 'paths'],
    ['check', 'paths', '--history']];
  const commands = [
    ...dhpk.map((args) => ['dhpk', args]), ['dhpk-distribution', ['--help']],
    ...[['status', '--all'], ['update', '--all'], ['claude', 'update', '--reset', '--dry-run'],
      ['verify', '--consumer-probe']].map((args) => ['dhpk-install', args]),
  ];
  for (const cwd of [setup.project, setup.sub]) {
    const here = cwd === setup.project ? [...commands, ['dhpk', ['run', '--', 'true']]] : commands;
    for (const [name, args] of here) {
      const res = launch(setup, [path.join(BIN, name), ...args], { cwd, entries });
      const label = `${name} ${args.join(' ')} from ${cwd}`;
      assert.ok(res.status !== null, String(res.error));
      assert.strictEqual(logged(setup.marker), '', `${label} ran a project program`);
      // The command reached its work, so the empty marker means something.
      assert.notStrictEqual(res.status, 127, `${label}: ${res.stderr}`);
      assert.doesNotMatch(res.stderr, /nothing was run/, label);
      // Both read the policy of the repository root, so only there they succeed.
      if (cwd === setup.project && ['project srt --print', 'run -- true'].includes(args.join(' '))) {
        assert.strictEqual(res.status, 0, `${label}: ${res.stderr}`);
      }
    }
  }
});

test('testLaunchers_NodeShimThatStartsAnotherProgram_UsesFilteredPath', () => {
  const setup = fixture();
  plant(path.join(setup.project, 'bin'), setup.marker, ['asdf']);
  const shims = makeDir(setup.base, 'shims');
  writeExecutable(path.join(shims, 'node'), '#!/bin/sh\nexec asdf exec node "$@"\n');
  const manager = makeDir(setup.base, 'manager');
  writeExecutable(path.join(manager, 'asdf'), `#!/bin/sh\nshift 2\nexec '${process.execPath}' "$@"\n`);
  const entries = [path.join(setup.project, 'bin'), shims, manager, setup.tools];
  for (const [name, args] of [['dhpk', ['--version']], ['dhpk-install', ['--help']], ['dhpk-distribution', ['--help']]]) {
    const res = launch(setup, [path.join(BIN, name), ...args], { cwd: setup.sub, entries });
    assert.strictEqual(logged(setup.marker), '', `${name} ran the project asdf`);
    assert.ok(res.status === 0 || res.status === 64, `${name}: ${res.status}\n${res.stderr}`);
  }
});

test('testLaunchers_NamedProjectRoot_ProjectProgramsNotStarted', () => {
  const setup = fixture();
  const inside = path.join(setup.project, 'bin');
  plant(inside, setup.marker, ['node', 'readlink', 'git']);
  const elsewhere = makeDir(setup.base, 'elsewhere');
  const links = makeDir(setup.base, 'links');
  for (const name of LAUNCHERS) link(path.join(BIN, name), path.join(links, name));
  const entries = [inside, setup.nodeBin, setup.tools];
  const commands = [
    ['dhpk-install', ['status', '--all', '--project-root', setup.project]],
    ['dhpk-install', ['status', '--all', `--project-root=${setup.sub}`]],
    ['dhpk', ['install', 'status', '--all', '--project-root', setup.sub]],
    ['dhpk', ['check', 'paths', '--workspace', setup.project]],
    ['dhpk-distribution', ['--help', `--project-root=${setup.project}`]],
  ];
  for (const directory of [BIN, links]) {
    for (const [name, args] of commands) {
      const res = launch(setup, [path.join(directory, name), ...args], { cwd: elsewhere, entries });
      assert.ok(res.status !== null, String(res.error));
      assert.strictEqual(logged(setup.marker), '', `${name} ${args.join(' ')} ran a project program`);
    }
  }
  // A link of the project that leaves it: the path as written is in the project.
  const linked = link(makeDir(setup.base, 'linked-target'), path.join(setup.project, 'linked'));
  const viaLink = [
    ['status', '--all', '--project-root', linked],
    ['status', '--all', `--project-root=${path.relative(elsewhere, linked)}`],
  ];
  for (const args of viaLink) {
    for (const [name, argv] of [['dhpk-install', args], ['dhpk', ['install', ...args]]]) {
      const res = launch(setup, [path.join(BIN, name), ...argv], { cwd: elsewhere, entries });
      assert.ok(res.status !== null, String(res.error));
      assert.strictEqual(logged(setup.marker), '', `${name} ${argv.join(' ')} ran a project program`);
    }
    // A direct start filters in Node.
    const direct = spawnSync(process.execPath, [CLI, ...args], {
      cwd: elsewhere, env: environment(setup, entries), encoding: 'utf8', timeout: 120000,
    });
    assert.ok(direct.status !== null, String(direct.error));
    assert.strictEqual(logged(setup.marker), '', `node ${args.join(' ')} ran a project program`);
  }
  const checked = launch(setup, [path.join(BIN, 'dhpk'), 'check', 'paths', '--workspace', linked],
    { cwd: elsewhere, entries });
  assert.ok(checked.status !== null, String(checked.error));
  assert.strictEqual(logged(setup.marker), '', 'check paths --workspace ran a project program');
  const directCheck = spawnSync(process.execPath,
    [path.join(BIN, '..', 'scripts', 'lib', 'dhpk-check-paths.js'), '--workspace', linked],
    { cwd: elsewhere, env: environment(setup, entries), encoding: 'utf8', timeout: 120000 });
  assert.ok(directCheck.status !== null, String(directCheck.error));
  assert.strictEqual(logged(setup.marker), '', 'a direct check of a workspace ran a project program');
});

test('testLaunchers_ProjectRootIsHome_NodeBelowHomeStillUsed', () => {
  const setup = fixture();
  const nvm = makeDir(setup.home, '.nvm', 'bin');
  link(process.execPath, path.join(nvm, 'node'));
  const entries = [nvm, setup.tools];
  for (const cwd of [setup.home, makeDir(setup.base, 'elsewhere')]) {
    expectVersion(setup, [path.join(BIN, 'dhpk'), '--version'], { cwd, entries });
    const res = launch(setup, [path.join(BIN, 'dhpk-install'), 'status', '--all', '--project-root', setup.home], { cwd, entries });
    assert.strictEqual(res.status, 0, res.stderr);
  }
});

// A shell that went into a link of the project has that spelling in PWD; the
// physical directory is outside the project.
test('testStarts_WorkingDirectorySpelledThroughLinkOfProject_ProjectProgramsNotStarted', () => {
  const setup = fixture();
  seedClaudeInstall(setup);
  const inside = path.join(setup.project, 'bin');
  plant(inside, setup.marker, ['node', 'readlink', 'git', ...HOST_NAMES]);
  const linked = link(makeDir(setup.base, 'linked-target'), path.join(setup.project, 'linked'));
  const cwd = fs.realpathSync(linked);
  const env = { ...environment(setup, [inside, setup.globalBin, setup.nodeBin, setup.tools]), PWD: linked };
  const options = { cwd, env, encoding: 'utf8', input: '', timeout: 120000 };
  const starts = [
    ...[['dhpk', ['--version']], ['dhpk', ['install', 'status', '--all']], ['dhpk-install', ['status', '--all']],
      ['dhpk-install', ['claude', 'update', '--reset', '--dry-run']], ['dhpk-distribution', ['--help']]]
      .map(([name, args]) => ['/bin/bash', [path.join(BIN, name), ...args]]),
    // A direct start filters in Node.
    [process.execPath, [CLI, 'status', '--all']],
    [process.execPath, [CLI, 'verify', '--consumer-probe']],
  ];
  for (const [file, args] of starts) {
    fs.rmSync(setup.globalLog, { force: true });
    const res = spawnSync(file, args, options);
    const label = args.map((arg) => path.basename(arg)).join(' ');
    assert.ok(res.status !== null, String(res.error));
    assert.strictEqual(logged(setup.marker), '', `${label} ran a project program`);
    assert.notStrictEqual(res.status, 127, `${label}: ${res.stderr}`);
    if (args.includes('status')) assert.match(logged(setup.globalLog), /^claude plugin list/m, `${label}: the CLI outside is not used`);
  }
});

// Every Host CLI on PATH is a link to the one program of a version manager.
test('testCommands_HostCliIsVersionManagerShim_NotStartedAndReasonShown', () => {
  const setup = fixture();
  seedClaudeInstall(setup);
  const shims = makeDir(setup.base, 'volta', 'bin');
  writeExecutable(path.join(shims, 'volta-shim'), `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> '${setup.marker}'\nexit 0\n`);
  for (const name of HOST_NAMES) link('volta-shim', path.join(shims, name));
  const start = (args, entries) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: setup.sub, env: environment(setup, entries), encoding: 'utf8', input: '', timeout: 120000,
  });
  const only = [shims, setup.nodeBin, setup.tools];
  const sentence = (name) => `${name} on PATH is a shim of a version manager (Volta, mise or asdf), so it was not run; `
    + `put the directory of the real ${name} on PATH before the shims`;
  for (const args of [['status', '--all'], ['update', '--all', '--dry-run'], ['verify', '--consumer-probe']]) {
    const res = start(args, only);
    const label = args.join(' ');
    assert.ok(res.status !== null, String(res.error));
    assert.strictEqual(logged(setup.marker), '', `${label} ran a shim`);
    for (const name of ['claude', 'codex', 'grok']) assert.ok(res.stdout.includes(sentence(name)), `${label}: no reason for ${name}\n${res.stdout}`);
    assert.match(res.stdout, /claude plugin list probe failed \(host-cli-version-manager-shim\)/, label);
    assert.doesNotMatch(res.stdout, /not installed|was not found on PATH/, label);
  }
  const reset = start(['claude', 'update', '--reset', '--dry-run'], only);
  assert.strictEqual(reset.status, 2, reset.stderr);
  assert.ok(reset.stderr.includes(sentence('claude')), reset.stderr);
  assert.strictEqual(logged(setup.marker), '', 'update --reset ran a shim');
  // A later PATH entry with the real CLI is used.
  const res = start(['status', '--all'], [shims, setup.globalBin, setup.nodeBin, setup.tools]);
  assert.strictEqual(logged(setup.marker), '', 'status ran a shim before the real CLI');
  assert.match(logged(setup.globalLog), /^claude plugin list/m, res.stdout);
  assert.doesNotMatch(res.stdout, /version-manager-shim/);
});

// The module check is the one command that uses the tools of the project.
test('testDhpkCheckModule_ProjectToolOnPath_Found', () => {
  const setup = fixture();
  const repository = makeDir(setup.base, 'checked');
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: repository, encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stderr);
  };
  git('init', '-q');
  // The module check runs only in a directory that is a Python project.
  fs.writeFileSync(path.join(repository, 'pyproject.toml'), '');
  fs.writeFileSync(path.join(repository, 'a.py'), 'x = 1\n');
  git('add', 'a.py');
  const venv = path.join(repository, '.venv', 'bin');
  plant(venv, setup.marker, ['ruff', 'git']);
  const res = spawnSync('/bin/bash', [path.join(BIN, 'dhpk'), 'check', 'python', '--staged'], {
    cwd: repository,
    env: { ...environment(setup, [venv, setup.nodeBin, '/usr/bin', '/bin']), PYTHON_RUNNER: '' },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.match(logged(setup.marker), /\.venv\/bin\/ruff --version/, `${res.stdout}${res.stderr}`);
  assert.doesNotMatch(logged(setup.marker), /bin\/git (rev-parse|-C)/);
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
