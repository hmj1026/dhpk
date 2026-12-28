'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./_lib/temp-dir');
const { pollUntil, processGroupGone, killRecorded } = require('./_lib/poll-until');
const { CHILD_LIFETIME_MS, runUntilKilled, callWithOuterLimit, ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');
const { REMEDIATION, link, syncedWhileInactive, writeSkill } = require('./_lib/claude-plugin-fixture');
const { runHostCliProbe, hostCliProbeEvidence, refusedHostCliProbe } = require('../scripts/lib/host-cli-probe');

// --- probe ---

const SH = '/bin/sh';

const groupGone = (pid) => pollUntil(() => processGroupGone(pid));

// Runs `body` with the shell line that records the pid of a probed shell, which
// leads its own group, and kills what is left of the group afterwards.
function withRecordedShell(body) {
  const pidFile = path.join(makeTempDir('dhpk-host-cli-pids-'), 'pids');
  try {
    body(`echo $$ >> '${pidFile}'; `);
  } finally {
    killRecorded(pidFile);
  }
}

const HANG_SHELL = `sleep ${CHILD_LIFETIME_MS / 1000}`;

// For a probed shell that lives until it is killed: a probe without its limit
// fails at the outer one, and the cleanup of the case runs.
const probeHungShell = (script, options) => callWithOuterLimit(require.resolve('../scripts/lib/host-cli-probe'),
  'runHostCliProbe', [SH, ['-c', script], options]);

test('exit 0 reports exact exit code, no signal, no timeout, duration, and both tails', () => {
  const result = runHostCliProbe(SH, ['-c', 'printf out-ok; printf err-ok >&2'], { timeoutMs: 10000 });
  assert.strictEqual(result.exitCode, 0);
  assert.strictEqual(result.signal, null);
  assert.strictEqual(result.timedOut, false);
  assert.strictEqual(result.outputLimited, false);
  assert.strictEqual(result.error, null);
  assert.ok(Number.isInteger(result.durationMs) && result.durationMs >= 0, String(result.durationMs));
  assert.strictEqual(result.stdout, 'out-ok');
  assert.strictEqual(result.stderr, 'err-ok');
  assert.strictEqual(result.stdoutTail, 'out-ok');
  assert.strictEqual(result.stderrTail, 'err-ok');
});

test('a non-zero exit keeps the exact inner exit code and stderr diagnostics', () => {
  const result = runHostCliProbe(SH, ['-c', 'echo "bad flag" >&2; exit 3'], { timeoutMs: 10000 });
  assert.strictEqual(result.exitCode, 3);
  assert.strictEqual(result.signal, null);
  assert.strictEqual(result.timedOut, false);
  assert.strictEqual(result.stderrTail, 'bad flag\n');
});

test('an inner timeout exit 124 is preserved and flagged as timed out', () => {
  const result = runHostCliProbe(SH, ['-c', 'echo "inner deadline" >&2; exit 124'], { timeoutMs: 10000 });
  assert.strictEqual(result.exitCode, 124);
  assert.strictEqual(result.signal, null);
  assert.strictEqual(result.timedOut, true);
  assert.strictEqual(result.stderrTail, 'inner deadline\n');
});

test('a shell wrapper around an inner exit 124 does not turn it into exit 0', () => {
  const result = runHostCliProbe(SH, ['-c', `${SH} -c 'exit 124'; status=$?; echo "wrapped $status" >&2; exit $status`], { timeoutMs: 10000 });
  assert.strictEqual(result.exitCode, 124);
  assert.strictEqual(result.timedOut, true);
  assert.match(result.stderrTail, /wrapped 124/);
});

test('elapsed duration reflects real child run time', () => {
  const result = runHostCliProbe(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { timeoutMs: 10000 });
  assert.strictEqual(result.exitCode, 0);
  assert.ok(result.durationMs >= 250, `durationMs ${result.durationMs} must cover the 300 ms child`);
});

test('a runner timeout kills the process group and keeps bounded partial output', () => withRecordedShell((record) => {
  const { result } = runUntilKilled({
    limitMs: 300,
    run: (timeoutMs) => probeHungShell(`${record}echo PARTIAL_OUT; echo PARTIAL_ERR >&2; ${HANG_SHELL}`, { timeoutMs }),
    killed: (probe) => probe.timedOut === true,
    reached: (probe) => probe.stdoutTail === 'PARTIAL_OUT\n' && probe.stderrTail === 'PARTIAL_ERR\n',
  });
  assert.strictEqual(result.timedOut, true);
  assert.strictEqual(result.exitCode, null);
  assert.strictEqual(result.signal, 'SIGKILL');
  assert.ok(result.durationMs >= 250, String(result.durationMs));
  assert.strictEqual(result.stdoutTail, 'PARTIAL_OUT\n');
  assert.strictEqual(result.stderrTail, 'PARTIAL_ERR\n');
  assert.ok(Number.isInteger(result.pid) && result.pid > 0);
  assert.ok(groupGone(result.pid), 'the timed-out sleep grandchild must be reaped with its process group');
}));

test('output a little shorter than the tail limit is kept whole', () => {
  const result = runHostCliProbe(process.execPath, ['-e', 'process.stdout.write("A".repeat(40) + "END")'], { timeoutMs: 10000, tailBytes: 64 });
  assert.strictEqual(result.stdoutTail, `${'A'.repeat(40)}END`);
});

test('stdout and stderr tails are byte-bounded, keep the newest bytes, and never split UTF-8', () => {
  const script = 'process.stdout.write("A".repeat(5000) + "OUT_END"); process.stderr.write("中".repeat(400) + "ERR_END");';
  const result = runHostCliProbe(process.execPath, ['-e', script], { timeoutMs: 10000, tailBytes: 64 });
  assert.strictEqual(result.exitCode, 0);
  assert.strictEqual(result.stdout.length, 5007);
  assert.ok(Buffer.byteLength(result.stdoutTail) <= 64);
  assert.ok(result.stdoutTail.endsWith('OUT_END'), result.stdoutTail);
  assert.ok(Buffer.byteLength(result.stderrTail) <= 64);
  assert.ok(result.stderrTail.endsWith('ERR_END'), result.stderrTail);
  assert.ok(!result.stderrTail.includes('\uFFFD'), result.stderrTail);
  assert.ok(/^中+ERR_END$/.test(result.stderrTail), result.stderrTail);
});

test('output beyond maxBuffer is reported as outputLimited with partial tails and a reaped group', () => withRecordedShell((record) => {
  // `yes` ends by itself on the closed pipe; only the background sleep shows a group that was not reaped.
  const result = probeHungShell(`${record}${HANG_SHELL} & echo FIRST_LINE; yes overflow`, { timeoutMs: 10000, maxBuffer: 4096, tailBytes: 32 });
  assert.strictEqual(result.outputLimited, true);
  assert.strictEqual(result.timedOut, false);
  assert.strictEqual(result.exitCode, null);
  assert.ok(Buffer.byteLength(result.stdoutTail) <= 32);
  assert.match(result.stdoutTail, /overflow/);
  assert.ok(groupGone(result.pid), 'an output-limited process group must be reaped');
}));

test('a missing executable reports ENOENT without claiming a timeout', () => {
  const dir = makeTempDir('dhpk-host-cli-probe-');
  const result = runHostCliProbe(path.join(dir, 'missing-host-cli'), ['--version'], { timeoutMs: 1000 });
  assert.strictEqual(result.error && result.error.code, 'ENOENT');
  assert.strictEqual(result.exitCode, null);
  assert.strictEqual(result.timedOut, false);
});

test('buffer encoding returns raw stdout bytes while tails stay text', () => {
  const result = runHostCliProbe(SH, ['-c', 'printf raw'], { timeoutMs: 10000, encoding: 'buffer' });
  assert.ok(Buffer.isBuffer(result.stdout));
  assert.strictEqual(result.stdout.toString('utf8'), 'raw');
  assert.strictEqual(result.stdoutTail, 'raw');
});

test('a non-positive timeout is rejected before spawning', () => {
  assert.throws(() => runHostCliProbe(SH, ['-c', 'true'], { timeoutMs: 0 }), /timeoutMs/);
});

test('evidence exposes the structured probe fields with redacted tails', () => {
  const result = runHostCliProbe(SH, ['-c', 'echo "token=secret-value" >&2; exit 124'], { timeoutMs: 10000 });
  const evidence = hostCliProbeEvidence(result, (text) => text.replace(/secret-value/g, '<redacted>'));
  assert.deepStrictEqual(Object.keys(evidence), ['exitCode', 'signal', 'timedOut', 'durationMs', 'stdoutTail', 'stderrTail']);
  assert.strictEqual(evidence.exitCode, 124);
  assert.strictEqual(evidence.timedOut, true);
  assert.strictEqual(evidence.stderrTail, 'token=<redacted>\n');
});

test('a refused probe has the same structured shape without a child process', () => {
  const error = Object.assign(new Error('sandbox unavailable'), { code: 'DHPK_NETWORK_SANDBOX_UNAVAILABLE' });
  const refused = refusedHostCliProbe(error);
  assert.strictEqual(refused.exitCode, 125);
  assert.strictEqual(refused.timedOut, false);
  assert.strictEqual(refused.durationMs, 0);
  assert.strictEqual(refused.error, error);
  assert.strictEqual(refused.pid, null);
  assert.strictEqual(refused.stdoutTail, '');
  assert.strictEqual(refused.stderrTail, '');
});

// --- node starts ---

// A project can hold untrusted files, so the Node code of a dhpk command must
// not start a program that the project supplies. Each entry point filters PATH
// once; literal checks hold that, and the runs prove it with programs in the
// project.

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const VERIFY_HANDOFF = path.join(ROOT, 'scripts', 'cli-dispatch', 'verify-handoff.js');
const MANAGED_VERIFY_HANDOFF = path.join(ROOT, 'skills', 'flow-guide', 'references', 'execution-bundle',
  'scripts', 'cli-dispatch', 'verify-handoff.js');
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

// Commands that work only on a dhpk checkout and take no consumer project.
const CHECKOUT_ONLY = [
  'scripts/build/build.js',
  'scripts/ci/gen-claude-marketplace-package.js',
  'scripts/ci/gen-claude-profile-bundles.js',
  'scripts/ci/gen-host-manifests.js',
  'scripts/ci/regenerate-test-durations.js',
  'scripts/maintainer/native-route-probe.js',
  'scripts/release/consumer-runtime-preflight.js',
  'scripts/release/release-rehearsal.js',
];
// A path below scripts/ in a `node` command, after any directory or variable.
const NODE_COMMAND = /\bnode\s+["']?(?:[^\s"'`]*\/)?(scripts\/[\w./-]+\.js)/g;

function read(id) {
  return fs.readFileSync(path.join(ROOT, id), 'utf8');
}

function trackedScripts() {
  const res = spawnSync('git', ['ls-files', '-z', '--', 'scripts'], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  return res.stdout.split('\0').filter((id) => id.endsWith('.js'));
}

// The scripts that a command in `source` names, as text or as `['node', ...]`.
function printedScripts(source) {
  const found = [...source.matchAll(NODE_COMMAND)].map((match) => match[1]);
  if (!source.includes("['node', ")) return found;
  found.push(...[...source.matchAll(/\}\/(scripts\/[\w./-]+\.js)`/g)].map((match) => match[1]));
  for (const match of source.matchAll(/path\.join\(\w+, 'scripts'((?:, '[\w.-]+')+)\)/g)) {
    const id = ['scripts', ...match[1].split("'").filter((part) => /^[\w.-]+$/.test(part))].join('/');
    if (id.endsWith('.js')) found.push(id);
  }
  return found;
}

// (b): the commands that the guide shows and that dhpk prints.
function commandScripts(tracked) {
  const sources = ['docs/platform-installation.md', 'scripts/claude-duplicate-remediation.js',
    ...tracked.filter((id) => id.startsWith('scripts/lib/'))];
  return sources.flatMap((id) => printedScripts(read(id))).filter((id) => tracked.includes(id));
}

// (c): a script that starts directly and takes the directory of a project.
function projectOptionScripts(tracked) {
  return tracked.filter((id) => !id.startsWith('scripts/maintainer/')).filter((id) => {
    const source = read(id);
    return (source.startsWith('#!') || source.includes('require.main === module'))
      && /['"]--(?:project-root|workspace)\b/.test(source);
  });
}

// Every script that a user is told to start for a project, with its sources.
function entryScripts() {
  const tracked = trackedScripts();
  const sources = { a: launchedScripts(), b: commandScripts(tracked), c: projectOptionScripts(tracked) };
  const stale = CHECKOUT_ONLY.filter((id) => !sources.b.includes(id) && !sources.c.includes(id));
  assert.deepStrictEqual(stale, [], 'no longer named by a command');
  return [...new Set([...sources.a, ...sources.b, ...sources.c])]
    .filter((id) => !CHECKOUT_ONLY.includes(id)).sort();
}

// The tracked files that hold `text`.
function filesHolding(text, ...exclude) {
  const res = spawnSync('git', ['grep', '-l', '-z', '-F', '-e', text, '--', '.', ...exclude.map((dir) => `:(exclude)${dir}`)],
    { cwd: ROOT, encoding: 'utf8' });
  assert.ok(res.status === 0 || res.status === 1, res.stderr);
  return res.stdout.split('\0').filter(Boolean).sort();
}

test('testEntryScripts_FirstStatement_NormalizesProcessPath', () => {
  const scripts = entryScripts();
  assert.strictEqual(launchedScripts().length, 6);
  const missing = scripts.filter((id) => {
    const statements = read(id).split('\n')
      .filter((line) => line.trim() !== '' && !/^\s*(?:#!|\/\/|'use strict';)/.test(line));
    const relative = path.relative(path.dirname(path.join(ROOT, id)), LOOKUP).replace(/\.js$/, '');
    const lookup = relative.startsWith('.') ? relative : `./${relative}`;
    return statements[0] !== `if (require.main === module) require('${lookup}').normalizeProcessPath();`;
  });
  assert.deepStrictEqual(missing, [], `no filter as the first statement: ${missing.join(', ')}`);
  // Only an entry point may change the PATH of its process.
  assert.deepStrictEqual(filesHolding(').normalizeProcessPath()', 'tests', 'dist'), scripts);
});

test('testDuplicateRemediation_ProjectGitOnPath_NotStarted', () => {
  // The fake claude of the fixture answers; its project has a receipt.
  const fx = syncedWhileInactive('remediation-path');
  const project = fs.realpathSync(fx.project);
  const marker = path.join(fx.root, 'project-ran.log');
  const init = spawnSync('git', ['-C', project, 'init', '-q'], { env: fx.env, encoding: 'utf8' });
  assert.strictEqual(init.status, 0, init.stderr);
  // The directory alias that the remediation converts.
  writeSkill(path.join(project, '.agents', 'skills'), 'own');
  fs.rmSync(path.join(project, '.claude', 'skills'), { recursive: true, force: true });
  link('../.agents/skills', path.join(project, '.claude', 'skills'));
  makeDir(project, 'bin');
  writeExecutable(path.join(project, 'bin', 'git'), `#!/bin/sh\nprintf '%s\\n' "git $*" >> '${marker}'\nexit 1\n`);
  const env = { ...fx.env, PATH: `${path.join(project, 'bin')}:${fx.env.PATH}` };
  const res = spawnSync(process.execPath, [REMEDIATION, '--project-root', project, '--preview', '--json'],
    { cwd: project, env, encoding: 'utf8', timeout: ANSWER_LIMIT_MS });
  assert.strictEqual(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '', '', res.stderr);
  assert.ok(res.status !== null, String(res.error));
  assert.ok(res.stdout.trim().startsWith('{'), `no report: ${res.status}\n${res.stdout}${res.stderr}`);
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
    + `.runHostCliProbe('codex', ['--version'], { env: process.env, timeoutMs: ${ANSWER_LIMIT_MS} });\n`);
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

run('host-cli-probe');
