'use strict';

// Maintainer host verification scripts (issue #2406). Every external CLI is a
// stub: PATH holds the stubs plus symlinks to the few system tools needed, so
// no case can reach a real CLI, the real HOME or the network.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { ANSWER_LIMIT_MS, CHILD_LIFETIME_MS } = require('./_lib/run-until-killed');
const { killRecorded } = require('./_lib/poll-until');

const REPO = path.resolve(__dirname, '..');
const VERIFY = path.join(REPO, 'scripts', 'maintainer', 'dhpk-four-platform-verify.sh');
const CURSOR = path.join(REPO, 'scripts', 'maintainer', 'dhpk-cursor-probe.sh');
const VERSION = '1.2.3';
const AGY_CANONICAL = '.gemini/config/plugins/dhpk/plugin.json';
const AGY_LEGACY = '.gemini/antigravity-cli/plugins/dhpk/plugin.json';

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

const OFFICIAL_PASS = '{"status":"PASS","reason_code":"READY"}';
// Outlives every limit around it, so only the script's time limit can end the
// call. Records its pid for the cleanup of the case.
const HANG_PIDS = path.join(TOOLS, 'hang-pids');
const HANG = `echo $$ >> '${HANG_PIDS}'\nexec '${which('sleep')}' ${CHILD_LIFETIME_MS / 1000}`;

function fixture() {
  const base = makeTempDir('dhpk-4p-');
  const f = {
    home: path.join(base, 'home dir'),
    project: path.join(base, 'project root'),
    scratch: path.join(base, 'scratch dir'),
    bin: path.join(base, 'bin dir'),
    root: path.join(base, 'dhpk root'),
  };
  for (const dir of Object.values(f)) fs.mkdirSync(dir, { recursive: true });
  f.stub = (name, body) => stub(path.join(f.bin, name), body);
  f.drop = (name) => fs.rmSync(path.join(f.bin, name));
  f.homeFile = (relative, content) => writeFile(path.join(f.home, relative), content);
  f.projectFile = (relative, content) => writeFile(path.join(f.project, relative), content);
  f.legacy = (version, body) => stub(path.join(f.home, '.local/share/cursor-agent/versions', version, 'cursor-agent'), body);

  f.stub('gh', `echo '{"tagName":"v${VERSION}","publishedAt":"x","url":"y"}'`);
  f.stub('dhpk', `echo ${VERSION}`);
  f.stub('dhpk-install', 'echo \'{"surfaces":{}}\'');
  f.stub('claude', 'echo DHPK_CLAUDE_SMOKE_OK');
  f.stub('codex', `out=
while [ $# -gt 0 ]; do [ "$1" = --output-last-message ] && out=$2; shift; done
[ -n "$out" ] && echo DHPK_CODEX_SMOKE_OK > "$out"
pwd`);
  f.stub('agy', 'echo DHPK_AGY_SMOKE_OK');
  f.stub('grok', 'echo DHPK_CURSOR_SMOKE_OK');
  f.stub('cursor-agent', 'echo path-cursor-agent');

  f.homeFile('.claude/plugins/installed_plugins.json', JSON.stringify({
    plugins: { 'dhpk@dhpk': [{ scope: 'user', version: VERSION }] },
  }));
  f.projectFile('.codex/.dhpk-installed.json', `{"plugin_version":"${VERSION}"}`);
  f.projectFile('.cursor/.dhpk-installed.json', `{"plugin_version":"${VERSION}"}`);
  f.homeFile('.cursor/plugins/local/dhpk-agent/plugin.json', `{"version":"${VERSION}"}`);
  f.homeFile('.cursor/plugins/local/dhpk-cursor/.cursor-plugin/plugin.json', `{"version":"${VERSION}"}`);
  f.homeFile(AGY_CANONICAL, `{"version":"${VERSION}"}`);
  writeFile(path.join(f.root, 'scripts/release/cursor-agent-probe.js'), `
const r = require('node:child_process').spawnSync('cursor-agent', ['probe'], { encoding: 'utf8' });
process.stdout.write(r.stdout);
process.exit(r.status);
`);
  return f;
}

function exec(script, f, env = {}, timeoutDir = TIMEOUT_DIR, cwd = f.project) {
  const result = spawnSync(path.join(TOOLS, 'bash'), [script], {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
    env: {
      HOME: f.home,
      PATH: [f.bin, timeoutDir, TOOLS].filter(Boolean).join(path.delimiter),
      PROJECT_ROOT: f.project,
      SCRATCH: f.scratch,
      DHPK_ROOT: f.root,
      TMPDIR: process.env.TMPDIR || '/tmp',
      ...env,
    },
  });
  assert.ifError(result.error);
  return result;
}

const verify = (f, env, timeoutDir) => exec(VERIFY, f, env, timeoutDir);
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

const PROBES = ['load-claude', 'load-codex', 'load-agy', 'load-cursor'];
const VERSIONS = ['version-cli', 'version-claude', 'version-codex', 'version-cursor-sync',
  'version-cursor-agent', 'version-cursor-package', 'version-agy'];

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
  assert.strictEqual(read(f, '00-verify-run.log'), r.stdout);
});

test('every failing stub CLI gives a FAIL line per platform and exit 1', () => {
  const f = fixture();
  for (const name of ['claude', 'codex', 'agy', 'grok', 'cursor-agent', 'dhpk', 'dhpk-install']) f.stub(name, 'exit 7');
  const r = verify(f);
  expectExit(r, 1);
  for (const check of [...PROBES, 'version-cli', 'install-status']) expect(r, check, 'FAIL');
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
  f.homeFile(AGY_LEGACY, '{"version":"0.8.0"}');
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'version-claude', 'FAIL', /0\.9\.0.*1\.2\.3/);
  assert.ok(!line(r, 'version-claude').includes('0.0.1'), 'another project record must be ignored');
  expect(r, 'version-agy-legacy', 'FAIL', /0\.8\.0.*1\.2\.3/);
  expect(r, 'version-agy', 'PASS');
});

test('unparseable version file, status output and release reply are FAIL', () => {
  const f = fixture();
  f.projectFile('.codex/.dhpk-installed.json', 'not json');
  f.projectFile('.cursor/.dhpk-installed.json', '{}');
  f.homeFile('.claude/plugins/installed_plugins.json', '');
  f.stub('dhpk-install', ':');
  let r = verify(f);
  expectExit(r, 1);
  for (const check of ['version-codex', 'version-cursor-sync', 'version-claude', 'install-status']) expect(r, check, 'FAIL');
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
  f.stub('grok', 'echo DHPK_CURSOR_SMOKE_OK >&2');
  const r = verify(f);
  expectExit(r, 1);
  for (const check of PROBES) expect(r, check, 'FAIL');
});

test('a correct reply followed by a non-zero exit is FAIL', () => {
  const f = fixture();
  f.stub('claude', 'echo DHPK_CLAUDE_SMOKE_OK; exit 3');
  f.stub('agy', 'echo DHPK_AGY_SMOKE_OK; exit 3');
  f.stub('grok', 'echo DHPK_CURSOR_SMOKE_OK; exit 3');
  const r = verify(f);
  expectExit(r, 1);
  for (const check of ['load-claude', 'load-agy', 'load-cursor']) expect(r, check, 'FAIL');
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
  for (const name of ['claude', 'codex', 'agy', 'grok', 'cursor-agent']) f.drop(name);
  const r = verify(f);
  expectExit(r, 0);
  for (const check of [...VERSIONS.slice(1), 'version-agy-legacy', ...PROBES]) expect(r, check, 'SKIP');
});

test('one missing Cursor package is FAIL, not SKIP', () => {
  const f = fixture();
  fs.rmSync(path.join(f.home, '.cursor/plugins/local/dhpk-cursor'), { recursive: true });
  const r = verify(f);
  expectExit(r, 1);
  expect(r, 'load-cursor', 'FAIL');
});

test('a probe over its time limit is FAIL, also through gtimeout', () => {
  const f = fixture();
  const gdir = makeTempDir('dhpk-4p-gtimeout-');
  // Called as `gtimeout -k 5 <limit> <command>`: reports the claude probe as
  // over the given limit and runs the others, so load cannot end one of them.
  const seconds = String(ANSWER_LIMIT_MS / 1000);
  stub(path.join(gdir, 'gtimeout'), `[ "$3 $4" = "${seconds} claude" ] && exit 124\nshift 3\nexec "$@"`);
  const r = verify(f, { DHPK_PROBE_TIMEOUT_SECONDS: seconds }, gdir);
  expectExit(r, 1);
  expect(r, 'load-claude', 'FAIL', /timed out/);
  expect(r, 'load-agy', 'PASS');
});

test('no timeout or gtimeout makes the probes UNAVAILABLE', () => {
  const f = fixture();
  // Grok also needs the limit tool, so only the official Cursor path is left.
  f.legacy('2026.02.01-b', `echo '${OFFICIAL_PASS}'`);
  const r = verify(f, {}, null);
  expectExit(r, 2);
  for (const check of ['load-claude', 'load-codex', 'load-agy']) expect(r, check, 'UNAVAILABLE', /gtimeout/);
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

test('cursor probe: the official path alone is enough, newest executable version', () => {
  const f = fixture();
  f.legacy('2026.01.01-a', 'exit 1');
  f.legacy('2026.02.01-b', `echo '${OFFICIAL_PASS}'`);
  fs.mkdirSync(path.join(f.home, '.local/share/cursor-agent/versions/2026.03.01-empty'));
  f.stub('grok', 'exit 7');
  const r = exec(CURSOR, f);
  expectExit(r, 0);
  assert.match(r.stdout, /official_probe: PASS\/READY/);
});

test('cursor probe: the grok path alone is enough', () => {
  const r = exec(CURSOR, fixture());
  expectExit(r, 0);
  assert.match(r.stdout, /grok_smoke: smoke OK/);
});

test('cursor probe: exit 1 when both paths fail, judged on parsed JSON', () => {
  const f = fixture();
  f.legacy('2026.02.01-b', 'echo \'{"status":"FAIL","reason_code":"X","inner":{"status":"PASS","reason_code":"READY"}}\'');
  f.stub('grok', 'echo DHPK_CURSOR_SMOKE_OK >&2');
  const r = exec(CURSOR, f);
  expectExit(r, 1);
  assert.strictEqual(read(f, 'grok-smoke.txt'), '');
});

test('cursor probe: a hanging grok is cut off and a missing grok is unavailable', () => {
  const f = fixture();
  f.stub('grok', HANG);
  let hung;
  try {
    hung = exec(CURSOR, f, { DHPK_PROBE_TIMEOUT_SECONDS: '1' });
  } finally {
    killRecorded(HANG_PIDS);
  }
  expectExit(hung, 1);
  assert.match(hung.stdout, /grok_smoke: .*timed out/);
  // With no legacy cursor-agent either, no path can run.
  f.drop('grok');
  const missing = exec(CURSOR, f);
  expectExit(missing, 3);
  assert.match(missing.stdout, /grok_smoke: unavailable/);
});

test('cursor probe: exit 1 when the only runnable path fails', () => {
  const f = fixture();
  f.drop('grok');
  f.legacy('2026.02.01-b', 'exit 1');
  expectExit(exec(CURSOR, f), 1);
});

test('no runnable Cursor path is UNAVAILABLE with exit 2', () => {
  const f = fixture();
  f.drop('grok');
  const r = verify(f);
  expectExit(r, 2);
  expect(r, 'load-cursor', 'UNAVAILABLE', /no Cursor CLI path could run/);
});

test('cursor probe: exit 2 when a package is missing', () => {
  const f = fixture();
  fs.rmSync(path.join(f.home, '.cursor/plugins/local/dhpk-agent'), { recursive: true });
  expectExit(exec(CURSOR, f), 2);
});

test('cursor probe: DHPK_ROOT defaults to the checkout holding the script', () => {
  const r = exec(CURSOR, fixture(), { DHPK_ROOT: '' });
  assert.ok(r.stdout.includes(`dhpk_root: ${REPO}\n`), r.stdout);
});

test('trailing garbage or a second document in a version file or release is FAIL', () => {
  const f = fixture();
  f.projectFile('.codex/.dhpk-installed.json', `{"plugin_version":"${VERSION}"} garbage`);
  f.projectFile('.cursor/.dhpk-installed.json', `{"plugin_version":"${VERSION}"}{}`);
  let r = verify(f);
  expectExit(r, 1);
  expect(r, 'version-codex', 'FAIL');
  expect(r, 'version-cursor-sync', 'FAIL');
  f.stub('gh', `echo '{"tagName":"v${VERSION}"} <html>rate limited'`);
  r = verify(f);
  expectExit(r, 1);
  expect(r, 'release', 'FAIL');
});

test('evidence of an earlier run never decides a later one', () => {
  const f = fixture();
  expectExit(verify(f), 0);
  for (const name of ['gh', 'dhpk', 'dhpk-install', 'claude', 'codex', 'agy', 'grok']) f.stub(name, 'exit 7');
  const sealed = [f.scratch, path.join(f.scratch, '09-cursor-probe')];
  const files = sealed.flatMap((dir) => fs.readdirSync(dir).map((name) => path.join(dir, name)))
    .filter((file) => !sealed.includes(file));
  for (const file of [...files, ...sealed]) fs.chmodSync(file, sealed.includes(file) ? 0o555 : 0o444);
  // root ignores the permission bits, so only an unprivileged run can seal.
  const unprivileged = process.getuid() !== 0;
  try {
    const r = verify(f);
    if (unprivileged) {
      expectExit(r, 1);
      assert.ok(!/^PASS /m.test(r.stdout), r.stdout);
    }
  } finally {
    for (const dir of sealed) fs.chmodSync(dir, 0o755);
  }
});

test('an evidence or summary file that cannot be replaced is FAIL', () => {
  for (const name of ['00-verify-run.log', '06-claude-load-probe.txt']) {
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

test('dangling symlinks at a package, a version file or its directory are FAIL', () => {
  const f = fixture();
  const dangle = (file) => {
    fs.rmSync(file, { recursive: true, force: true });
    fs.symlinkSync(path.join(f.root, 'gone'), file);
  };
  const local = path.join(f.home, '.cursor/plugins/local');
  dangle(path.join(local, 'dhpk-agent'));
  dangle(path.join(local, 'dhpk-cursor'));
  dangle(path.join(f.home, '.claude/plugins/installed_plugins.json'));
  dangle(path.join(f.project, '.codex'));
  dangle(path.join(f.project, '.cursor/.dhpk-installed.json'));
  dangle(path.join(f.home, '.gemini/config/plugins/dhpk'));
  for (const name of ['codex', 'agy']) f.drop(name);
  const r = verify(f);
  expectExit(r, 1);
  for (const check of [...VERSIONS.slice(1), 'load-cursor']) expect(r, check, 'FAIL');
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
  f.stub('dhpk-install', 'echo \'{"surfaces":{}}\'');
  f.homeFile(manifest, '{"plugins":{}}');
  const r = verify(f);
  expectExit(r, 0);
  expect(r, 'version-claude', 'SKIP');
});

test('the claude, codex and agy probes run in PROJECT_ROOT', () => {
  const f = fixture();
  f.stub('claude', 'pwd >&2; echo DHPK_CLAUDE_SMOKE_OK');
  f.stub('agy', 'pwd >&2; echo DHPK_AGY_SMOKE_OK');
  expectExit(exec(VERIFY, f, {}, TIMEOUT_DIR, f.root), 0);
  const project = `${fs.realpathSync(f.project)}\n`;
  assert.strictEqual(read(f, '06-claude-load-probe.txt.stderr'), project);
  assert.strictEqual(read(f, '07-codex-load-probe.txt'), project);
  assert.strictEqual(read(f, '08-agy-load-probe.txt.stderr'), project);
});

run('dhpk-four-platform-verify');
