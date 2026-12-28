'use strict';

// Stub clients only: no real Codex, AGY or Grok Build, and no real login file.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { runUntilKilled } = require('./_lib/run-until-killed');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'maintainer', 'native-route-probe.js');
const CANARY = 'dhpk-phantom-reviewer';
const CODEX_NAMES = ['dhpk:alpha', 'dhpk:manual', 'architect'];
const PLUGIN_NAMES = ['alpha', 'reviewer'];
const LOGIN = {
  codex: '.codex/auth.json',
  agy:'.gemini/antigravity-cli/antigravity-oauth-token',
  grok: '.grok/auth.json',
};
const GROK_SKILLS = ['alpha', 'manual', 'dhpk-setup'];
const GROK_AGENTS = ['reviewer'];
// The models of the fixture catalog that the AGY probe must find, and the output of `agy models`.
const AGY_MODELS = ['model-native', 'model-headless'];
const MODEL_LIST = ['Fetching available models...', ...AGY_MODELS.map((id) => `${id}\t${id} (High)`)].join('\n');

const STUB = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const env = process.env;
const args = process.argv.slice(2);
if (env.STUB_HOST === 'grok') {
  grok();
  return;
}
if (args[0] === '--version') { console.log(env.STUB_VERSION); process.exit(0); }
if (args[0] === 'plugin') process.exit(Number(env.STUB_INSTALL_EXIT || 0));
const home = env.STUB_HOST === 'codex' ? env.CODEX_HOME : env.HOME;
const logins = { codex: 'auth.json', agy: '.gemini/antigravity-cli/antigravity-oauth-token' };
const login = path.join(home, logins[env.STUB_HOST]);
const linked = fs.existsSync(login) && fs.lstatSync(login).isSymbolicLink();
const session = { args, linked, git:fs.existsSync('.git'), home: env.HOME, xdg: env.XDG_CONFIG_HOME, pid: process.pid };
fs.appendFileSync(env.STUB_LOG, JSON.stringify(session) + '\\n');
if (args[0] === 'models') {
  process.stdout.write(env.STUB_MODELS);
  process.exit(Number(env.STUB_MODELS_EXIT || 0));
}
// A client that never ends: an open interval keeps it alive until it is killed.
if (env.STUB_HANG) {
  setInterval(Function.prototype, 1e6);
  return;
}
const names = JSON.parse(env.STUB_NAMES);
console.log('SECRET-SESSION-TEXT ' + env.HOME);
for (const name of names) console.log('NAME ' + name);
process.exit(Number(env.STUB_EXIT || 0));

// Grok Build: it has no session here. STUB_GROK changes what inspect answers.
function grok() {
  const options = JSON.parse(env.STUB_GROK || '{}');
  const links = fs.existsSync(env.HOME)
    ? fs.readdirSync(env.HOME, { recursive: true }).filter((name) => fs.lstatSync(path.join(env.HOME, name)).isSymbolicLink())
    : [];
  const call = { args, links, home: env.HOME, grokHome: env.GROK_HOME, git: fs.existsSync('.git') };
  fs.appendFileSync(env.STUB_LOG, JSON.stringify(call) + '\\n');
  if (args[0] === '--version') return console.log(env.STUB_VERSION);
  if (args[0] === 'plugin') { process.exitCode = Number(env.STUB_INSTALL_EXIT || 0); return undefined; }
  if (env.STUB_HANG) return setInterval(Function.prototype, 1e6);
  console.error('SECRET-WARNING ' + env.HOME);
  process.exitCode = Number(env.STUB_EXIT || 0);
  if (options.raw !== undefined) return process.stdout.write(options.raw);
  const installed = options.outside || path.join(env.GROK_HOME, 'installed-plugins', 'p1');
  if (options.linkTo) {
    fs.mkdirSync(options.linkTo, { recursive: true });
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.symlinkSync(options.linkTo, installed);
  }
  fs.mkdirSync(path.join(installed, '.grok-plugin'), { recursive: true });
  const manifest = { name: 'dhpk', version: options.version || '9.9.9' };
  const manifestFile = path.join(installed, '.grok-plugin', 'plugin.json');
  if (options.manifestDirectory) fs.mkdirSync(manifestFile);
  else fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const sourceRoot = options.sourceRoot || installed;
  const source = (file) => ({ type: 'plugin', plugin_name: options.from || 'dhpk', path: sourceRoot + '/./' + file });
  const pluginPath = options.pathValue === undefined ? installed : options.pathValue;
  return console.log(JSON.stringify({
    plugins: [{ name: 'dhpk', path: pluginPath, enabled: options.enabled !== false, trusted: options.trusted !== false }],
    skills: (options.skills || JSON.parse(env.STUB_SKILLS))
      .map((name) => ({ name, description: 'SECRET-SESSION-TEXT', source: source('skills/' + name + '/SKILL.md') })),
    agents: [{ name: 'explore', source: { type: 'builtin' } }].concat((options.agents || JSON.parse(env.STUB_AGENTS))
      .map((name) => ({ name: 'dhpk:' + name, source: source('agents/' + name + '.md') }))),
  }));
}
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
  const setup = path.join(plugin, 'skills/dhpk-setup');
  write(path.join(setup, 'data/codex-agents.json'), '{"files":{"agents/architect.toml":"","agents/worker.toml":""}}\n');
  write(path.join(setup, 'scripts/codex-agents.js'), 'process.exit(Number(process.env.STUB_SETUP_EXIT || 0));\n');
  write(path.join(setup, 'SKILL.md'), '---\nname: dhpk-setup\ndisable-model-invocation: true\n---\n');
  const routes = [
    ['agy', 'agy', AGY_MODELS[0]], ['claude-code', 'agy', AGY_MODELS[1]], ['codex-cli', 'agy', AGY_MODELS[1]],
    ['cursor', 'agy', 'model-of-grok-build'], ['codex-cli', 'codex-cli', 'model-of-codex'],
  ].map(([host, target_agent, model_id]) => ({ host, target_agent, model_id }));
  write(path.join(root, 'manifests', 'provider-model-catalog.json'), JSON.stringify({ routes }));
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

const VERSIONS = { codex: 'codex-cli 0.180.0', agy:'1.6.3', grok: 'grok 2.0.25 (d45bc0d81417) [unified]' };

function probeCommand(box, env, args) {
  const names = box.host === 'codex' ? [...box.names, 'dhpk:dhpk-setup'] : box.names;
  return [
    [SCRIPT, '--host', box.host, '--root', box.root, '--cli', box.stub, '--write', ...args],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH, HOME: box.home, TMPDIR: box.tmp,
        STUB_HOST: box.host, STUB_VERSION: VERSIONS[box.host], STUB_LOG: box.log, STUB_NAMES: JSON.stringify(names),
        STUB_SKILLS: JSON.stringify(GROK_SKILLS), STUB_AGENTS: JSON.stringify(GROK_AGENTS), STUB_MODELS: MODEL_LIST, ...env,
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

test('a client of another product is UNAVAILABLE', () => {
  withSandbox('agy', PLUGIN_NAMES, (box) => {
    const result = probe(box, { env: { STUB_VERSION: 'grok 2.0.25 (abc)' } });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.record.result, 'UNAVAILABLE');
    assert.strictEqual(result.record.reason, 'NOT_AGY_CLI');
    assert.ok(!fs.existsSync(box.log), 'no session ran');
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

test('agy models that lists every catalog model is a PASS, asked from the logged-in disposable home', () => {
  withSandbox('agy', PLUGIN_NAMES, (box) => {
    const result = probe(box);
    assert.strictEqual(check(result.record, 'catalog-models'), 'PASS', result.stdout + result.stderr);
    const asked = sessions(box).find((call) => call.args[0] === 'models');
    assert.ok(asked.linked && asked.home.startsWith(box.tmp), 'the list is asked with the login, in the disposable HOME');
  });
});

test('a catalog model that agy models does not list is a FAIL that names it', () => {
  withSandbox('agy', PLUGIN_NAMES, (box) => {
    const result = probe(box, { env: { STUB_MODELS: `${AGY_MODELS[0]}\tModel (High)\n` } });
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.strictEqual(check(result.record, 'catalog-models'), 'FAIL');
    assert.ok(result.stdout.includes(AGY_MODELS[1]), result.stdout);
    assert.ok(!result.stdout.includes(AGY_MODELS[0]), 'only the missing model is named: ' + result.stdout);
  });
});

test('an empty list or a failed agy models is a FAIL', () => {
  for (const env of [{ STUB_MODELS: '' }, { STUB_MODELS_EXIT: '1' }]) {
    withSandbox('agy', PLUGIN_NAMES, (box) => {
      const result = probe(box, { env });
      assert.strictEqual(result.status, 1, JSON.stringify(env) + result.stdout + result.stderr);
      assert.strictEqual(check(result.record, 'catalog-models'), 'FAIL', JSON.stringify(env));
      assertCleanedUp(box);
    });
  }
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

const grokProbe = (box, options, extra = {}) => probe(box, { env: { STUB_GROK: JSON.stringify(options), ...extra } });

test('grok installs with the registry commands, asks inspect and sends no prompt', () => {
  withSandbox('grok', [], (box) => {
    const result = probe(box);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.strictEqual(result.record.result, 'PASS');
    assert.strictEqual(result.record.clientVersion, '2.0.25');
    assert.deepStrictEqual(result.record.checks.map((item) => item.name),
      ['install', 'inspect', 'plugin-enabled', 'package-version', 'skills-listed', 'agents-listed']);
    const made = sessions(box);
    assert.deepStrictEqual(made.map((call) => call.args), [
      ['--version'],
      ['plugin', 'marketplace', 'add', box.root],
      ['plugin', 'install', 'dhpk', '--trust'],
      ['inspect', '--json'],
    ]);
    for (const call of made) {
      assert.deepStrictEqual(call.links, [], 'no login file is linked');
      assert.ok(call.home.startsWith(box.tmp) && call.grokHome.startsWith(box.tmp), 'a disposable home');
    }
    assert.ok(made.at(-1).git, 'inspect runs in a new project');
    const stored = fs.readFileSync(box.evidence, 'utf8');
    assert.ok(!stored.includes('SECRET') && !stored.includes(box.dir), stored);
    assert.ok(!(result.stdout + result.stderr).includes('SECRET'), 'client output is not printed');
    assertCleanedUp(box);
  });
});

test('grok needs no login', () => {
  withSandbox('grok', [], (box) => {
    fs.rmSync(path.join(box.home, LOGIN.grok));
    const result = probe(box);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  });
});

test('grok fails on a missing skill, also an explicit-only one, or a missing agent', () => {
  for (const [options, name, missing] of [
    [{ skills: ['alpha', 'dhpk-setup'] }, 'skills-listed', /manual/],
    [{ agents: [] }, 'agents-listed', /dhpk:reviewer/],
  ]) {
    withSandbox('grok', [], (box) => {
      const result = grokProbe(box, options);
      assert.strictEqual(result.status, 1, result.stdout + result.stderr);
      assert.strictEqual(check(result.record, name), 'FAIL');
      assert.match(result.stdout, missing);
    });
  }
});

test('grok counts only names that the installed plugin registered', () => {
  withSandbox('grok', [], (box) => {
    const result = grokProbe(box, { from: 'other' });
    assert.strictEqual(check(result.record, 'skills-listed'), 'FAIL');
    assert.strictEqual(check(result.record, 'agents-listed'), 'FAIL');
  });
});

test('grok does not count names whose source is outside the installed plugin', () => {
  withSandbox('grok', [], (box) => {
    const result = grokProbe(box, { sourceRoot: path.join(box.dir, 'other-copy') });
    assert.strictEqual(check(result.record, 'plugin-enabled'), 'PASS', result.stdout + result.stderr);
    assert.strictEqual(check(result.record, 'skills-listed'), 'FAIL');
    assert.strictEqual(check(result.record, 'agents-listed'), 'FAIL');
  });
});

test('a grok plugin path that links out of the disposable home is not the installed copy', () => {
  withSandbox('grok', [], (box) => {
    const result = grokProbe(box, { linkTo: path.join(box.dir, 'linked-copy') });
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.strictEqual(check(result.record, 'plugin-enabled'), 'FAIL');
  });
});

test('a hostile shape of the grok answer or package fails a check', () => {
  for (const [options, name] of [
    [{ pathValue: { toString: 1, valueOf: 1 } }, 'plugin-enabled'],
    [{ manifestDirectory: true }, 'package-version'],
  ]) {
    withSandbox('grok', [], (box) => {
      const result = grokProbe(box, options);
      assert.strictEqual(result.record?.result, 'FAIL', result.stdout + result.stderr);
      assert.strictEqual(check(result.record, name), 'FAIL', JSON.stringify(options));
    });
  }
});

test('grok fails on a disabled, untrusted or other plugin copy and on another version', () => {
  for (const [options, name] of [
    [{ enabled: false }, 'plugin-enabled'],
    [{ trusted: false }, 'plugin-enabled'],
    [{ version: '0.0.1' }, 'package-version'],
    [{ outside: 'OUTSIDE' }, 'plugin-enabled'],
  ]) {
    withSandbox('grok', [], (box) => {
      const given = options.outside ? { outside: path.join(box.dir, 'other-copy') } : options;
      const result = grokProbe(box, given);
      assert.strictEqual(result.status, 1, JSON.stringify(options) + result.stdout);
      assert.strictEqual(check(result.record, name), 'FAIL', JSON.stringify(options));
    });
  }
});

test('an inspect answer that is not the expected object is a failed check', () => {
  const answers = [
    ['not json', {}],
    ['null', {}],
    ['{"plugins":{},"skills":[],"agents":[]}', {}],
    ['{"plugins":[],"agents":[]}', {}],
    [undefined, { STUB_EXIT: '1' }],
  ];
  for (const [raw, extra] of answers) {
    withSandbox('grok', [], (box) => {
      const result = grokProbe(box, { raw }, extra);
      assert.strictEqual(result.status, 1, `${raw}: ${result.stdout}${result.stderr}`);
      assert.strictEqual(check(result.record, 'inspect'), 'FAIL', String(raw));
    });
  }
  withSandbox('grok', [], (box) => {
    const result = grokProbe(box, { raw: '{"plugins":[null],"skills":[null],"agents":[7]}' });
    assert.strictEqual(result.status, 1, result.stdout + result.stderr);
    assert.strictEqual(check(result.record, 'plugin-enabled'), 'FAIL');
  });
});

test('a failed grok install is a FAIL and inspect is not asked', () => {
  withSandbox('grok', [], (box) => {
    const result = probe(box, { env: { STUB_INSTALL_EXIT: '1' } });
    assert.strictEqual(check(result.record, 'install'), 'FAIL');
    assert.ok(!sessions(box).some((call) => call.args[0] === 'inspect'));
  });
});

test('no grok and another product named grok are UNAVAILABLE', () => {
  withSandbox('grok', [], (box) => {
    const absent = probe(box, { args: ['--cli', path.join(box.dir, 'absent')] });
    assert.strictEqual(absent.status, 2);
    assert.strictEqual(absent.record.reason, 'CLIENT_NOT_FOUND');
    const other = probe(box, { env: { STUB_VERSION: 'grok-cli 1.0.0' } });
    assert.strictEqual(other.record.result, 'UNAVAILABLE');
    assert.strictEqual(other.record.reason, 'NOT_GROK_BUILD');
  });
});

test('a grok inspect that does not end is NOT_RUN with TIMEOUT', () => {
  withSandbox('grok', [], (box) => {
    const { result } = runUntilKilled({
      limitMs: 1000,
      run: (limit) => {
        fs.rmSync(box.log, { force: true });
        return probe(box, { env: { STUB_HANG: '1' }, args: ['--timeout-ms', String(limit)] });
      },
      killed: (done) => done.record?.reason === 'TIMEOUT',
      reached: () => fs.existsSync(box.log) && sessions(box).some((call) => call.args[0] === 'inspect'),
    });
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.strictEqual(result.record.result, 'NOT_RUN');
    assertCleanedUp(box);
  });
});

test('wrong usage exits 64', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--host', 'claude'], { encoding: 'utf8' });
  assert.strictEqual(result.status, 64);
});

test('--host cursor is refused as an unknown Host', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--host', 'cursor'], { encoding: 'utf8' });
  assert.strictEqual(result.status, 64);
  assert.match(result.stderr, /--host must be codex, agy or grok/);
});

run('native-route-probe');
