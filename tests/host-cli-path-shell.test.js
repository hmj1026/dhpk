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

function bash(args, { cwd, PATH, HOME }) {
  return spawnSync('/bin/bash', args, {
    cwd,
    encoding: 'utf8',
    input: '',
    timeout: 30000,
    env: { PATH, HOME, TMPDIR: process.env.TMPDIR, DHPK_TEST_LIB: LIB },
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

test('testShellLookup_ProjectRoot_NearestGitDirectoryOrWorkingDirectory', () => {
  const base = makeBase();
  const home = makeDir(base, 'home');
  const project = makeDir(base, 'project');
  makeDir(project, '.git');
  const nested = makeDir(project, 'a', 'nested');
  makeDir(nested, '.git');
  const plain = makeDir(base, 'plain', 'sub');
  const rootFrom = (cwd) => {
    const res = lib('dhpk_project_root', { cwd, PATH: SYSTEM_PATH, HOME: home });
    assert.strictEqual(res.status, 0, res.stderr);
    return res.stdout;
  };
  assert.strictEqual(rootFrom(makeDir(project, 'a', 'b')), `${project}\n`);
  assert.strictEqual(rootFrom(makeDir(nested, 'c')), `${nested}\n`);
  assert.strictEqual(rootFrom(plain), `${plain}\n`);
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
  makeDir(home, '.git');
  assert.deepStrictEqual(from(home), [home, SYSTEM_PATH]);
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

// A Host CLI name as a command word, also after `exec` or `command -v` and as
// the first word of an array assignment.
const HOST_CLI_START = new RegExp(
  '(?:^|&&|\\|\\||[;|(]|(?:^|\\s)(?:if|then|else|elif|do|while|until|exec|command -v|!)\\s)\\s*'
  + '(?:[A-Za-z_]\\w*=[^\\s(]*\\s+)*(?:claude|codex|grok|agy)(?=$|[\\s;&|)<>])',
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
        && !code.some((line) => line.includes('dhpk_path_outside_project'));
    });
  assert.deepStrictEqual(failing, [],
    `shell scripts that start a Host CLI without the PATH block: ${failing.join(', ')}`);
});

run('host-cli-path-shell');
