'use strict';

// Maintainer host verification script (issue #2406). Every external CLI is a
// stub: PATH holds the stubs plus symlinks to the few system tools needed, so
// no case can reach a real CLI, the real HOME or the network.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { ANSWER_LIMIT_MS } = require('./_lib/run-until-killed');

const REPO = path.resolve(__dirname, '..');
const VERIFY = path.join(REPO, 'scripts', 'maintainer', 'dhpk-four-platform-verify.sh');
const VERSION = '1.2.3';

function which(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, name);
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

const stub = (file, body) => writeFile(file, `#!/bin/sh\n${body}\n`, 0o755);

const TOOLS = makeTempDir('dhpk-4p-tools-');
for (const name of ['bash', 'sh', 'cat', 'mkdir', 'date', 'dirname', 'basename', 'ls', 'sort',
  'tail', 'head', 'tee', 'grep', 'tr', 'rm', 'jq']) {
  const found = which(name);
  assert.ok(found, `test prerequisite missing: ${name}`);
  fs.symlinkSync(found, path.join(TOOLS, name));
}
fs.symlinkSync(process.execPath, path.join(TOOLS, 'node'));

// A tool offered under another name needs a wrapper: a multicall binary such
// as uutils coreutils refuses a symlink whose name it does not know.
const forward = (file, target) => stub(file, `exec '${target}' "$@"`);

// The time-limit tool is kept apart so a case can rename or remove it. Hosts
// without coreutils get a minimal stand-in with the same calling shape.
const TIMEOUT_DIR = makeTempDir('dhpk-4p-timeout-');
const realTimeout = which('timeout') || which('gtimeout');
if (realTimeout) {
  forward(path.join(TIMEOUT_DIR, 'timeout'), realTimeout);
} else {
  writeFile(path.join(TIMEOUT_DIR, 'timeout'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const [, , , , seconds, command, ...args] = process.argv;
const result = spawnSync(command, args, { stdio: 'inherit', timeout: Number(seconds) * 1000 });
process.exit(result.error && result.error.code === 'ETIMEDOUT' ? 124 : result.status ?? 1);
`, 0o755);
}

// The parts of `dhpk-install status --all --json` that the script reads.
function surface(fields = {}, version = VERSION) {
  return {
    state: 'CURRENT',
    installed: true,
    scopes: { user: { installed: true, installedVersion: version } },
    ...fields,
  };
}

const candidate = (role, version) => (version === undefined
  ? { role, exists: false, installed: false, classification: 'ABSENT' }
  : { role, exists: true, installed: true, classification: 'NATIVE_PACKAGE', native: { version } });

const agySurface = ({ version = VERSION, legacy, ...fields } = {}) => surface({
  candidates: [candidate('canonical', version), candidate('legacy-1', legacy)],
  ...fields,
}, version);

const ABSENT = {
  state: 'ABSENT',
  installed: false,
  scopes: { user: { installed: false, installedVersion: null } },
};

const statusOf = (codex = surface(), agy = agySurface()) => ({
  surfaces: { 'codex-native': codex, 'agy-plugin': agy },
});

function fixture() {
  const base = makeTempDir('dhpk-4p-');
  const f = {
    home: path.join(base, 'home dir'),
    project: path.join(base, 'project root'),
    scratch: path.join(base, 'scratch dir'),
    bin: path.join(base, 'bin dir'),
    grok: path.join(base, 'grok dhpk'),
  };
  for (const dir of Object.values(f)) fs.mkdirSync(dir, { recursive: true });
  f.stub = (name, body) => stub(path.join(f.bin, name), body);
  f.drop = (name) => fs.rmSync(path.join(f.bin, name));
  f.homeFile = (relative, content) => writeFile(path.join(f.home, relative), content);
  f.projectFile = (relative, content) => writeFile(path.join(f.project, relative), content);
  const answer = path.join(base, 'grok-answer.json');
  f.grokCalls = path.join(base, 'grok-calls');
  f.grokCwd = path.join(base, 'grok-cwd');
  f.manifest = path.join(f.grok, '.grok-plugin', 'plugin.json');
  // What `grok inspect --json` prints: a text as it is, or a value as JSON.
  f.inspect = (value) => fs.writeFileSync(answer, typeof value === 'string' ? value : JSON.stringify(value));
  f.plugin = (fields) => f.inspect({
    plugins: [{ name: 'other', path: '/nowhere', enabled: false, trusted: false },
      { name: 'dhpk', scope: 'user', path: f.grok, enabled: true, trusted: true, ...fields }],
  });
  f.grokStub = ({ version = "echo 'grok 2.0.25 (0000000)'", inspect = `cat '${answer}'` } = {}) => f.stub('grok', `echo "$*" >> '${f.grokCalls}'
pwd >> '${f.grokCwd}'
case "$*" in
--version) ${version} ;;
'inspect --json') ${inspect} ;;
*) exit 64 ;;
esac`);

  // What `dhpk-install status` prints: a text as it is, or a value as JSON.
  const status = path.join(base, 'status-answer.json');
  f.status = (value) => fs.writeFileSync(status, typeof value === 'string' ? value : JSON.stringify(value));
  f.status(statusOf());

  f.stub('gh', `echo '{"tagName":"v${VERSION}","publishedAt":"x","url":"y"}'`);
  f.stub('dhpk', `echo ${VERSION}`);
  f.stub('dhpk-install', `cat '${status}'`);
  f.stub('claude', 'echo DHPK_CLAUDE_SMOKE_OK');
  f.stub('codex', `out=
while [ $# -gt 0 ]; do [ "$1" = --output-last-message ] && out=$2; shift; done
[ -n "$out" ] && echo DHPK_CODEX_SMOKE_OK > "$out"
pwd`);
  f.stub('agy', 'echo DHPK_AGY_SMOKE_OK');
  f.grokStub();
  f.plugin();
  writeFile(f.manifest, `{"version":"${VERSION}"}`);

  f.homeFile('.claude/plugins/installed_plugins.json', JSON.stringify({
    plugins: { 'dhpk@dhpk': [{ scope: 'user', version: VERSION }] },
  }));
  return f;
}

function verify(f, env = {}, timeoutDir = TIMEOUT_DIR, cwd = f.project, argv = [VERIFY]) {
  const result = spawnSync(path.join(TOOLS, 'bash'), argv, {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
    env: {
      HOME: f.home,
      PATH: [f.bin, timeoutDir, TOOLS].filter(Boolean).join(path.delimiter),
      PROJECT_ROOT: f.project,
      SCRATCH: f.scratch,
      TMPDIR: process.env.TMPDIR || '/tmp',
      ...env,
    },
  });
  assert.ifError(result.error);
  return result;
}

const read = (f, name) => fs.readFileSync(path.join(f.scratch, name), 'utf8');

function line(result, check) {
  const found = result.stdout.split('\n').find((l) => l.split(' ')[1] === check);
  assert.ok(found, `no line for ${check} in:\n${result.stdout}\n${result.stderr}`);
  return found;
}

function expect(result, check, status, pattern) {
  const found = line(result, check);
  assert.ok(found.startsWith(`${status} `), `${check}: expected ${status}, got: ${found}`);
  if (pattern) assert.match(found, pattern);
}

function expectExit(result, code) {
  assert.strictEqual(result.status, code, `exit ${result.status}:\n${result.stdout}\n${result.stderr}`);
}

const PROBES = ['load-claude', 'load-codex', 'load-agy', 'load-grok'];
const VERSIONS = ['version-cli', 'version-claude', 'version-codex', 'version-grok', 'version-agy'];
const STATUS_VERSIONS = ['version-codex', 'version-agy', 'version-agy-legacy'];
const GROK = ['version-grok', 'load-grok'];
const grokCalls = (f) => fs.readFileSync(f.grokCalls, 'utf8').trim().split('\n');
const NO_PROMPT = ['--version', 'inspect --json'];

// Called as `gtimeout -k 5 <limit> <command>`: reports the matched command as
// over the given limit and runs the others, so load cannot end one of them.
function overLimit(match) {
  const dir = makeTempDir('dhpk-4p-gtimeout-');
  const seconds = String(ANSWER_LIMIT_MS / 1000);
  stub(path.join(dir, 'gtimeout'),
    `[ "$3" = "${seconds}" ] || exit 99\nshift 3\ncase "$*" in "${match}"*) exit 124 ;; esac\nexec "$@"`);
  return { dir, env: { DHPK_PROBE_TIMEOUT_SECONDS: seconds } };
}

test('all checks pass: exit 0, clean evidence, summary file', () => {
  const f = fixture();
  const r = verify(f);
  expectExit(r, 0);
  for (const check of ['release', ...VERSIONS, 'install-status', ...PROBES]) expect(r, check, 'PASS');
  expect(r, 'version-agy-legacy', 'SKIP');
  assert.match(r.stdout.trim().split('\n').pop(), /^OVERALL PASS /);
  assert.strictEqual(JSON.parse(read(f, '01-upstream-release.txt')).tagName, `v${VERSION}`);
  JSON.parse(read(f, '03-install-status-all.json'));
  assert.strictEqual(read(f, '03-install-status-all.json.exit'), '0\n');
  assert.strictEqual(read(f, '06-claude-load-probe.txt'), 'DHPK_CLAUDE_SMOKE_OK\n');
  assert.strictEqual(read(f, '06-claude-load-probe.txt.stderr'), '');
  assert.strictEqual(read(f, '07-codex-load-probe.txt').trim(), fs.realpathSync(f.project));
  assert.match(read(f, '02-version-manifests.txt'), /^PASS version-cli /m);
  assert.match(read(f, '02-version-manifests.txt'), /^PASS version-grok 1\.2\.3 /m);
  assert.strictEqual(read(f, '00-verify-run.log'), r.stdout);
  assert.deepStrictEqual(grokCalls(f), NO_PROMPT);
});

test('a reader that stops after one line ends no later check', () => {
  const f = fixture();
  const r = verify(f, {}, TIMEOUT_DIR, f.project, ['-c', '"$0" "$1" | head -n 1; exit "${PIPESTATUS[0]}"', path.join(TOOLS, 'bash'), VERIFY]);
  expectExit(r, 1);
  for (const probe of PROBES) assert.match(read(f, '00-verify-run.log'), new RegExp(`^PASS ${probe} `, 'm'));
});

test('every failing stub CLI gives a FAIL line per platform and exit 1', () => {
  const f = fixture();
  for (const name of ['claude', 'codex', 'agy', 'grok', 'dhpk', 'dhpk-install']) f.stub(name, 'exit 7');
  const r = verify(f);
  expectExit(r, 1);
  for (const check of [...PROBES, 'version-grok', 'version-cli', 'install-status']) expect(r, check, 'FAIL');
});

test('a version that differs from the release is FAIL and names both', () => {
  const f = fixture();
  f.homeFile('.claude/plugins/installed_plugins.json', JSON.stringify({
    plugins: {
      'dhpk@dhpk': [
        { scope: 'user', version: VERSION },
        { scope: 'project', projectPath: '/somewhere/else', version: '0.0.1' },
        { scope: 'local', projectPath: f.project, version: '0.9.0' },
      ],
    },
  }));
  f.status(statusOf(surface({ state: 'DRIFT' }, '0.7.0'), agySurface({ legacy: '0.8.0' })));
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'version-claude', 'FAIL', /0\.9\.0.*1\.2\.3/);
  assert.ok(!line(r, 'version-claude').includes('0.0.1'), 'another project record must be ignored');
  expect(r, 'version-agy-legacy', 'FAIL', /0\.8\.0.*1\.2\.3/);
  expect(r, 'version-agy', 'PASS');
  expect(r, 'version-codex', 'FAIL', /0\.7\.0 != release 1\.2\.3/);
});

test('unparseable version file, status output and release reply are FAIL', () => {
  const f = fixture();
  f.homeFile('.claude/plugins/installed_plugins.json', '');
  f.stub('dhpk-install', ':');
  let r = verify(f);
  expectExit(r, 1);
  for (const check of [...STATUS_VERSIONS, 'version-claude', 'install-status']) expect(r, check, 'FAIL');
  f.stub('gh', 'echo \'{"tagName":"nightly"}\'');
  r = verify(f);
  expectExit(r, 1);
  expect(r, 'release', 'FAIL');
  expect(r, 'version-cli', 'UNAVAILABLE');
});

test('smoke text on stderr, in an echoed prompt or on codex stdout is FAIL', () => {
  const f = fixture();
  f.stub('claude', 'echo DHPK_CLAUDE_SMOKE_OK >&2');
  f.stub('codex', 'echo DHPK_CODEX_SMOKE_OK');
  f.stub('agy', 'printf "%s\\n" "$*"');
  const r = verify(f);
  expectExit(r, 1);
  for (const check of ['load-claude', 'load-codex', 'load-agy']) expect(r, check, 'FAIL');
});

test('a correct reply followed by a non-zero exit is FAIL', () => {
  const f = fixture();
  f.stub('claude', 'echo DHPK_CLAUDE_SMOKE_OK; exit 3');
  f.stub('agy', 'echo DHPK_AGY_SMOKE_OK; exit 3');
  const r = verify(f);
  expectExit(r, 1);
  for (const check of ['load-claude', 'load-agy']) expect(r, check, 'FAIL');
  expect(r, 'load-codex', 'PASS');
});

test('a missing CLI is UNAVAILABLE with exit 2', () => {
  const f = fixture();
  for (const name of ['claude', 'codex', 'agy', 'dhpk', 'dhpk-install']) f.drop(name);
  const r = verify(f);
  expectExit(r, 2);
  for (const check of ['load-claude', 'load-codex', 'load-agy', 'version-cli', 'install-status']) {
    expect(r, check, 'UNAVAILABLE');
  }
});

test('an unreadable release is UNAVAILABLE with exit 2 and probes still run', () => {
  const f = fixture();
  f.stub('gh', 'exit 1');
  const r = verify(f);
  expectExit(r, 2);
  for (const check of ['release', ...VERSIONS]) expect(r, check, 'UNAVAILABLE');
  for (const check of PROBES) expect(r, check, 'PASS');
});

test('an absent surface is SKIP with exit 0', () => {
  const f = fixture();
  for (const dir of [f.home, f.project]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(f.home);
  fs.mkdirSync(f.project);
  for (const name of ['claude', 'codex', 'agy', 'grok']) f.drop(name);
  f.status(statusOf(ABSENT, { ...ABSENT, candidates: [candidate('canonical'), candidate('legacy-1')] }));
  const r = verify(f);
  expectExit(r, 0);
  for (const check of [...VERSIONS.slice(1), 'version-agy-legacy', ...PROBES]) expect(r, check, 'SKIP');
});

test('a probe over its time limit is FAIL, also through gtimeout', () => {
  const f = fixture();
  const limit = overLimit('claude');
  const r = verify(f, limit.env, limit.dir);
  expectExit(r, 1);
  expect(r, 'load-claude', 'FAIL', /timed out/);
  expect(r, 'load-agy', 'PASS');
  expect(r, 'load-grok', 'PASS');
});

test('no timeout or gtimeout makes the probes UNAVAILABLE and starts no grok', () => {
  const f = fixture();
  const r = verify(f, {}, null);
  expectExit(r, 2);
  for (const check of ['load-claude', 'load-codex', 'load-agy', ...GROK]) expect(r, check, 'UNAVAILABLE', /gtimeout/);
  assert.ok(!fs.existsSync(f.grokCalls), 'grok must not start without a time limit');
});

test('APPLY_FIX=1 runs no install command: the first status decides', () => {
  const f = fixture();
  f.stub('dhpk-install', 'echo \'{"surfaces":{}}\'; exit 1');
  f.stub('dhpk', `[ "$1" = install ] && : > "$PROJECT_ROOT/fixed"; echo ${VERSION}`);
  const r = verify(f, { APPLY_FIX: '1' });
  expect(r, 'install-status', 'FAIL', /03-install-status-all\.json/);
  assert.strictEqual(read(f, '03-install-status-all.json.exit'), '1\n');
  assert.ok(!fs.existsSync(path.join(f.project, 'fixed')));
});

test('grok: an inspect answer without a plugin named dhpk is SKIP on both lines', () => {
  const f = fixture();
  f.inspect({ plugins: [{ name: 'dhpk-stacks', path: f.grok, enabled: true, trusted: true }] });
  const r = verify(f);
  expectExit(r, 0);
  for (const check of GROK) expect(r, check, 'SKIP', /not installed/);
});

test('grok: the version is that of the Grok manifest at the reported path', () => {
  const f = fixture();
  writeFile(path.join(f.grok, '.claude-plugin', 'plugin.json'), `{"version":"${VERSION}"}`);
  writeFile(f.manifest, '{"version":"0.9.0"}');
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'version-grok', 'FAIL', /0\.9\.0 != release 1\.2\.3/);
  expect(r, 'load-grok', 'PASS');
});

test('grok: a disabled or untrusted plugin is FAIL on load-grok only', () => {
  for (const [fields, reason] of [
    [{ enabled: false }, /disabled/],
    [{ trusted: false }, /not trusted/],
    [{ enabled: 'true' }, /disabled/],
    [{ trusted: undefined }, /not trusted/],
  ]) {
    const f = fixture();
    f.plugin(fields);
    const r = verify(f);
    expectExit(r, 1);
    expect(r, 'load-grok', 'FAIL', reason);
    expect(r, 'version-grok', 'PASS');
  }
});

test('grok: an answer that is not one object with a plugins list is FAIL', () => {
  for (const answer of ['', 'not json', '[]', 'null', '{}', '{"plugins":{}}', '{"plugins":[]} {"plugins":[]}',
    '{"plugins":[]} trailing']) {
    const f = fixture();
    f.inspect(answer);
    const r = verify(f);
    expectExit(r, 1);
    for (const check of GROK) expect(r, check, 'FAIL', /no plugins list/);
  }
});

test('grok: a failed or over-limit inspect or --version is FAIL on both lines', () => {
  const failed = fixture();
  failed.grokStub({ inspect: 'echo \'{"plugins":[]}\'; exit 3' });
  let r = verify(failed);
  expectExit(r, 1);
  for (const check of GROK) expect(r, check, 'FAIL', /exit 3/);
  for (const command of ['grok inspect', 'grok --version']) {
    const f = fixture();
    const limit = overLimit(command);
    r = verify(f, limit.env, limit.dir);
    expectExit(r, 1);
    for (const check of GROK) expect(r, check, 'FAIL', /timed out/);
    expect(r, 'load-claude', 'PASS');
  }
});

test('grok: a command whose exit status was not written is FAIL on both lines', () => {
  const f = fixture();
  // A directory where the status belongs: the status of this command is lost.
  const status = path.join(f.scratch, '09-grok-version.txt.exit');
  f.grokStub({ version: `mkdir '${status}'; echo 'grok 2.0.25 (0000000)'` });
  const r = verify(f);
  expectExit(r, 1);
  for (const check of GROK) expect(r, check, 'FAIL', /exit status not written/);
  assert.deepStrictEqual(grokCalls(f), ['--version']);
});

test('grok: a manifest without a readable version is FAIL on version-grok', () => {
  for (const content of [null, 'not json', '{}', '{"version":7}', '{"version":""}',
    '{"version":"1.2.3\\n|1.2.3"}', `{"version":"${VERSION}"}{}`]) {
    const f = fixture();
    if (content === null) fs.rmSync(f.manifest);
    else writeFile(f.manifest, content);
    const r = verify(f);
    expectExit(r, 1);
    expect(r, 'version-grok', 'FAIL', /no readable version/);
    expect(r, 'load-grok', 'PASS');
  }
});

test('grok: a plugin entry without an absolute path reads no manifest', () => {
  for (const value of [undefined, 7, '', '.']) {
    const f = fixture();
    f.plugin({ path: value });
    // Would pass if a relative path were read from the directory of the run.
    f.projectFile('.grok-plugin/plugin.json', `{"version":"${VERSION}"}`);
    const r = verify(f);
    expectExit(r, 1);
    expect(r, 'version-grok', 'FAIL', /no readable version/);
  }
});

test('grok: another product is UNAVAILABLE and is not asked to inspect', () => {
  const f = fixture();
  f.grokStub({ version: "echo 'grok-cli 1.0.0'" });
  const r = verify(f);
  expectExit(r, 2);
  for (const check of GROK) expect(r, check, 'UNAVAILABLE', /not Grok Build/);
  assert.deepStrictEqual(grokCalls(f), ['--version']);
});

test('grok: texts of the answer are data and never run or add a report line', () => {
  const f = fixture();
  const ran = path.join(f.project, 'ran');
  const hostile = `$(touch '${ran}')\`touch '${ran}'\``;
  f.grok = path.join(path.dirname(f.grok), 'pkg ; touch ran $(touch ran)\nPASS forged');
  writeFile(path.join(f.grok, '.grok-plugin', 'plugin.json'), JSON.stringify({ version: hostile }));
  f.plugin({ scope: hostile, provides: hostile });
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'version-grok', 'FAIL', /no readable version/);
  expect(r, 'load-grok', 'PASS');
  assert.ok(!fs.existsSync(ran), 'a text of the answer ran');
  assert.ok(!/^PASS forged/m.test(r.stdout), r.stdout);
});

test('trailing garbage or a second document in the status or release is FAIL', () => {
  const f = fixture();
  let r;
  for (const tail of [' garbage', ' {}']) {
    f.status(`${JSON.stringify(statusOf())}${tail}`);
    r = verify(f);
    expectExit(r, 1);
    for (const check of STATUS_VERSIONS) expect(r, check, 'FAIL', /unreadable install status/);
  }
  f.status(statusOf());
  f.stub('gh', `echo '{"tagName":"v${VERSION}"} <html>rate limited'`);
  r = verify(f);
  expectExit(r, 1);
  expect(r, 'release', 'FAIL');
});

test('evidence of an earlier run never decides a later one', () => {
  const f = fixture();
  expectExit(verify(f), 0);
  for (const name of ['gh', 'dhpk', 'dhpk-install', 'claude', 'codex', 'agy', 'grok']) f.stub(name, 'exit 7');
  for (const name of fs.readdirSync(f.scratch)) fs.chmodSync(path.join(f.scratch, name), 0o444);
  fs.chmodSync(f.scratch, 0o555);
  // root ignores the permission bits, so only an unprivileged run can seal.
  const unprivileged = process.getuid() !== 0;
  try {
    const r = verify(f);
    if (unprivileged) {
      expectExit(r, 1);
      assert.ok(!/^PASS /m.test(r.stdout), r.stdout);
    }
  } finally {
    fs.chmodSync(f.scratch, 0o755);
  }
});

test('an evidence or summary file that cannot be replaced is FAIL', () => {
  for (const name of ['00-verify-run.log', '06-claude-load-probe.txt', '10-grok-inspect.json']) {
    const f = fixture();
    fs.mkdirSync(path.join(f.scratch, name));
    const r = verify(f);
    expectExit(r, 1);
    assert.match(r.stdout, /^FAIL evidence /m);
  }
});

test('a missing exit status file is FAIL', () => {
  const f = fixture();
  f.stub('gh', 'mkdir "$SCRATCH/01-upstream-release.txt.exit"');
  f.stub('claude', 'mkdir "$SCRATCH/06-claude-load-probe.txt.exit"; echo DHPK_CLAUDE_SMOKE_OK');
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'release', 'FAIL', /exit status not written/);
  expect(r, 'load-claude', 'FAIL', /exit status not written/);
});

test('dangling symlinks at a package manifest or the Claude plugin file are FAIL', () => {
  const f = fixture();
  const dangle = (file) => {
    fs.rmSync(file, { recursive: true, force: true });
    fs.symlinkSync(path.join(f.home, 'gone'), file);
  };
  dangle(f.manifest);
  dangle(path.join(f.home, '.claude/plugins/installed_plugins.json'));
  for (const name of ['codex', 'agy']) f.drop(name);
  const r = verify(f);
  expectExit(r, 1);
  for (const check of ['version-claude', 'version-grok']) expect(r, check, 'FAIL');
  // A broken installation still counts as installed for the load probes.
  for (const check of ['load-codex', 'load-agy']) expect(r, check, 'UNAVAILABLE');
});

test('a status report or plugin manifest of the wrong shape is FAIL', () => {
  const f = fixture();
  const manifest = '.claude/plugins/installed_plugins.json';
  for (const [status, content] of [
    ['null', '{}'],
    ['{}', '{"plugins":[]}'],
    ['{"surfaces":[]}', '{"plugins":{"dhpk@dhpk":{}}}'],
  ]) {
    f.stub('dhpk-install', `echo '${status}'`);
    f.homeFile(manifest, content);
    const r = verify(f);
    expectExit(r, 1);
    expect(r, 'install-status', 'FAIL');
    expect(r, 'version-claude', 'FAIL');
  }
  f.stub('dhpk-install', `echo '${JSON.stringify(statusOf())}'`);
  f.homeFile(manifest, '{"plugins":{}}');
  const r = verify(f);
  expectExit(r, 0);
  expect(r, 'version-claude', 'SKIP');
});

test('every CLI probe runs in PROJECT_ROOT', () => {
  const f = fixture();
  f.stub('claude', 'pwd >&2; echo DHPK_CLAUDE_SMOKE_OK');
  f.stub('agy', 'pwd >&2; echo DHPK_AGY_SMOKE_OK');
  expectExit(verify(f, {}, TIMEOUT_DIR, f.home), 0);
  const project = `${fs.realpathSync(f.project)}\n`;
  assert.strictEqual(read(f, '06-claude-load-probe.txt.stderr'), project);
  assert.strictEqual(read(f, '07-codex-load-probe.txt'), project);
  assert.strictEqual(read(f, '08-agy-load-probe.txt.stderr'), project);
  assert.strictEqual(fs.readFileSync(f.grokCwd, 'utf8'), project.repeat(2));
});

test('codex and agy versions come from the install status, also when it reports drift', () => {
  const f = fixture();
  f.stub('dhpk-install', `echo '${JSON.stringify(statusOf())}'; exit 1`);
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'install-status', 'FAIL', /exit 1/);
  for (const check of ['version-codex', 'version-agy']) {
    expect(r, check, 'PASS', /1\.2\.3 \(user\) .*03-install-status-all\.json$/);
  }
  expect(r, 'version-agy-legacy', 'SKIP', /not installed/);
  assert.match(read(f, '02-version-manifests.txt'), /^PASS version-agy 1\.2\.3 /m);
});

test('an agy version that differs from the release is FAIL and leaves codex alone', () => {
  const f = fixture();
  f.status(statusOf(surface(), agySurface({ version: '0.7.0', state: 'DRIFT' })));
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'version-agy', 'FAIL', /0\.7\.0 != release 1\.2\.3/);
  expect(r, 'version-codex', 'PASS');
});

test('every installed scope of a surface is compared with the release', () => {
  const f = fixture();
  const scopes = {
    user: { installed: true, installedVersion: VERSION },
    project: { installed: true, installedVersion: '0.9.0' },
    local: { installed: false, installedVersion: '0.0.1' },
  };
  f.status(statusOf(surface({ scopes })));
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'version-codex', 'FAIL', /1\.2\.3 \(user\); installed 0\.9\.0 != release 1\.2\.3 \(project\)/);
  assert.ok(!line(r, 'version-codex').includes('0.0.1'), line(r, 'version-codex'));
});

test('an installed surface without a readable version is FAIL', () => {
  for (const version of [null, undefined, 7, '', 'main', `${VERSION}\n`, `${VERSION}\nuser|${VERSION}`]) {
    const f = fixture();
    const scopes = { user: { installed: true, installedVersion: version } };
    f.status(statusOf(surface({ scopes }), agySurface({ scopes })));
    const r = verify(f);
    expectExit(r, 1);
    for (const check of ['version-codex', 'version-agy']) expect(r, check, 'FAIL', /no readable version/);
  }
  const f = fixture();
  f.status(statusOf(surface({ scopes: {} })));
  expect(verify(f), 'version-codex', 'FAIL', /no readable version/);
});

test('a legacy AGY copy without a native manifest takes the version of the only install', () => {
  const f = fixture();
  const legacy = { role: 'legacy-1', exists: true, installed: true, classification: 'LEGACY_UNBOUND' };
  const only = agySurface({ state: 'STALE' });
  f.status(statusOf(surface(), { ...only, candidates: [candidate('canonical'), legacy] }));
  let r = verify(f);
  expectExit(r, 0);
  expect(r, 'version-agy-legacy', 'PASS', /1\.2\.3 \(legacy-1\)/);
  // Beside another copy the status holds no version of it.
  f.status(statusOf(surface(), { ...only, candidates: [candidate('canonical', VERSION), legacy] }));
  r = verify(f);
  expectExit(r, 1);
  expect(r, 'version-agy-legacy', 'FAIL', /no readable version/);
});

test('a surface that the status does not hold or cannot judge is UNAVAILABLE', () => {
  for (const answer of [
    {},
    { surfaces: {} },
    statusOf({ ...ABSENT, state: 'UNAVAILABLE' }, { ...ABSENT, state: 'UNAVAILABLE' }),
    statusOf({ ...ABSENT, state: 'BLOCKED' }, { ...ABSENT, state: 'BLOCKED' }),
  ]) {
    const f = fixture();
    f.status(answer);
    for (const name of ['codex', 'agy']) f.drop(name);
    const r = verify(f);
    for (const check of [...STATUS_VERSIONS, 'load-codex', 'load-agy']) expect(r, check, 'UNAVAILABLE');
  }
});

test('a codex probe without an answer is UNAVAILABLE when drift hides it, and a leftover receipt alone is SKIP', () => {
  for (const [cliStatus, status] of [
    ['PROBE_TIMEOUT', 'UNAVAILABLE'], ['PROBE_FAILED', 'UNAVAILABLE'], ['NOT_RUN', 'UNAVAILABLE'],
    ['AVAILABLE', 'SKIP'], ['CLI_NOT_INSTALLED', 'SKIP'],
  ]) {
    const f = fixture();
    f.status(statusOf({ ...ABSENT, state: 'DRIFT', cli: { status: cliStatus } }));
    expect(verify(f), 'version-codex', status);
  }
});

test('a surface of the wrong shape is FAIL', () => {
  for (const value of [7, [], {}, { installed: 'no' }]) {
    const f = fixture();
    f.status(statusOf(value, value));
    const r = verify(f);
    expectExit(r, 1);
    for (const check of STATUS_VERSIONS) expect(r, check, 'FAIL', /unreadable install status/);
  }
});

test('without dhpk-install the codex and agy lines are UNAVAILABLE, never SKIP', () => {
  const f = fixture();
  for (const name of ['dhpk-install', 'codex', 'agy']) f.drop(name);
  const r = verify(f);
  expectExit(r, 2);
  for (const check of [...STATUS_VERSIONS, 'load-codex', 'load-agy']) expect(r, check, 'UNAVAILABLE');
});

test('a missing client is SKIP or UNAVAILABLE by the install status', () => {
  const f = fixture();
  for (const name of ['codex', 'agy']) f.drop(name);
  let r = verify(f);
  expectExit(r, 2);
  for (const check of ['load-codex', 'load-agy']) expect(r, check, 'UNAVAILABLE', /not on PATH/);
  f.status(statusOf(ABSENT, { ...ABSENT, candidates: [] }));
  r = verify(f);
  expectExit(r, 0);
  for (const check of ['load-codex', 'load-agy']) expect(r, check, 'SKIP', /not installed/);
});

test('scope names of the status are data and add no record or report line', () => {
  const f = fixture();
  const scopes = { 'x\nPASS forged|1.2.3': { installed: true, installedVersion: '0.9.0' } };
  f.status(statusOf(surface({ scopes })));
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'version-codex', 'FAIL', /0\.9\.0 != release/);
  assert.ok(!/^PASS forged/m.test(r.stdout), r.stdout);
});

run('dhpk-four-platform-verify');
