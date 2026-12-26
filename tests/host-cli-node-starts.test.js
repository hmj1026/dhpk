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

// --- one filter of PATH at each entry point ----------------------------------

const LOOKUP = path.join(ROOT, 'scripts', 'lib', 'host-executable.js');
const LAUNCHERS = ['dhpk', 'dhpk-install', 'dhpk-distribution'];
const CALLER_PATH = 'DHPK_CALLER_PATH';

// The Node scripts that the launchers in bin/ start.
function launchedScripts() {
  return [...new Set(LAUNCHERS.flatMap((name) => [
    ...fs.readFileSync(path.join(BIN, name), 'utf8').matchAll(/\$SCRIPT_DIR\/\.\.\/(scripts\/[\w./-]+\.js)/g),
  ].map((match) => match[1])))];
}

// The tracked files that hold `text`.
function filesHolding(text, ...exclude) {
  const res = spawnSync('git', ['grep', '-l', '-z', '-F', '-e', text, '--', '.', ...exclude.map((dir) => `:(exclude)${dir}`)],
    { cwd: ROOT, encoding: 'utf8' });
  assert.ok(res.status === 0 || res.status === 1, res.stderr);
  return res.stdout.split('\0').filter(Boolean).sort();
}

test('testEntryScripts_FirstStatement_NormalizesProcessPath', () => {
  const scripts = launchedScripts().sort();
  assert.strictEqual(scripts.length, 6, scripts.join(', '));
  for (const id of scripts) {
    const statements = fs.readFileSync(path.join(ROOT, id), 'utf8').split('\n')
      .filter((line) => line.trim() !== '' && !/^\s*(?:#!|\/\/|'use strict';)/.test(line));
    const relative = path.relative(path.dirname(path.join(ROOT, id)), LOOKUP).replace(/\.js$/, '');
    const lookup = relative.startsWith('.') ? relative : `./${relative}`;
    assert.strictEqual(statements[0], `if (require.main === module) require('${lookup}').normalizeProcessPath();`, id);
  }
  // Only an entry point may change the PATH of its process.
  assert.deepStrictEqual(filesHolding(').normalizeProcessPath()', 'tests', 'dist'), scripts);
});

test('testCallerPath_Readers_OnlyLaunchersAndTheLookup', () => {
  assert.deepStrictEqual(filesHolding(CALLER_PATH, 'tests', 'dist', 'docs', 'changelog.d'), [
    ...LAUNCHERS.map((name) => `bin/${name}`),
    'scripts/lib/host-executable.js',
    'skills/flow-guide/references/execution-bundle/scripts/lib/host-executable.js',
  ].sort());
  for (const name of LAUNCHERS) {
    const lines = fs.readFileSync(path.join(BIN, name), 'utf8').split('\n')
      .filter((line) => !/^\s*#/.test(line) && line.includes(CALLER_PATH));
    assert.strictEqual(lines.length, name === 'dhpk' ? 2 : 1, `${name}: ${lines.join('\n')}`);
  }
  assert.strictEqual(fs.readFileSync(LOOKUP, 'utf8').split('caller.before').length - 1, 1);
});

// A Node process that normalizes its PATH as an entry point does, then runs `body`.
function afterNormalization(setup, env, body) {
  const source = `const lookup = require(${JSON.stringify(LOOKUP)});\n`
    + `lookup.normalizeProcessPath({ argv: [] });\n${body}`;
  const res = spawnSync(process.execPath, ['-e', source],
    { cwd: setup.repository, env, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0, res.stderr);
  return res.stdout;
}

function markerProgram(setup, file) {
  makeDir(path.dirname(file));
  return writeExecutable(file, `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> '${setup.marker}'\nexit 0\n`);
}

test('testNormalizeProcessPath_HandedCallerPath_UsedForReasonOnly', () => {
  const setup = fixture();
  const inside = path.join(setup.repository, 'bin');
  markerProgram(setup, path.join(inside, 'claude'));
  const outside = path.join(setup.base, 'outside');
  markerProgram(setup, path.join(outside, 'claude'));
  const tools = `${setup.base}/tools:/usr/bin-none`;
  const report = "const found = lookup.resolveHostExecutable('claude');\n"
    + `process.stdout.write([found.reasonCode, found.executable, process.env.${CALLER_PATH}].join(' '));\n`;
  const reason = (env) => afterNormalization(setup, { HOME: setup.env.HOME, ...env }, report);
  const cases = {
    direct: [{ PATH: `${inside}:${tools}` }, 'CLI_INSIDE_PROJECT'],
    handed: [{ PATH: tools, [CALLER_PATH]: `${inside}:${tools}` }, 'CLI_INSIDE_PROJECT'],
    relative: [{ PATH: `bin:${tools}` }, 'CLI_INSIDE_PROJECT'],
    staleOutside: [{ PATH: tools, [CALLER_PATH]: `${outside}:${tools}` }, 'CLI_NOT_FOUND'],
    absent: [{ PATH: tools }, 'CLI_NOT_FOUND'],
  };
  for (const [name, [env, expected]] of Object.entries(cases)) {
    // No executable, and the variable is gone from the process.
    assert.strictEqual(reason(env), `${expected}  `, name);
  }
});

test('testEntryNormalization_PathWalkers_SkipProject', () => {
  const setup = fixture();
  for (const name of ['git', 'bwrap', 'agy', 'codex']) {
    markerProgram(setup, path.join(setup.repository, 'bin', name));
  }
  const env = {
    ...setup.env,
    PATH: ['bin', path.join(setup.repository, 'bin'), setup.base + '/tools', path.dirname(process.execPath), '/usr/bin', '/bin']
      .join(':'),
  };
  afterNormalization(setup, env,
    `require(${JSON.stringify(path.join(ROOT, 'scripts', 'lib', 'consumer-runtime-preflight.js'))})`
    + '.collectRunnerCapabilities({ root: process.cwd() });\n'
    + `require(${JSON.stringify(path.join(ROOT, 'scripts', 'lib', 'host-cli-probe.js'))})`
    + ".runHostCliProbe('codex', ['--version'], { env: process.env, timeoutMs: 5000 });\n");
  assert.strictEqual(fs.existsSync(setup.marker) ? fs.readFileSync(setup.marker, 'utf8') : '', '');
});

test('testDhpkRun_OuterRepositoryOnPath_SrtAndSandboxPathOutside', () => {
  const setup = fixture();
  // The workspace is a repository inside another one.
  const outer = path.join(setup.base, 'outer');
  const workspace = path.join(outer, 'workspace');
  makeDir(outer, '.git');
  fs.renameSync(setup.repository, workspace);
  const outerBin = path.join(outer, 'bin');
  for (const name of ['srt', 'node']) markerProgram(setup, path.join(outerBin, name));
  const seen = path.join(setup.base, 'sandbox-path');
  writeExecutable(path.join(setup.base, 'tools', 'srt'),
    `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(seen)}, process.env.PATH);\n`);
  const env = {
    ...setup.env,
    PATH: [outerBin, path.join(setup.base, 'tools'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };
  const res = spawnSync(path.join(BIN, 'dhpk'), ['run', '--', 'true'],
    { cwd: workspace, env, encoding: 'utf8', input: '', timeout: 60000 });
  assert.strictEqual(fs.existsSync(setup.marker) ? fs.readFileSync(setup.marker, 'utf8') : '', '', res.stderr);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(!fs.readFileSync(seen, 'utf8').split(':').includes(outerBin));
});

test('testDhpkRun_TokenMintWithProjectGitOnPath_NotStarted', () => {
  const setup = fixture();
  setup.git('config', 'remote.origin.url', 'https://github.com/example/fixture.git');
  fs.writeFileSync(path.join(setup.repository, '.agent-safety.json'), JSON.stringify({
    version: 1, protected: ['locked'], writable: ['out/**'], read: [], env: ['GH_TOKEN'], capabilities: [], network: [],
  }));
  fs.writeFileSync(path.join(setup.env.HOME, '.config', 'agent-safety', 'profile.json'),
    JSON.stringify({ version: 1, network: [], env: ['GH_TOKEN'], capabilities: {} }));
  const res = start(setup, path.join(BIN, 'dhpk'), ['run', '--', 'true']);
  assertNoProjectGit(setup, 'run with a token mint', res);
  // The mint ran: its helper has no App identity here.
  assert.match(res.stderr, /Missing or invalid DHPK_AGENT_APP_ID/);
});

// Python reads modules from the environment and the working directory unless it
// runs isolated.
test('testNodeScripts_PythonStart_RunsIsolated', () => {
  const listed = spawnSync('git', ['ls-files', '-z', '--', 'scripts/lib', 'scripts/cli-dispatch', 'scripts/dhpk-*.js'],
    { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(listed.status, 0, listed.stderr);
  const starts = listed.stdout.split('\0').filter((id) => id.endsWith('.js')).flatMap((id) => [
    ...fs.readFileSync(path.join(ROOT, id), 'utf8')
      .matchAll(/\bspawn(?:Sync)?\(\s*(?:'python3'|PYTHON3)\s*,\s*\[([^\]]*)/g),
  ].map((match) => ({ id, args: match[1].trim() })));
  assert.ok(starts.length >= 2, `found ${starts.length} Python starts`);
  assert.deepStrictEqual(starts.filter(({ args }) => !args.startsWith("'-I'")), []);
});

run('host-cli-node-starts');
