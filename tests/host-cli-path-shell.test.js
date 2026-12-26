'use strict';

// A project can hold untrusted files, so scripts/install.sh and the Codex
// review script must not start a program from a PATH entry inside it.
// Every case builds real directories and runs bash with an explicit PATH.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');

const ROOT = path.join(__dirname, '..');
const LIB = path.join(ROOT, 'scripts', 'lib', 'host-cli-path.sh');
const INSTALLER = path.join(ROOT, 'scripts', 'install.sh');
const REVIEW_CLI = path.join(ROOT, 'skills', 'change-verdict', 'scripts', 'review-cli.sh');
const SYSTEM_PATH = '/usr/bin:/bin';

function makeBase() {
  return fs.realpathSync(makeTempDir('dhpk-host-cli-path-'));
}

function makeDir(...parts) {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeExecutable(file, body = '#!/bin/sh\nexit 0\n') {
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

function writeMarkerProgram(file, marker) {
  return writeExecutable(file, `#!/bin/sh\nprintf 'ran %s\\n' "$*" >> '${marker}'\nexit 0\n`);
}

// `PWD` is the spelling of the working directory that a shell hands on.
function bash(args, { cwd, PATH, HOME, PWD }) {
  return spawnSync('/bin/bash', args, {
    cwd,
    encoding: 'utf8',
    input: '',
    timeout: 30000,
    env: { PATH, HOME, TMPDIR: process.env.TMPDIR, DHPK_TEST_LIB: LIB, ...(PWD === undefined ? {} : { PWD }) },
  });
}

// Run a snippet with the library sourced, under the options of the callers.
function lib(snippet, options, args = []) {
  const res = bash(['-c', `set -euo pipefail\nsource "$DHPK_TEST_LIB"\n${snippet}`, 'lib', ...args], options);
  assert.ok(res.status !== null, String(res.error));
  return res;
}

// A PATH directory that holds only the system tools the scripts use, so a
// Host CLI installed on the machine cannot take part.
function makeToolBin(base) {
  const bin = makeDir(base, 'tools');
  const tools = ['bash', 'git', 'dirname', 'sed', 'cat', 'head', 'tail', 'tr', 'seq', 'awk', 'grep', 'cut',
    'python3', 'readlink'];
  for (const name of tools) {
    const source = ['/usr/bin', '/bin'].map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file));
    assert.ok(source, `system tool not found: ${name}`);
    fs.symlinkSync(source, path.join(bin, name));
  }
  return bin;
}

function makeGitProject(base) {
  const project = makeDir(base, 'project');
  makeDir(project, 'bin');
  const home = makeDir(base, 'home');
  const git = (...args) => {
    const res = spawnSync('git', args, {
      cwd: project,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR },
    });
    assert.strictEqual(res.status, 0, res.stderr);
  };
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base');
  return { project, home };
}

function makeInstallerProject() {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const marker = path.join(base, 'ran.log');
  writeMarkerProgram(path.join(project, 'bin', 'claude'), marker);
  const tools = makeToolBin(base);
  return { base, project, home, marker, tools };
}

test('testShellLookup_PathEntriesInsideProject_Dropped', () => {
  const base = makeBase();
  const project = makeDir(base, 'project');
  const inside = makeDir(project, 'bin');
  makeDir(base, 'outside');
  const linked = path.join(base, 'outside', 'linked');
  fs.symlinkSync(inside, linked);
  // Glob characters: a pattern entry is not expanded to the directories it
  // matches, and a directory with such a name stays as written.
  const first = makeDir(base, 'glob', 'x1');
  const second = makeDir(base, 'glob', 'x2');
  const pattern = path.join(base, 'glob', 'x*');
  const literal = makeDir(base, 'glob', 'lit[1]');
  const matchedByLiteral = makeDir(base, 'glob', 'lit1');
  const entries = [inside, linked, 'bin', '', pattern, literal, '/usr/bin', '/bin'];
  const snippet = [
    'out="$2"',
    'for setting in +f -f; do',
    '  set "$setting"',
    '  options="$-"; ifs="$IFS"',
    '  dhpk_path_outside_project "$1" > "$out"',
    '  [ "$-" = "$options" ] || { echo "options changed: $options to $-" >&2; exit 1; }',
    '  [ "$IFS" = "$ifs" ] || { echo "IFS changed" >&2; exit 1; }',
    '  cat "$out"; echo',
    'done',
  ].join('\n');
  const res = lib(snippet, { cwd: project, PATH: entries.join(':'), HOME: path.join(base, 'home') },
    [project, path.join(base, 'out')].map(String));
  // `cat` must come from the unchanged PATH of the snippet: /usr/bin or /bin.
  assert.strictEqual(res.status, 0, res.stderr);
  const lines = res.stdout.split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 2, res.stdout);
  for (const line of lines) {
    assert.deepStrictEqual(line.split(':'), [literal, '/usr/bin', '/bin']);
    for (const dropped of [first, second, matchedByLiteral]) assert.ok(!line.split(':').includes(dropped), line);
  }
});

test('testShellLookup_LinkChainThroughProject_ReturnsThree', () => {
  const base = makeBase();
  const project = makeDir(base, 'project');
  const outside = makeDir(base, 'outside');
  fs.symlinkSync('/bin/sh', path.join(project, 'hop'));
  fs.symlinkSync(path.join(project, 'hop'), path.join(outside, 'claude'));
  const res = lib('code=0; dhpk_host_cli claude "$1" || code=$?; exit "$code"',
    { cwd: project, PATH: `${outside}:${SYSTEM_PATH}`, HOME: path.join(base, 'home') }, [project]);
  assert.strictEqual(res.status, 3, res.stderr);
  assert.strictEqual(res.stdout, '');
});

test('testShellLookup_LaterEntryOutsideProject_Used', () => {
  const base = makeBase();
  const project = makeDir(base, 'project');
  const inside = makeDir(project, 'bin');
  const outside = makeDir(base, 'outside');
  writeExecutable(path.join(inside, 'claude'));
  writeExecutable(path.join(outside, 'claude'));
  const snippet = [
    'PATH="$(dhpk_path_outside_project "$1")"',
    'dhpk_host_cli claude "$1"',
  ].join('\n');
  const res = lib(snippet, { cwd: project, PATH: `${inside}:${outside}:${SYSTEM_PATH}`, HOME: path.join(base, 'home') },
    [project]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, `${path.join(outside, 'claude')}\n`);
});

test('testShellLookup_ProjectRoot_OutermostGitDirectoryOrWorkingDirectory', () => {
  const base = makeBase();
  const home = makeDir(base, 'home');
  const project = makeDir(base, 'project');
  makeDir(project, '.git');
  const nested = makeDir(project, 'a', 'nested');
  makeDir(nested, '.git');
  const plain = makeDir(base, 'plain', 'sub');
  const rootFrom = (cwd, HOME = home) => {
    const res = lib('dhpk_project_root', { cwd, PATH: SYSTEM_PATH, HOME });
    assert.strictEqual(res.status, 0, res.stderr);
    return res.stdout;
  };
  assert.strictEqual(rootFrom(makeDir(project, 'a', 'b')), `${project}\n`);
  // A nested repository or a submodule (`.git` file) does not hide the outer one.
  assert.strictEqual(rootFrom(makeDir(nested, 'c')), `${project}\n`);
  const submodule = makeDir(project, 'a', 'submodule');
  fs.writeFileSync(path.join(submodule, '.git'), 'gitdir: ../../.git/modules/submodule\n');
  assert.strictEqual(rootFrom(submodule), `${project}\n`);
  assert.strictEqual(rootFrom(plain), `${plain}\n`);
  // A `.git` in or above the home directory is ignored.
  const userHome = makeDir(home, 'user');
  makeDir(home, '.git');
  assert.strictEqual(rootFrom(makeDir(userHome, 'work'), userHome), `${path.join(userHome, 'work')}\n`);
  assert.strictEqual(rootFrom(userHome, userHome), '\n');
});

test('testShellLookup_HomeOrAboveWithoutGit_HasNoProject', () => {
  const base = makeBase();
  const above = makeDir(base, 'above');
  const home = makeDir(above, 'home');
  const local = makeDir(home, '.local', 'bin');
  const snippet = [
    'root="$(dhpk_project_root)"',
    'printf "%s\\n" "$root"',
    'dhpk_path_outside_project "$root"',
  ].join('\n');
  const from = (cwd, HOME = home) => {
    const res = lib(snippet, { cwd, PATH: `bin:${local}:${SYSTEM_PATH}`, HOME });
    assert.strictEqual(res.status, 0, res.stderr);
    return res.stdout.split('\n');
  };
  const homeLink = path.join(base, 'home-link');
  fs.symlinkSync(home, homeLink);
  for (const [cwd, HOME] of [[home, home], [above, home], [home, homeLink]]) {
    assert.deepStrictEqual(from(cwd, HOME), ['', `${local}:${SYSTEM_PATH}`]);
  }
  // With no project, a Host CLI behind a relative entry is refused without
  // naming a project, by both scripts.
  const marker = path.join(base, 'ran.log');
  const relative = makeDir(home, 'relative');
  // The empty entry means the working directory, here the home directory.
  for (const name of ['claude', 'codex']) {
    for (const dir of [relative, home]) writeMarkerProgram(path.join(dir, name), marker);
  }
  const tools = makeToolBin(base);
  for (const entry of ['relative', '']) {
    for (const [script, args, status] of [[INSTALLER, ['--non-interactive', '--yes'], 1], [REVIEW_CLI, [], 126]]) {
      const res = bash([script, ...args], { cwd: home, PATH: `${entry}:${tools}`, HOME: home });
      const output = `${res.stdout}\n${res.stderr}`;
      assert.strictEqual(res.status, status, output);
      assert.match(output, /relative or empty PATH entries are not used/);
      assert.doesNotMatch(output, /inside the project/);
    }
  }
  assert.ok(!fs.existsSync(marker), 'a Host CLI behind a relative entry ran');
  const project = makeDir(home, 'project');
  assert.deepStrictEqual(from(project), [project, `${local}:${SYSTEM_PATH}`]);
  // A dotfiles repository in the home directory is not a project.
  makeDir(home, '.git');
  assert.deepStrictEqual(from(home), ['', `${local}:${SYSTEM_PATH}`]);
  assert.deepStrictEqual(from(project), [project, `${local}:${SYSTEM_PATH}`]);
});

test('testShellLookup_FileSystemRootWithoutHome_HasNoProject', () => {
  const base = makeBase();
  const nodeBin = makeDir(base, 'nodebin');
  fs.symlinkSync(process.execPath, path.join(nodeBin, 'node'));
  const PATH = `${nodeBin}:${SYSTEM_PATH}`;
  for (const HOME of [undefined, path.join(base, 'absent')]) {
    const found = lib('dhpk_project_root', { cwd: '/', PATH, HOME });
    assert.strictEqual(found.stdout, '\n', `HOME=${HOME}: ${found.stderr}`);
    const env = HOME === undefined ? { PATH } : { PATH, HOME };
    const res = spawnSync('/bin/bash', [path.join(ROOT, 'bin', 'dhpk'), '--version'], { cwd: '/', env, encoding: 'utf8' });
    assert.strictEqual(res.status, 0, `HOME=${HOME}: ${res.stderr}`);
  }
});

test('testInstaller_ProjectClaudeFirstOnPath_NotStarted', () => {
  const { project, home, marker, tools } = makeInstallerProject();
  const res = bash([INSTALLER, '--non-interactive', '--yes'],
    { cwd: project, PATH: `${path.join(project, 'bin')}:${tools}`, HOME: home });
  assert.ok(!fs.existsSync(marker), `project claude ran:\n${fs.existsSync(marker) && fs.readFileSync(marker, 'utf8')}`);
  assert.strictEqual(res.status, 1, `${res.stdout}\n${res.stderr}`);
  assert.ok(res.stdout.includes('on PATH only inside the project'), res.stdout);
});

test('testInstaller_ProjectHelperFirstOnPath_NotStarted', () => {
  const { base, project, home, marker, tools } = makeInstallerProject();
  writeMarkerProgram(path.join(project, 'bin', 'jq'), marker);
  // A claude outside the project lets the run reach the catalog queries.
  const outside = makeDir(base, 'outside');
  writeExecutable(path.join(outside, 'claude'));
  const res = bash([INSTALLER, '--dry-run', '--non-interactive'],
    { cwd: project, PATH: `${path.join(project, 'bin')}:${outside}:${tools}`, HOME: home });
  assert.ok(!fs.existsSync(marker), `project program ran:\n${fs.existsSync(marker) && fs.readFileSync(marker, 'utf8')}`);
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
});

test('testReviewCli_ProjectCodexFirstOnPath_NotStarted', () => {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const marker = path.join(base, 'ran.log');
  writeMarkerProgram(path.join(project, 'bin', 'codex'), marker);
  fs.writeFileSync(path.join(project, 'uncommitted.txt'), 'x\n');
  const res = bash([REVIEW_CLI], { cwd: project, PATH: `${path.join(project, 'bin')}:${makeToolBin(base)}`, HOME: home });
  assert.ok(!fs.existsSync(marker), 'project codex ran');
  assert.strictEqual(res.status, 126, `${res.stdout}\n${res.stderr}`);
});

test('testReviewCli_CopiedBlock_EqualsCanonicalFunctions', () => {
  const canonical = fs.readFileSync(LIB, 'utf8');
  const firstFunction = canonical.search(/^dhpk_\w+\(\) \{/m);
  assert.ok(firstFunction >= 0, 'no function in the canonical file');
  const copied = /^# >>> host-cli-path\n([\s\S]*?)^# <<< host-cli-path$/m.exec(fs.readFileSync(REVIEW_CLI, 'utf8'));
  assert.ok(copied, 'review-cli.sh has no host-cli-path block');
  assert.strictEqual(copied[1], canonical.slice(firstFunction));
});

// The review script with a `codex` outside the project: what it starts.
function reviewFrom(base, cwd, { entries, home }) {
  return bash([REVIEW_CLI, '--title', 'a title'], { cwd, PATH: [...entries, makeToolBinOnce(base)].join(':'), HOME: home });
}

const toolBins = new Map();
function makeToolBinOnce(base) {
  if (!toolBins.has(base)) toolBins.set(base, makeToolBin(base));
  return toolBins.get(base);
}

// A project with a submodule and a nested repository, and programs in its bin.
function makeLayeredProject() {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const marker = path.join(base, 'ran.log');
  for (const name of ['claude', 'codex', 'jq', 'git', 'python3', 'dirname', 'sed', 'cat', 'readlink']) {
    writeMarkerProgram(path.join(project, 'bin', name), marker);
  }
  const sub = makeDir(project, 'sub');
  const submodule = makeDir(project, 'vendor', 'submodule');
  const nested = makeDir(project, 'vendor', 'nested');
  for (const directory of [submodule, nested]) {
    const git = spawnSync('git', ['init', '-q', directory], { encoding: 'utf8' });
    assert.strictEqual(git.status, 0, git.stderr);
  }
  fs.rmSync(path.join(submodule, '.git'), { recursive: true });
  fs.writeFileSync(path.join(submodule, '.git'), `gitdir: ${path.join(nested, '.git')}\n`);
  for (const directory of [sub, submodule, nested]) fs.writeFileSync(path.join(directory, 'uncommitted.txt'), 'x\n');
  return { base, project, home, marker, directories: [sub, submodule, nested] };
}

function ran(marker) {
  return fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
}

const ASSET_INSTALLERS = [
  path.join(ROOT, 'scripts', 'setup', 'install-assets.sh'),
  path.join(ROOT, 'skills', 'harness-setup', 'scripts', 'lib', 'install-assets-writer.sh'),
  path.join(ROOT, 'skills', 'harness-setup', 'scripts', 'install-assets.sh'),
];
const ASSET_ADAPTER = ASSET_INSTALLERS[2];

// The further system tools that the asset installers use.
function addAssetTools(tools) {
  for (const name of ['basename', 'mktemp', 'rm', 'find', 'cmp', 'mkdir', 'cp', 'chmod']) {
    if (!fs.existsSync(path.join(tools, name))) {
      fs.symlinkSync(['/usr/bin', '/bin'].map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file)),
        path.join(tools, name));
    }
  }
  return tools;
}

test('testScripts_FromSubdirectorySubmoduleAndNestedRepository_ProjectProgramsNotStarted', () => {
  const { base, project, home, marker, directories } = makeLayeredProject();
  const outside = makeDir(base, 'outside');
  writeExecutable(path.join(outside, 'claude'));
  const codexLog = path.join(base, 'codex.log');
  // The stub reads its prompt, so that the writer of the pipe does not fail.
  writeExecutable(path.join(outside, 'codex'),
    `#!/bin/sh\nprintf 'ran %s\\n' "$*" >> '${codexLog}'\nwhile read -r line; do :; done\nexit 0\n`);
  const inside = path.join(project, 'bin');
  const entries = [inside, outside];
  const PATH = [...entries, addAssetTools(makeToolBinOnce(base))].join(':');
  for (const cwd of directories) {
    const installer = bash([INSTALLER, '--dry-run', '--non-interactive'], { cwd, PATH, HOME: home });
    assert.strictEqual(ran(marker), '', `installer from ${cwd}`);
    assert.strictEqual(installer.status, 0, `${installer.stdout}\n${installer.stderr}`);
    fs.rmSync(codexLog, { force: true });
    const review = reviewFrom(base, cwd, { entries, home });
    assert.strictEqual(ran(marker), '', `review from ${cwd}`);
    assert.strictEqual(review.status, 0, `${review.stdout}\n${review.stderr}`);
    assert.match(ran(codexLog), /^ran review /, `codex outside the project not started from ${cwd}`);
    for (const script of ASSET_INSTALLERS) {
      // The adapter names the source itself only when it is told.
      const source = script === ASSET_ADAPTER ? ['--source-artifact', ROOT] : [];
      const res = bash([script, ...source, '--install', 'rules', '--target', path.join(base, 'target', 'dhpk'), '--dry-run'],
        { cwd, PATH, HOME: home });
      assert.strictEqual(ran(marker), '', `${path.relative(ROOT, script)} from ${cwd}`);
      assert.strictEqual(res.status, 0, `${path.relative(ROOT, script)}: ${res.stdout}\n${res.stderr}`);
    }
  }
});

test('testAssetInstallers_TargetInOtherProject_ProjectProgramsNotStarted', () => {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const marker = path.join(base, 'ran.log');
  for (const name of ['dirname', 'basename', 'python3', 'node', 'mktemp', 'rm', 'cat']) {
    writeMarkerProgram(path.join(project, 'bin', name), marker);
  }
  const PATH = `${path.join(project, 'bin')}:${addAssetTools(makeToolBinOnce(base))}`;
  const outside = makeDir(base, 'outside');
  const present = makeDir(project, '.claude', 'dhpk');
  const absent = path.join(project, 'not-yet', 'dhpk');
  // A link of the project that leaves it: the path as written is in the project.
  fs.symlinkSync(makeDir(base, 'elsewhere'), path.join(project, 'linked'));
  const linked = path.join(project, 'linked', 'dhpk');
  const targets = [present, absent, path.relative(outside, absent), linked, path.relative(outside, linked),
    `${project}/./bin/../linked/dhpk`];
  for (const script of ASSET_INSTALLERS) {
    const source = script === ASSET_ADAPTER ? ['--source-artifact', ROOT] : [];
    for (const target of targets) {
      const forms = [['--target', target], ...(script === ASSET_ADAPTER ? [[`--target=${target}`]] : [])];
      for (const form of forms) {
        const label = `${path.relative(ROOT, script)} ${form.join(' ')}`;
        const res = bash([script, ...source, '--install', 'rules', ...form, '--dry-run'], { cwd: outside, PATH, HOME: home });
        assert.strictEqual(ran(marker), '', label);
        // A target through a link ends in the installer's own refusal of it.
        if (form.join(' ').includes('linked')) assert.match(res.stderr, /UNSAFE SYMLINK/, label);
        else assert.strictEqual(res.status, 0, `${label}: ${res.stdout}\n${res.stderr}`);
      }
    }
  }
});

test('testAssetAdapter_ProjectHelpersOnPath_NotStarted', () => {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const marker = path.join(base, 'ran.log');
  for (const name of ['dirname', 'basename', 'mktemp', 'rm', 'cat']) {
    writeMarkerProgram(path.join(project, 'bin', name), marker);
  }
  // The real tools, outside the project.
  const tools = addAssetTools(makeToolBinOnce(base));
  const PATH = `${path.join(project, 'bin')}:${tools}`;
  for (const [index, cwd] of [project, makeDir(project, 'sub')].entries()) {
    const target = path.join(base, `target-${index}`, 'dhpk');
    for (const args of [['--help'], ['--source-artifact', ROOT, '--target', target, '--install', 'rules']]) {
      const res = bash([ASSET_ADAPTER, ...args], { cwd, PATH, HOME: home });
      assert.strictEqual(ran(marker), '', `${args[0]} from ${cwd}`);
      assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
    }
    assert.ok(fs.existsSync(path.join(target, '.dhpk-asset-receipt.json')), 'the normal run installed nothing');
  }
});

test('testReviewCli_CodexOutsideProject_StartedWithReviewArguments', () => {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const marker = path.join(base, 'ran.log');
  // The stub reads its prompt, so that the writer of the pipe does not fail.
  writeExecutable(path.join(makeDir(base, 'outside'), 'codex'),
    `#!/bin/sh\nprintf 'ran %s\\n' "$*" >> '${marker}'\nwhile read -r line; do :; done\nexit 0\n`);
  fs.writeFileSync(path.join(project, 'uncommitted.txt'), 'x\n');
  const res = reviewFrom(base, project, { entries: [path.join(base, 'outside')], home });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.strictEqual(ran(marker),
    'ran review --uncommitted --title a title -c sandbox_permissions=["disk-full-read-access"] -\n');
});

test('testReviewCli_CodexLinkChainIntoProject_ExitsWith126', () => {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const outside = makeDir(base, 'outside');
  fs.symlinkSync('/bin/sh', path.join(project, 'hop'));
  fs.symlinkSync(path.join(project, 'hop'), path.join(outside, 'codex'));
  const res = reviewFrom(base, project, { entries: [outside], home });
  assert.strictEqual(res.status, 126, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stderr, /inside the project/);
});

test('testShellLookup_DirectoryLinkInsideProjectOnTheChain_ReturnsThree', () => {
  const base = makeBase();
  const project = makeDir(base, 'project', 'sub');
  const outside = makeDir(base, 'outside');
  const root = path.join(base, 'project');
  fs.symlinkSync('/bin', path.join(project, 'dirhop'));
  fs.symlinkSync(path.join(project, 'dirhop', 'sh'), path.join(outside, 'claude'));
  const res = lib('code=0; dhpk_host_cli claude "$1" || code=$?; exit "$code"',
    { cwd: root, PATH: `${outside}:${SYSTEM_PATH}`, HOME: path.join(base, 'home') }, [root]);
  assert.strictEqual(res.status, 3, res.stdout);
  assert.strictEqual(res.stdout, '');
});

test('testShellLookup_DirectoryAndRelativeLinksOutsideProject_Used', () => {
  const base = makeBase();
  const project = makeDir(base, 'project');
  const real = makeDir(base, 'opt', 'tool 1', 'bin');
  writeExecutable(path.join(real, 'claude'));
  const outside = makeDir(base, 'outside');
  fs.symlinkSync(path.join(base, 'opt', 'tool 1'), path.join(base, 'opt', 'current'));
  fs.symlinkSync('../opt/current/bin/claude', path.join(outside, 'claude'));
  const res = lib('dhpk_host_cli claude "$1"',
    { cwd: project, PATH: `${outside}:${SYSTEM_PATH}`, HOME: path.join(base, 'home') }, [project]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout, `${path.join(outside, 'claude')}\n`);
});

test('testScripts_ExportedFunctionOrTildeEntry_NoClaimAboutThePlace', () => {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const outside = makeDir(base, 'outside');
  writeExecutable(path.join(outside, 'claude'));
  const tools = makeToolBinOnce(base);
  const installer = (snippet, entries) => bash(['-c', `${snippet}\nexec /bin/bash "$1" --dry-run --non-interactive`, 'x', INSTALLER],
    { cwd: project, PATH: entries.join(':'), HOME: home });
  const withFunction = installer('claude() { :; }; export -f claude', [outside, tools]);
  assert.strictEqual(withFunction.status, 0, `${withFunction.stdout}\n${withFunction.stderr}`);
  makeDir(home, 'bin');
  writeExecutable(path.join(home, 'bin', 'claude'));
  writeExecutable(path.join(home, 'bin', 'codex'));
  for (const res of [
    installer(':', ['~/bin', tools]),
    bash([REVIEW_CLI], { cwd: project, PATH: `~/bin:${tools}`, HOME: home }),
  ]) {
    const output = `${res.stdout}\n${res.stderr}`;
    assert.ok(res.status === 1 || res.status === 126, output);
    assert.doesNotMatch(output, /(claude|codex) (—[^\n]*)?on PATH (only |is )inside the project/, output);
  }
});

test('testInstaller_ExportedCdpath_StillRuns', () => {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const outside = makeDir(base, 'outside');
  writeExecutable(path.join(outside, 'claude'));
  // Relative script path: `cd` would search CDPATH and print the directory.
  const res = bash(['-c', 'export CDPATH="$1"; cd "$2"; exec /bin/bash scripts/install.sh --dry-run --non-interactive', 'x', ROOT, ROOT],
    { cwd: project, PATH: `${outside}:${makeToolBinOnce(base)}`, HOME: home });
  assert.strictEqual(res.status, 0, `${res.stdout}\n${res.stderr}`);
});

test('testScripts_ProjectJsonModule_NotLoaded', () => {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const marker = path.join(base, 'ran.log');
  for (const name of ['json.py', 'secrets.py']) {
    fs.writeFileSync(path.join(project, name), `open(${JSON.stringify(marker)}, "a").write("${name}\\n")\nraise SystemExit(0)\n`);
  }
  const outside = makeDir(base, 'outside');
  writeExecutable(path.join(outside, 'claude'), '#!/bin/sh\ncase "$*" in *"list --json"*) printf "[]" ;; esac\nexit 0\n');
  // No jq: the scripts use their python3 path.
  const PATH = `${outside}:${makeToolBinOnce(base)}`;
  const env = { cwd: project, PATH, HOME: home };
  const installer = bash([INSTALLER, '--non-interactive', '--yes'], env);
  assert.strictEqual(ran(marker), '', 'install.sh');
  assert.strictEqual(installer.status, 0, `${installer.stdout}\n${installer.stderr}`);
  bash(['-c', 'printf x | /bin/bash "$1" handoff.md', 'x',
    path.join(ROOT, 'skills', 'opsx-apply-resume', 'scripts', 'write-handoff.sh')], env);
  assert.strictEqual(ran(marker), '', 'write-handoff.sh');
  makeDir(home, '.claude');
  writeExecutable(path.join(home, '.claude', 'statusline.sh'), '#!/bin/sh\ncat >/dev/null\necho base\n');
  bash(['-c', 'printf "{}" | /bin/bash "$1"', 'x', path.join(ROOT, 'scripts', 'statusline', 'statusline.sh')], env);
  assert.strictEqual(ran(marker), '', 'statusline.sh');
  bash([path.join(ROOT, 'scripts', 'version-diff.sh')], env);
  assert.strictEqual(ran(marker), '', 'version-diff.sh');
});

test('testLaunchers_CopiedBlock_EqualsCanonicalFunctions', () => {
  const canonical = fs.readFileSync(LIB, 'utf8');
  const functions = canonical.slice(canonical.search(/^dhpk_\w+\(\) \{/m));
  for (const file of ['bin/dhpk', 'bin/dhpk-install', 'bin/dhpk-distribution', ...ASSET_INSTALLERS]) {
    const copied = /^# >>> host-cli-path\n([\s\S]*?)^# <<< host-cli-path$/m
      .exec(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));
    assert.ok(copied, `${file} has no host-cli-path block`);
    assert.strictEqual(copied[1], functions, file);
  }
});

test('testLaunchers_PathBlock_Identical', () => {
  const blocks = ['dhpk', 'dhpk-install', 'dhpk-distribution'].map((name) => {
    const block = /^# >>> launcher-path\n[\s\S]*?^# <<< launcher-path$/m
      .exec(fs.readFileSync(path.join(ROOT, 'bin', name), 'utf8'));
    assert.ok(block, `bin/${name} has no launcher-path block`);
    return block[0];
  });
  assert.strictEqual(blocks[1], blocks[0], 'bin/dhpk-install');
  assert.strictEqual(blocks[2], blocks[0], 'bin/dhpk-distribution');
});

// --- shims of version managers --------------------------------------------------

// A directory for each shape of shim, each with the names claude, codex and node.
function makeShimDirectories(base, marker) {
  const at = (...parts) => path.join(base, 'managers', ...parts);
  const body = `#!/bin/sh\nprintf 'ran %s\\n' "$0" >> '${marker}'\nexit 0\n`;
  const names = ['claude', 'codex', 'node'];
  writeExecutable(path.join(makeDir(at('volta', 'bin')), 'volta-shim'), body);
  writeExecutable(path.join(makeDir(at('mise', 'bin')), 'mise'), body);
  makeDir(at('mise', 'shims'));
  for (const name of names) {
    fs.symlinkSync('volta-shim', at('volta', 'bin', name));
    fs.symlinkSync('../bin/mise', at('mise', 'shims', name));
    writeExecutable(path.join(makeDir(at('asdf', 'shims')), name),
      `#!/usr/bin/env bash\n# asdf-plugin: ${name} 1\n${body.split('\n')[1]}\nexec asdf exec "${name}" "$@"\n`);
    writeExecutable(path.join(makeDir(at('mise-file', 'shims')), name),
      `#!/bin/bash\n# mise generated shim\n${body.split('\n')[1]}\nexec mise x -- ${name} "$@"\n`);
  }
  return [at('volta', 'bin'), at('mise', 'shims'), at('asdf', 'shims'), at('mise-file', 'shims')];
}

test('testShellLookup_HostCliIsVersionManagerShim_ReturnsFiveAndNodeStaysAccepted', () => {
  const base = makeBase();
  const home = makeDir(base, 'home');
  const cwd = makeDir(base, 'work');
  const marker = path.join(base, 'ran.log');
  const real = makeDir(base, 'real');
  writeExecutable(path.join(real, 'claude'));
  writeExecutable(path.join(real, 'wrapper'), '#!/bin/sh\nexec /opt/claude/bin/claude "$@"\n');
  const found = (name, PATH) => lib('dhpk_host_cli "$1" "$(dhpk_project_root)"', { cwd, PATH, HOME: home }, [name]);
  for (const directory of makeShimDirectories(base, marker)) {
    for (const name of ['claude', 'codex']) {
      const res = found(name, `${directory}:${SYSTEM_PATH}`);
      assert.strictEqual(res.status, 5, `${name} in ${directory}: ${res.stdout}${res.stderr}`);
      assert.strictEqual(res.stdout, '');
    }
    // The launchers find `node` through the same shim.
    const node = found('node', `${directory}:${SYSTEM_PATH}`);
    assert.strictEqual(node.status, 0, node.stderr);
    assert.strictEqual(node.stdout, `${path.join(directory, 'node')}\n`);
  }
  // A real CLI and a wrapper script of the user are accepted.
  assert.strictEqual(found('claude', `${real}:${SYSTEM_PATH}`).stdout, `${path.join(real, 'claude')}\n`);
  fs.renameSync(path.join(real, 'wrapper'), path.join(real, 'codex'));
  assert.strictEqual(found('codex', `${real}:${SYSTEM_PATH}`).stdout, `${path.join(real, 'codex')}\n`);
  assert.strictEqual(ran(marker), '');
});

test('testShellLookup_ShimNamesAndScriptLines_OneRuleWithNode', () => {
  const base = makeBase();
  const home = makeDir(base, 'home');
  const cwd = makeDir(base, 'work');
  const at = (...parts) => path.join(base, 'rule', ...parts);
  const status = (directory) => lib('dhpk_host_cli claude "$(dhpk_project_root)"',
    { cwd, PATH: `${directory}:${SYSTEM_PATH}`, HOME: home }).status;
  const script = (name, body) => {
    writeExecutable(path.join(makeDir(at(name)), 'claude'), body);
    return at(name);
  };
  writeExecutable(path.join(makeDir(at('versioned', 'bin')), 'mise-2026.12.19'));
  fs.symlinkSync('../bin/mise-2026.12.19', path.join(makeDir(at('versioned', 'shims')), 'claude'));
  makeDir(at('tree', 'inner'));
  writeExecutable(at('tree', 'other'));
  fs.symlinkSync('other', at('tree', 'mise'));
  fs.symlinkSync('mise', at('tree', 'stage'));
  fs.symlinkSync('../stage', at('tree', 'inner', 'claude'));
  fs.symlinkSync(at('tree', 'inner'), at('linked-directory'));
  const refused = [
    at('versioned', 'shims'),
    at('linked-directory'),
    script('large', '#!/bin/sh\n# asdf-plugin: claude 1\n' + 'x'.repeat(20000) + '\n'),
    script('quoted', '#!/bin/sh\nexec "asdf exec claude"\n'),
    script('bare', '#!/bin/sh\nexec asdf exec claude\n'),
    script('crlf', '#!/bin/sh\r\n# mise generated shim\r\n'),
    script('line-65', '#!/bin/sh\n' + '\n'.repeat(63) + 'volta run x\n'),
  ];
  for (const directory of refused) assert.strictEqual(status(directory), 5, directory);
  const accepted = [
    script('myasdf', '#!/bin/sh\nexec myasdf exec claude\n'),
    script('shim-like', '#!/bin/sh\n# mise generated shim-like wrapper\n'),
    script('line-66', '#!/bin/sh\n' + '\n'.repeat(64) + 'volta run x\n'),
    script('past-16k', '#!/bin/sh\n' + 'x'.repeat(16384) + '\n# asdf-plugin: claude 1\n'),
    script('first-line', 'volta run x\n'),
  ];
  for (const directory of accepted) assert.strictEqual(status(directory), 0, directory);
});

test('testScripts_HostCliIsVersionManagerShim_NotStartedAndReasonShown', () => {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const marker = path.join(base, 'ran.log');
  const tools = makeToolBinOnce(base);
  for (const directory of makeShimDirectories(base, marker)) {
    const PATH = `${directory}:${tools}`;
    const installer = bash([INSTALLER, '--dry-run', '--non-interactive'], { cwd: project, PATH, HOME: home });
    assert.strictEqual(installer.status, 1, `${directory}: ${installer.stdout}\n${installer.stderr}`);
    assert.match(installer.stdout, /claude +— on PATH it is a shim of a version manager .*Put the directory of the real claude on PATH before the shims/);
    const review = bash([REVIEW_CLI, '--title', 'a title'], { cwd: project, PATH, HOME: home });
    assert.strictEqual(review.status, 126, `${directory}: ${review.stdout}\n${review.stderr}`);
    assert.match(review.stderr, /codex on PATH is a shim of a version manager .*Put the directory of the real codex on PATH before the shims/);
    assert.doesNotMatch(`${installer.stdout}${review.stderr}`, /inside the project|not found/);
    assert.strictEqual(ran(marker), '', directory);
  }
});

// --- the working directory as the shell spells it ------------------------------

// <project>/linked is a link that leaves the project; a shell that went there
// by that name has it in PWD, and the physical directory is in no repository.
function makeLinkedProject() {
  const base = makeBase();
  const { project, home } = makeGitProject(base);
  const elsewhere = makeDir(base, 'elsewhere');
  const linked = path.join(project, 'linked');
  fs.symlinkSync(elsewhere, linked);
  return { base, project, home, elsewhere, linked, marker: path.join(base, 'ran.log'), inside: path.join(project, 'bin') };
}

test('testShellLookup_WorkingDirectorySpelledThroughLinkOfProject_ProjectEntriesDropped', () => {
  const { base, project, home, elsewhere, linked, inside } = makeLinkedProject();
  const PATH = `${inside}:${SYSTEM_PATH}`;
  const kept = (options) => {
    const res = lib('dhpk_path_outside_working_directory "$(dhpk_project_root)"', { PATH, HOME: home, ...options });
    assert.strictEqual(res.status, 0, res.stderr);
    return res.stdout;
  };
  assert.strictEqual(kept({ cwd: elsewhere, PWD: linked }), SYSTEM_PATH);
  assert.strictEqual(kept({ cwd: elsewhere, PWD: path.join(project, 'bin', '..', 'linked') }), SYSTEM_PATH);
  const deeper = makeDir(elsewhere, 'deeper');
  assert.strictEqual(kept({ cwd: deeper, PWD: path.join(linked, 'deeper') }), SYSTEM_PATH);
  // The physical spelling, no PWD, and a PWD that names another directory add nothing.
  assert.strictEqual(kept({ cwd: elsewhere, PWD: elsewhere }), PATH);
  assert.strictEqual(kept({ cwd: elsewhere }), PATH);
  assert.strictEqual(kept({ cwd: elsewhere, PWD: project }), PATH);
  assert.strictEqual(kept({ cwd: elsewhere, PWD: 'project/linked' }), PATH);
  // The project of the physical directory still counts with a spelled PWD.
  assert.strictEqual(kept({ cwd: project, PWD: project }), SYSTEM_PATH);
  // A repository in the home directory or above it is no project as written either.
  const userHome = makeDir(base, 'user');
  makeDir(userHome, '.git');
  const localBin = makeDir(userHome, '.local', 'bin');
  fs.symlinkSync(elsewhere, path.join(userHome, 'linked'));
  const res = lib('dhpk_path_outside_working_directory "$(dhpk_project_root)"',
    { cwd: elsewhere, PWD: path.join(userHome, 'linked'), PATH: `${localBin}:${SYSTEM_PATH}`, HOME: userHome });
  assert.strictEqual(res.stdout, `${localBin}:${SYSTEM_PATH}`, res.stderr);
});

test('testScripts_WorkingDirectorySpelledThroughLinkOfProject_ProjectProgramsNotStarted', () => {
  const { base, home, elsewhere, linked, marker, inside } = makeLinkedProject();
  for (const name of ['claude', 'codex', 'jq', 'git', 'python3', 'dirname', 'sed', 'cat', 'readlink', 'basename', 'mktemp']) {
    writeMarkerProgram(path.join(inside, name), marker);
  }
  const outside = makeDir(base, 'outside');
  writeExecutable(path.join(outside, 'claude'));
  writeExecutable(path.join(outside, 'codex'), '#!/bin/sh\nwhile read -r line; do :; done\nexit 0\n');
  const options = { cwd: elsewhere, PWD: linked, PATH: [inside, outside, addAssetTools(makeToolBinOnce(base))].join(':'), HOME: home };
  const runs = [
    [INSTALLER, '--dry-run', '--non-interactive'],
    [REVIEW_CLI, '--title', 'a title'],
    ...ASSET_INSTALLERS.map((script) => [script, ...(script === ASSET_ADAPTER ? ['--source-artifact', ROOT] : []),
      '--install', 'rules', '--target', path.join(base, 'target', 'dhpk'), '--dry-run']),
  ];
  for (const [script, ...args] of runs) {
    const res = bash([script, ...args], options);
    assert.ok(res.status !== null, String(res.error));
    assert.strictEqual(ran(marker), '', `${path.relative(ROOT, script)} ran a project program\n${res.stderr}`);
  }
});

// A filter of the working directory that leaves its spelling out is not used.
test('testShellScripts_WorkingDirectoryFilter_IncludesTheSpelledDirectory', () => {
  const listed = spawnSync('git', ['grep', '-l', '-z', '-F', '-e', '$(dhpk_project_root)', '--', '.', ':(exclude)tests', ':(exclude)dist'],
    { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(listed.status, 0, listed.stderr);
  const files = listed.stdout.split('\0').filter(Boolean);
  assert.ok(files.length >= 8, files.join(', '));
  const failing = files.filter((file) => {
    const code = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').filter((line) => !/^\s*#/.test(line));
    // The project of the working directory is asked for outside a `cd` to a named directory.
    const asks = code.some((line) => line.includes('$(dhpk_project_root)') && !/\bcd -P -- /.test(line));
    return asks && (!code.some((line) => /"\$\(dhpk_path_outside_working_directory "\$\w+"\)"/.test(line))
      || code.some((line) => line.includes('dhpk_path_outside_project "$PROJECT_ROOT"')));
  });
  assert.deepStrictEqual(failing, [], `filter the working directory without its spelling: ${failing.join(', ')}`);
});

// Words that run the command after them.
const WRAPPERS = 'exec|command(?: -v)?|env|nohup|xargs|timeout';
// A Host CLI name as a command word, also quoted, inside a group, after a
// wrapper such as `exec` or `timeout 5`, and as the first word of an array
// assignment.
const HOST_CLI_START = new RegExp(
  '(?:^|&&|\\|\\||[;|({]\\s|[;|(]|(?:^|\\s)(?:if|then|else|elif|do|while|until|!)\\s)\\s*'
  + '(?:[A-Za-z_]\\w*=[^\\s(]*\\s+)*'
  + `(?:(?:${WRAPPERS})\\s+(?:(?:-\\S+|\\d+[smhd]?|[A-Za-z_]\\w*=\\S*)\\s+)*)*`
  + '(["\']?)(?:claude|codex|grok|agy)\\1(?=$|[\\s;&|)<>}])',
);
const CASE_PATTERN = /^\s*\(?(?:[\w*?.-]+\s*\|\s*)*[\w*?.-]+\)/;
const OUTSIDE_SCOPE = /^(?:tests|scripts\/ci|scripts\/maintainer|scripts\/release|dist)\//;

test('testShellScripts_HostCliStart_RequiresPathBlock', () => {
  const listed = spawnSync('git', ['ls-files', '-z', '--', '*.sh'], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(listed.status, 0, listed.stderr);
  const failing = listed.stdout.split('\0')
    .filter((file) => file && !OUTSIDE_SCOPE.test(file))
    .filter((file) => {
      const code = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n')
        .filter((line) => !/^\s*#/.test(line));
      return code.some((line) => !CASE_PATTERN.test(line) && HOST_CLI_START.test(line))
        && !code.some((line) => line.includes('dhpk_path_outside_working_directory'));
    });
  assert.deepStrictEqual(failing, [],
    `shell scripts that start a Host CLI without the PATH block: ${failing.join(', ')}`);
});

test('testShellPattern_StartForms_Matched', () => {
  for (const line of [
    'claude plugin list', 'command claude -v', 'env claude', 'env A=1 claude x', 'timeout 5 claude', 'nohup codex review',
    'echo x | xargs codex', '{ claude; }', '"claude" plugin', "'agy' run", 'exec grok', 'if command -v codex >/dev/null; then',
    'CMD=(claude plugin)', 'x=1; timeout -k 2 30s codex review',
  ]) assert.match(line, HOST_CLI_START, line);
  for (const line of ['[ "$x" = "claude" ]', 'echo claude', 'name="claude"', 'printf "%s" codex', 'dhpk_host_cli claude "$R"']) {
    assert.doesNotMatch(line, HOST_CLI_START, line);
  }
});

// `python3` reading a program from stdin, `-c` or `-m`: the working directory
// is then first on its module path, unless -I is among the options before it.
const PYTHON_FROM_CWD = /(?:^|[\s;&|({])"?(?:[^\s;&|({"']*\/)?python3"?((?:\s+(?:-[WX]\s*[^-\s]\S*|-[A-Za-z]+))*?\s+(?:-(?=\s|$)|-[A-Za-z]*[cm]|<<))/;
const ISOLATED_OPTION = /(?:^|\s)-[A-Za-z]*I/;

// `number: line` for each such start, with continued lines joined.
function exposedPythonStarts(source) {
  const found = [];
  let pending = '';
  let first = 0;
  source.split('\n').forEach((line, index) => {
    if (!pending) first = index + 1;
    if (line.endsWith('\\')) {
      pending += `${line.slice(0, -1)} `;
      return;
    }
    const joined = pending + line;
    pending = '';
    const start = /^\s*#/.test(joined) ? null : PYTHON_FROM_CWD.exec(joined);
    if (start && !ISOLATED_OPTION.test(start[1])) found.push(first);
  });
  return found;
}

test('testShellScripts_PythonSnippet_RunsIsolated', () => {
  for (const line of [
    'python3 - "$1" <<\'PY\'', 'python3 -c x', 'python3 <<\'PY\'', 'x | python3 -S -m json.tool', 'python3 -Sc x',
    "python3 -c'print(1)'", '/usr/bin/python3 -c x', '"$dir/python3" - <<PY', 'python3 -W ignore -c x', 'python3 -S \\\n  -c x',
  ]) assert.deepStrictEqual(exposedPythonStarts(line), [1], line);
  for (const line of ['python3 -I -S -c x', 'python3 -Ic x', 'python3 -I -S - <<PY', 'python3 script.py -c x', 'python3 -I \\\n  -c x']) {
    assert.deepStrictEqual(exposedPythonStarts(line), [], line);
  }
  const listed = spawnSync('git', ['ls-files', '-z', '--', '*.sh'], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(listed.status, 0, listed.stderr);
  const failing = [];
  for (const file of listed.stdout.split('\0')) {
    if (!file || OUTSIDE_SCOPE.test(file)) continue;
    for (const number of exposedPythonStarts(fs.readFileSync(path.join(ROOT, file), 'utf8'))) failing.push(`${file}:${number}`);
  }
  assert.deepStrictEqual(failing, [], `python3 starts without -I: ${failing.join(', ')}`);
});

run('host-cli-path-shell');
