'use strict';

// A project can hold untrusted files, so the Node code of a dhpk command must
// not start a program that the project supplies. A structural check covers
// every module that a consumer entry point loads; the runs below prove the
// lookup with a `git` in the project.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { codeOnly, collectFileMapClosure } = require('../scripts/lib/installer-modules');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const VERIFY_HANDOFF = path.join(ROOT, 'scripts', 'cli-dispatch', 'verify-handoff.js');
const MANAGED_VERIFY_HANDOFF = path.join(ROOT, 'skills', 'flow-guide', 'references', 'execution-bundle',
  'scripts', 'cli-dispatch', 'verify-handoff.js');
// Its `require` takes a name at run time, as the directory package build allows.
const NON_LITERAL_REQUIRE = new Set(['skills/flow-guide/scripts/_lib/runtime-loader.js']);
const START = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(/g;
const LITERAL_PROGRAM = /^\s*(['"`])((?:(?!\1)[^\\\n])*)\1/;
const FILTERED = /\benvironmentOutsideProject\s*\(/;

// The scripts that the launchers in bin/ start, and the dispatch entry points.
function entryPoints() {
  const started = ['dhpk', 'dhpk-install', 'dhpk-distribution'].flatMap((name) => [
    ...fs.readFileSync(path.join(BIN, name), 'utf8').matchAll(/\$SCRIPT_DIR\/\.\.\/(scripts\/[\w./-]+\.js)/g),
  ].map((match) => match[1]));
  const runtime = 'scripts/cli-dispatch/dispatch-runtime';
  return [...new Set([
    ...started,
    'scripts/cli-dispatch/verify-handoff.js',
    ...fs.readdirSync(path.join(ROOT, runtime)).filter((name) => name.endsWith('.js')).map((name) => `${runtime}/${name}`),
  ])];
}

function consumerModules() {
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.strictEqual(listed.status, 0, listed.stderr);
  const files = new Map(listed.stdout.split('\0').filter((id) => /\.(?:js|json)$/.test(id))
    .map((id) => [id, { get content() { return fs.readFileSync(path.join(ROOT, id)); } }]));
  return collectFileMapClosure(files, entryPoints(), { allowNonLiteral: NON_LITERAL_REQUIRE })
    .filter((id) => !id.endsWith('.json'));
}

// The offset after the parenthesis that closes the one before `from`.
function callEnd(code, from) {
  let depth = 1;
  for (let index = from; index < code.length; index += 1) {
    if (code[index] === '(') depth += 1;
    else if (code[index] === ')') depth -= 1;
    if (depth === 0) return index + 1;
  }
  return code.length;
}

// `file:line: function 'program'` for each start of a bare program name whose environment
// does not come from environmentOutsideProject.
function unfilteredStarts(id, source) {
  const code = codeOnly(source);
  return [...code.matchAll(START)].flatMap((match) => {
    const open = match.index + match[0].length;
    const program = LITERAL_PROGRAM.exec(source.slice(open));
    if (!program || program[2].includes('/')) return [];
    if (FILTERED.test(code.slice(open, callEnd(code, open)))) return [];
    const line = source.slice(0, match.index).split('\n').length;
    return [`${id}:${line}: ${match[0].replace(/\W+$/, '')} '${program[2]}'`];
  });
}

test('testStartCheck_StartForms_Reported', () => {
  const source = [
    "spawnSync('git', ['a']);",
    'childProcess.execFileSync("git", args, { cwd: root, env: process.env });',
    "exec('ls -l');",
    "spawn('git', args, { env: environmentOutsideProject(process.env, { projectRoot: root }) });",
    "spawnSync('/usr/bin/python3', []);",
    'spawnSync(process.execPath, []);',
    "// spawnSync('git')",
  ].join('\n');
  assert.deepStrictEqual(unfilteredStarts('a.js', source), [
    "a.js:1: spawnSync 'git'", "a.js:2: execFileSync 'git'", "a.js:3: exec 'ls -l'",
  ]);
});

test('testConsumerModules_BareProgramStart_UsesEnvironmentOutsideProject', () => {
  const modules = consumerModules();
  assert.ok(modules.length > 40, `closure of ${modules.length} modules`);
  const found = modules.flatMap((id) => unfilteredStarts(id, fs.readFileSync(path.join(ROOT, id), 'utf8')));
  assert.deepStrictEqual(found, [], found.join('\n'));
});

// --- runs with a project git -------------------------------------------------

function makeDir(...parts) {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeExecutable(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

// A committed repository with a `bin/git` that records its start and then
// answers as the system git.
function fixture() {
  const base = fs.realpathSync(makeTempDir('dhpk-node-starts-'));
  const home = makeDir(base, 'home');
  const repository = makeDir(base, 'repository');
  const marker = path.join(base, 'project-ran.log');
  const tools = makeDir(base, 'tools');
  writeExecutable(path.join(tools, 'srt'), '#!/bin/sh\nexit 0\n');
  const env = {
    HOME: home,
    XDG_STATE_HOME: path.join(base, 'state'),
    TMPDIR: process.env.TMPDIR || '/tmp',
    PATH: [path.join(repository, 'bin'), tools, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };
  const systemEnv = { ...env, PATH: '/usr/bin:/bin' };
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: repository, env: systemEnv, encoding: 'utf8' });
    assert.strictEqual(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git('init', '-q');
  makeDir(repository, 'bin');
  fs.writeFileSync(path.join(repository, 'owned.txt'), 'owned\n');
  fs.writeFileSync(path.join(repository, '.agent-safety.json'), JSON.stringify({
    version: 1, protected: ['locked'], writable: ['out/**'], read: [], env: [], capabilities: [], network: [],
  }));
  writeExecutable(path.join(repository, 'bin', 'git'),
    `#!/bin/sh\nprintf '%s\\n' "git $*" >> '${marker}'\nPATH=/usr/bin:/bin exec git "$@"\n`);
  git('add', '-A');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  makeDir(home, '.config', 'agent-safety');
  fs.writeFileSync(path.join(home, '.config', 'agent-safety', 'profile.json'),
    JSON.stringify({ version: 1, network: [], env: [], capabilities: {} }));
  return { base, repository, marker, env, git };
}

function assertNoProjectGit(setup, label, result) {
  assert.ok(result.status !== null, String(result.error));
  const ran = fs.existsSync(setup.marker) ? fs.readFileSync(setup.marker, 'utf8') : '';
  assert.strictEqual(ran, '', `${label} ran the project git`);
}

function start(setup, file, args) {
  return spawnSync(file, args, { cwd: setup.repository, env: setup.env, encoding: 'utf8', input: '', timeout: 60000 });
}

test('testDhpkRunAndCheckPaths_ProjectGitOnPath_NotStarted', () => {
  const setup = fixture();
  for (const args of [['run', '--', 'true'], ['check', 'paths'], ['check', 'paths', '--history']]) {
    const res = start(setup, path.join(BIN, 'dhpk'), args);
    assertNoProjectGit(setup, args.join(' '), res);
    assert.strictEqual(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
  }
});

test('testVerifyHandoff_ProjectGitOnPath_NotStartedAndDownstreamKeepsPath', () => {
  const setup = fixture();
  const receipt = path.join(setup.base, 'handoff.json');
  fs.writeFileSync(receipt, JSON.stringify({
    status: 'DONE',
    headSha: setup.git('rev-parse', 'HEAD'),
    files: { 'owned.txt': crypto.createHash('sha256').update('owned\n').digest('hex') },
  }));
  for (const script of [VERIFY_HANDOFF, MANAGED_VERIFY_HANDOFF]) {
    const res = start(setup, process.execPath, [script, '--root', setup.repository, '--handoff', receipt,
      '--assigned-file', 'owned.txt', '--require-committed', '--',
      process.execPath, '-e', 'process.stdout.write(process.env.PATH)']);
    assertNoProjectGit(setup, script, res);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(res.stdout, setup.env.PATH);
  }
});

run('host-cli-node-starts');
