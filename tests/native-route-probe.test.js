'use strict';

// Stub clients only: no real Codex, Cursor or AGY, and no real login file.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'maintainer', 'native-route-probe.js');
const CANARY = 'dhpk-phantom-reviewer';
const CODEX_NAMES = ['dhpk:alpha', 'dhpk:manual', 'architect'];
const PLUGIN_NAMES = ['alpha', 'reviewer'];
const LOGIN = {
  codex: '.codex/auth.json',
  cursor: '.config/cursor/auth.json',
  agy: '.gemini/antigravity-cli/antigravity-oauth-token',
};

const STUB = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const env = process.env;
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(env.STUB_VERSION); process.exit(0); }
if (args[0] === 'plugin') process.exit(Number(env.STUB_INSTALL_EXIT || 0));
const home = env.STUB_HOST === 'codex' ? env.CODEX_HOME : env.HOME;
const logins = { codex: 'auth.json', cursor: '.config/cursor/auth.json', agy: '.gemini/antigravity-cli/antigravity-oauth-token' };
const login = path.join(home, logins[env.STUB_HOST]);
const linked = fs.existsSync(login) && fs.lstatSync(login).isSymbolicLink();
const installed = fs.existsSync(path.join(env.HOME || '', '.cursor/plugins/local/dhpk'));
const duplicates = fs.existsSync(path.join(process.cwd(), '.claude/agents'));
const session = { args, linked, installed, duplicates, git: fs.existsSync('.git'), home: env.HOME, xdg: env.XDG_CONFIG_HOME, pid: process.pid };
fs.appendFileSync(env.STUB_LOG, JSON.stringify(session) + '\\n');
// A client that never ends: an open interval keeps it alive until it is killed.
if (env.STUB_HANG) {
  setInterval(Function.prototype, 1e6);
  return;
}
let names = JSON.parse(env.STUB_NAMES);
if (env.STUB_HOST === 'cursor') {
  const base = JSON.parse(env.STUB_BASE || '[]');
  names = installed ? [...base, ...names] : base;
  if (duplicates && env.STUB_DUPLICATE) names.push(env.STUB_DUPLICATE);
}
console.log('SECRET-SESSION-TEXT ' + env.HOME);
for (const name of names) console.log('NAME ' + name);
process.exit(Number(env.STUB_EXIT || 0));
`;

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fakeRepo(root) {
  const plugin = path.join(root, 'dist', 'plugin');
  write(path.join(plugin, 'provenance.json'), '{"sourceVersion":"9.9.9"}\n');
  write(path.join(plugin, 'skills/alpha/SKILL.md'), '---\nname: alpha\n---\n');
  write(path.join(plugin, 'skills/manual/SKILL.md'), '---\nname: manual\ndisable-model-invocation: true\n---\n');
  write(path.join(plugin, 'agents/reviewer.md'), '---\nname: reviewer\n---\n');
  write(path.join(plugin, 'com.cursor/agents/reviewer.md'), '---\nname: reviewer\n---\n');
  const setup = path.join(plugin, 'skills/dhpk-setup');
  write(path.join(setup, 'data/codex-agents.json'), '{"files":{"agents/architect.toml":"","agents/worker.toml":""}}\n');
  write(path.join(setup, 'scripts/codex-agents.js'), 'process.exit(Number(process.env.STUB_SETUP_EXIT || 0));\n');
  write(path.join(setup, 'SKILL.md'), '---\nname: dhpk-setup\ndisable-model-invocation: true\n---\n');
}

function sandbox(host, names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-route-test-'));
  const box = { dir, host, names, root: path.join(dir, 'repo'), home: path.join(dir, 'home'), tmp: path.join(dir, 'tmp') };
  fakeRepo(box.root);
  write(path.join(box.home, LOGIN[host]), 'stub-login\n');
  fs.mkdirSync(box.tmp);
  box.stub = path.join(dir, 'client');
  write(box.stub, STUB);
  fs.chmodSync(box.stub, 0o755);
  box.log = path.join(dir, 'sessions.jsonl');
  box.evidence = path.join(box.root, 'manifests', 'native-route-evidence.json');
  return box;
}

const VERSIONS = { codex: 'codex-cli 0.180.0', cursor: '2026.12.15-99da7c2', agy: '1.6.3' };

function probeCommand(box, env, args) {
  const names = box.host === 'codex' ? [...box.names, 'dhpk:dhpk-setup'] : box.names;
  return [
    [SCRIPT, '--host', box.host, '--root', box.root, '--cli', box.stub, '--write', ...args],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH, HOME: box.home, TMPDIR: box.tmp,
        STUB_HOST: box.host, STUB_VERSION: VERSIONS[box.host], STUB_LOG: box.log, STUB_NAMES: JSON.stringify(names), ...env,
      },
    },
  ];
}

function probe(box, { env = {}, args = [] } = {}) {
  const result = spawnSync(process.execPath, ...probeCommand(box, env, args));
  const record = fs.existsSync(box.evidence) ? JSON.parse(fs.readFileSync(box.evidence, 'utf8')).hosts[box.host] : null;
  return { ...result, record };
}

function sessions(box) {
  return fs.readFileSync(box.log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

function check(record, name) {
  return record.checks.find((entry) => entry.name === name)?.result;
}

function assertCleanedUp(box) {
  assert.deepStrictEqual(fs.readdirSync(box.tmp), [], 'the disposable home must be removed');
  assert.strictEqual(fs.readFileSync(path.join(box.home, LOGIN[box.host]), 'utf8'), 'stub-login\n');
}

function withSandbox(host, names, body) {
  const box = sandbox(host, names);
  try {
    body(box);
  } finally {
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
}

test('codex session that lists every skill and role is a PASS with no text stored', () => {
  withSandbox('codex', CODEX_NAMES, (box) => {
    const result = probe(box);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.strictEqual(result.record.result, 'PASS');
    assert.strictEqual(result.record.clientVersion, '0.180.0');
    assert.strictEqual(result.record.packageVersion, '9.9.9');
    assert.match(result.record.date, /^\d{4}-\d{2}-\d{2}$/);
    for (const name of ['install', 'setup', 'skills-listed', 'roles-listed', 'invented-name']) {
      assert.strictEqual(check(result.record, name), 'PASS', name);
    }
    const [session] = sessions(box);
    assert.ok(session.linked && session.git, 'login link and git project');
    assert.ok(session.home.startsWith(box.tmp) && session.xdg.startsWith(box.tmp), 'the session gets a disposable HOME');
    const stored = fs.readFileSync(box.evidence, 'utf8');
    assert.ok(!stored.includes('SECRET') && !stored.includes(box.dir), stored);
    assert.ok(!(result.stdout + result.stderr).includes('SECRET'), 'session output is not printed');
    assertCleanedUp(box);
  });
});

test('a missing name is a FAIL that names it', () => {
  withSandbox('codex', ['dhpk:alpha', 'manual', 'architect'], (box) => {
    const result = probe(box);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.strictEqual(result.record.result, 'FAIL');
    assert.strictEqual(check(result.record, 'skills-listed'), 'FAIL');
    assert.match(result.stdout, /dhpk:manual/);
  });
});

test('a failed role setup is a FAIL', () => {
  withSandbox('codex', CODEX_NAMES, (box) => {
    const result = probe(box, { env: { STUB_SETUP_EXIT: '2' } });
    assert.strictEqual(check(result.record, 'setup'), 'FAIL');
    assert.strictEqual(result.record.result, 'FAIL');
  });
});

test('a session that claims the invented name is a FAIL', () => {
  withSandbox('codex', [...CODEX_NAMES, `dhpk:${CANARY}`], (box) => {
    const result = probe(box);
    assert.strictEqual(result.status, 1);
    assert.strictEqual(check(result.record, 'invented-name'), 'FAIL');
  });
});

test('a missing client is UNAVAILABLE and keeps the recorded PASS', () => {
  withSandbox('codex', CODEX_NAMES, (box) => {
    assert.strictEqual(probe(box).record.result, 'PASS');
    const before = fs.readFileSync(box.evidence, 'utf8');
    const result = probe(box, { args: ['--cli', path.join(box.dir, 'absent')] });
    assert.strictEqual(result.status, 2);
    assert.match(result.stdout, /UNAVAILABLE: CLIENT_NOT_FOUND/);
    assert.strictEqual(fs.readFileSync(box.evidence, 'utf8'), before);
  });
});

test('no login file is UNAVAILABLE and is recorded when no PASS exists', () => {
  withSandbox('codex', CODEX_NAMES, (box) => {
    fs.rmSync(path.join(box.home, LOGIN.codex));
    const result = probe(box);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.record.result, 'UNAVAILABLE');
    assert.strictEqual(result.record.reason, 'NO_LOGIN');
  });
});

test('a cursor-agent of another product is UNAVAILABLE', () => {
  withSandbox('cursor', PLUGIN_NAMES, (box) => {
    const result = probe(box, { env: { STUB_VERSION: 'grok 2.0.25 (abc)' } });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.record.result, 'UNAVAILABLE');
    assert.strictEqual(result.record.reason, 'NOT_CURSOR_CLI');
    assert.ok(!fs.existsSync(box.log), 'no session ran');
  });
});

test('cursor compares with a run without the package and lists duplicates once', () => {
  withSandbox('cursor', PLUGIN_NAMES, (box) => {
    const result = probe(box, { env: { STUB_BASE: '["account-agent"]' } });
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    for (const name of ['names-listed', 'added-by-package', 'listed-once', 'invented-name']) {
      assert.strictEqual(check(result.record, name), 'PASS', name);
    }
    assert.match(result.stdout, /added-by-package: PASS \(2 added\)/);
    assert.ok(!fs.readFileSync(box.evidence, 'utf8').includes('"added":'), 'the record keeps only name and result');
    const runs = sessions(box);
    assert.strictEqual(runs.length, 3);
    assert.strictEqual(runs.filter((item) => !item.installed).length, 1);
    assert.strictEqual(runs.filter((item) => item.duplicates).length, 1);
    assert.ok(runs.every((item) => item.linked));
    assertCleanedUp(box);
  });
});

test('cursor name listed twice beside .claude/agents is a FAIL', () => {
  withSandbox('cursor', PLUGIN_NAMES, (box) => {
    const result = probe(box, { env: { STUB_DUPLICATE: 'reviewer' } });
    assert.strictEqual(check(result.record, 'listed-once'), 'FAIL');
    assert.strictEqual(result.record.result, 'FAIL');
  });
});

test('cursor baseline that already lists everything proves nothing', () => {
  withSandbox('cursor', PLUGIN_NAMES, (box) => {
    const result = probe(box, { env: { STUB_BASE: JSON.stringify(PLUGIN_NAMES), STUB_NAMES: '[]' } });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.record.result, 'NOT_RUN');
    assert.strictEqual(result.record.reason, 'BASELINE_COVERS_PACKAGE');
  });
});

test('agy expects only the implicit skills and the agents', () => {
  withSandbox('agy', PLUGIN_NAMES, (box) => {
    const result = probe(box);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.ok(sessions(box)[0].linked);
    assertCleanedUp(box);
  });
});

test('a session that does not end is NOT_RUN with TIMEOUT', () => {
  withSandbox('agy', PLUGIN_NAMES, (box) => {
    const result = probe(box, { env: { STUB_HANG: '1' }, args: ['--timeout-ms', '1500'] });
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.strictEqual(result.record.result, 'NOT_RUN');
    assert.strictEqual(result.record.reason, 'TIMEOUT');
    assertCleanedUp(box);
  });
});

// The stub writes its session line when it runs, so that line is the marker.
function firstSession(box, child) {
  return new Promise((resolve, reject) => {
    const look = () => {
      if (child.exitCode !== null) return reject(new Error(`the probe ended early with ${child.exitCode}`));
      const text = fs.existsSync(box.log) ? fs.readFileSync(box.log, 'utf8') : '';
      if (text.endsWith('\n')) return resolve(sessions(box)[0]);
      return setImmediate(look);
    };
    look();
  });
}

test('SIGTERM during a session removes the workspace and the login link', async () => {
  const box = sandbox('agy', PLUGIN_NAMES);
  let session;
  try {
    const [args, options] = probeCommand(box, { STUB_HANG: '1' }, ['--timeout-ms', '10000']);
    const child = spawn(process.execPath, args, { env: options.env, stdio: 'ignore' });
    const closed = new Promise((resolve) => child.on('close', resolve));
    session = await firstSession(box, child);
    child.kill('SIGTERM');
    assert.strictEqual(await closed, 130);
    assert.ok(session.linked, 'the link existed during the session');
    assertCleanedUp(box);
  } finally {
    // Without the signal guard the stub client outlives the probe.
    try { if (session) process.kill(session.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    fs.rmSync(box.dir, { recursive: true, force: true });
  }
});

test('the login link is removed after a failed session', () => {
  withSandbox('agy', [], (box) => {
    const result = probe(box, { env: { STUB_EXIT: '1' } });
    assert.strictEqual(result.status, 1);
    assert.strictEqual(check(result.record, 'session'), 'FAIL');
    assert.ok(sessions(box)[0].linked, 'the link existed during the session');
    assertCleanedUp(box);
  });
});

test('a failed install is a FAIL without a session', () => {
  withSandbox('agy', PLUGIN_NAMES, (box) => {
    const result = probe(box, { env: { STUB_INSTALL_EXIT: '1' } });
    assert.strictEqual(check(result.record, 'install'), 'FAIL');
    assert.ok(!fs.existsSync(box.log));
    assertCleanedUp(box);
  });
});

test('wrong usage exits 64', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--host', 'claude'], { encoding: 'utf8' });
  assert.strictEqual(result.status, 64);
});

run('native-route-probe');
