'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const grokBuild = require('../benchmarks/reachability/lib/hosts/grok-build');
const { collectSecrets, redactText } = require('../benchmarks/reachability/lib/safety');
const { exportArm } = require('../benchmarks/reachability/lib/arms');
const fx = require('./_lib/reachability-fixture');

const REQUIRED_HELP = ['--single', '--model', '--output-format', 'stream-json', '--always-approve', '--cwd', '--no-memory', '--no-subagents', '--disable-web-search', '--tools', '--disallowed-tools'];
const HELP = `grok ${REQUIRED_HELP.join(' ')}\n`;

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-grok-build-test-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function putFile(file, text = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function writeAuth(home, values = null) {
  const auth = path.join(home, '.grok', 'auth.json');
  fs.mkdirSync(path.dirname(auth), { recursive: true });
  fs.writeFileSync(auth, JSON.stringify(values || {
    sessions: {
      'cursor::session': { key: 'fake-session-key-123456', refresh_token: 'fake-refresh-token-123456' },
      'https://auth.example::fake-user-id-123456': { email: 'tester@example.invalid', user_id: 'fake-user-id-123456' },
    },
  }));
  return auth;
}

const fakeSystem = () => ({});

function fakeExec({ help = HELP, version = 'grok test\n', trust = true, unpack = true } = {}) {
  const calls = [];
  const execFileSync = (bin, args, options) => {
    calls.push({ bin, args, options });
    if (args[0] === '--version') return version;
    if (args[0] === '--help') return help;
    if (args[0] === '--trust') {
      if (!trust) throw Object.assign(new Error('unknown flag'), { status: 2 });
      return version;
    }
    if (args[0] === 'models') {
      if (unpack) {
        const runtime = path.join(options.env.HOME, '.grok', 'runtime', 'runtime-fixture-sha');
        fs.mkdirSync(runtime, { recursive: true });
        putFile(path.join(runtime, 'host-dist'), 'synthetic runtime');
      }
      return 'You are not authenticated.\n';
    }
    throw new Error(`unexpected probe ${args.join(' ')}`);
  };
  return { calls, execFileSync };
}

function preflightDeps(execFileSync, workBase) {
  return { detectSystem: fakeSystem, execFileSync, workBase };
}

test('stream-json parser normalizes shell, read, function, result and incomplete events', () => {
  // Synthetic fixtures follow the locally documented stream-json schema. Real-run fixtures belong to the live-run work.
  const events = [
    { type: 'system', subtype: 'init', model: 'composer-2.5' },
    { type: 'user', message: { role: 'user', content: [] } },
    { type: 'thinking', subtype: 'delta', text: 'ignored thinking' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ignored interim answer' }] } },
    { type: 'tool_call', subtype: 'started', call_id: 'shell-ok', tool_call: { shellToolCall: { args: { command: 'printf ok' } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 'shell-ok', tool_call: { shellToolCall: { args: { command: 'printf ok' }, result: { success: { stdout: 'ok' } } } } },
    { type: 'tool_call', subtype: 'started', call_id: 'shell-fail', tool_call: { shellToolCall: { args: { command: 'false' } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 'shell-fail', tool_call: { shellToolCall: { args: { command: 'false' }, result: { failure: { message: 'exit status 1' } } } } },
    { type: 'tool_call', subtype: 'started', call_id: 'shell-spawn', tool_call: { shellToolCall: { args: { command: 'missing-command' } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 'shell-spawn', tool_call: { shellToolCall: { args: { command: 'missing-command' }, result: { spawnError: { message: 'not found' } } } } },
    { type: 'tool_call', subtype: 'started', call_id: 'read-ok', tool_call: { readToolCall: { args: { path: 'src/main.js', offset: 1 } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 'read-ok', tool_call: { readToolCall: { args: { path: 'src/main.js', offset: 1 }, result: { success: { content: 'source' } } } } },
    { type: 'tool_call', subtype: 'started', call_id: 'read-fail', tool_call: { readToolCall: { args: { path: 'missing.js' } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 'read-fail', tool_call: { readToolCall: { args: { path: 'missing.js' }, result: { error: { message: 'missing' } } } } },
    { type: 'tool_call', subtype: 'started', call_id: 'fn-ok', tool_call: { function: { name: 'lookup', arguments: { query: 'synthetic' } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 'fn-ok', tool_call: { function: { name: 'lookup', arguments: { query: 'synthetic' }, result: { success: { value: 'found' } } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 'orphan', tool_call: { shellToolCall: { args: { command: 'ignored' }, result: { success: {} } } } },
    { type: 'retry', subtype: 'starting', attempt: 1 },
    { type: 'future.event', value: 'ignored' },
    { type: 'result', subtype: 'success', is_error: false, result: 'final answer', duration_ms: 4242, usage: { inputTokens: 8 } },
  ];
  const trace = grokBuild.parseTranscript(['not json', ...events.map((event) => JSON.stringify(event))].join('\n'));
  assert.deepStrictEqual(trace.calls.map((call) => call.name), ['Bash', 'Bash', 'Bash', 'Read', 'Read', 'lookup']);
  assert.strictEqual(trace.calls[0].input, JSON.stringify({ command: 'printf ok' }));
  assert.strictEqual(trace.calls[0].output, JSON.stringify({ success: { stdout: 'ok' } }));
  assert.strictEqual(trace.calls[0].isError, false);
  assert.strictEqual(trace.calls[1].isError, true);
  assert.strictEqual(trace.calls[2].isError, true);
  assert.strictEqual(trace.calls[3].input, JSON.stringify({ path: 'src/main.js', offset: 1 }));
  assert.strictEqual(trace.calls[3].isError, false);
  assert.strictEqual(trace.calls[4].isError, true);
  assert.deepStrictEqual(trace.calls[5].input, { query: 'synthetic' });
  assert.strictEqual(trace.calls[5].isError, false);
  assert.strictEqual(trace.finalText, 'final answer');
  assert.deepStrictEqual(trace.result, { costUSD: 0, durationMs: 4242, isError: false });
});

test('result errors and streams without a result keep the grader-facing terminal state', () => {
  const failed = grokBuild.parseTranscript(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'partial', duration_ms: 12 }));
  assert.strictEqual(failed.finalText, 'partial');
  assert.deepStrictEqual(failed.result, { costUSD: 0, durationMs: 12, isError: true });
  const incomplete = grokBuild.parseTranscript(JSON.stringify({ type: 'retry', subtype: 'starting', attempt: 1 }));
  assert.strictEqual(incomplete.result, null);
});

test('preflight refuses a legacy CLI and names the legacy Cursor option', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const bin = putFile(path.join(dir, 'grok')); const auth = writeAuth(home);
    const fake = fakeExec({ version: '2026.12.15-legacy\n' });
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, preflightDeps(fake.execFileSync, dir)),
      /"2026\.12\.15-legacy".*not the Grok Build CLI.*--host cursor/);
  });
});

test('preflight reports every missing help token', () => {
  for (const missing of REQUIRED_HELP) {
    withTemp((dir) => {
      const home = path.join(dir, 'home'); fs.mkdirSync(home);
      const bin = putFile(path.join(dir, 'grok')); const auth = writeAuth(home);
      const fake = fakeExec({ help: REQUIRED_HELP.filter((token) => token !== missing).join(' ') });
      assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, preflightDeps(fake.execFileSync, dir)),
        (error) => error.message.includes(bin) && error.message.includes(missing));
    });
  }
});

test('preflight requires --trust support and the supplied auth file', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const bin = putFile(path.join(dir, 'grok')); const auth = writeAuth(home);
    const fake = fakeExec({ trust: false });
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, preflightDeps(fake.execFileSync, dir)), /--trust/);
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: path.join(home, 'missing-auth.json') }, preflightDeps(fakeExec().execFileSync, dir)), /--grok-auth/);
  });
});

test('preflight refuses directory binaries and a bind candidate that contains the real home', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const deps = preflightDeps(fakeExec().execFileSync, dir);
    const directory = path.join(dir, 'directory-bin');
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: directory }, deps), /--grok-bin/);
    fs.mkdirSync(directory);
    for (const grokBin of [directory, home, dir]) {
      assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin }, deps), /regular file/);
    }
  });
});

test('preflight unpacks exactly one runtime in a private scratch home and returns its path and name', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const auth = writeAuth(home); const bin = putFile(path.join(home, '.grok', 'downloads', 'grok'));
    const workBase = path.join(dir, 'work-base'); fs.mkdirSync(workBase, { mode: 0o700 });
    const fake = fakeExec();
    const env = grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, { ...preflightDeps(fake.execFileSync), workBase });
    assert.strictEqual(env.grokBin, bin);
    assert.strictEqual(env.grokAuth, auth);
    assert.deepStrictEqual(env.grokRuntime, {
      path: path.join(fake.calls.find((call) => call.args[0] === 'models').options.env.HOME, '.grok', 'runtime', 'runtime-fixture-sha'),
      name: 'runtime-fixture-sha',
    });
    const modelsCall = fake.calls.find((call) => call.args[0] === 'models');
    assert.ok(modelsCall.options.env.HOME.startsWith(`${workBase}${path.sep}`));
    assert.strictEqual(fs.statSync(modelsCall.options.env.HOME).mode & 0o777, 0o700);
    for (const call of fake.calls) {
      assert.strictEqual(call.options.timeout, 10000);
      assert.deepStrictEqual(Object.keys(call.options.env).sort(), ['HOME', 'PATH']);
      assert.strictEqual(call.options.env.PATH, '/usr/bin:/bin');
      assert.ok(!JSON.stringify(call.options.env).includes('fake-session'));
    }
    assert.strictEqual(fake.calls.filter((call) => call.args[0] === 'models').length, 1);
  });
});

test('preflight fails when the model-free unpack probe creates no runtime', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const auth = writeAuth(home); const bin = putFile(path.join(dir, 'grok'));
    const fake = fakeExec({ unpack: false });
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, { ...preflightDeps(fake.execFileSync), workBase: dir }), /runtime/);
  });
});

test('fake home copies auth at 0600 and creates only the Grok mount points', () => {
  withTemp((dir) => {
    const sourceHome = path.join(dir, 'source-home'); fs.mkdirSync(sourceHome);
    const auth = writeAuth(sourceHome);
    const home = path.join(dir, 'cell-home'); fs.mkdirSync(home);
    const runtime = path.join(dir, 'runtime'); fs.mkdirSync(runtime);
    grokBuild.prepareHome(home, { grokAuth: auth, grokBin: path.join(sourceHome, '.grok', 'downloads', 'grok'), grokRuntime: { path: runtime, name: 'runtime-fixture-sha' } });
    const grokHome = path.join(home, '.grok');
    assert.strictEqual(fs.statSync(path.join(grokHome, 'auth.json')).mode & 0o777, 0o600);
    assert.deepStrictEqual(fs.readdirSync(grokHome).sort(), ['auth.json', 'bin', 'runtime']);
    assert.ok(fs.existsSync(path.join(grokHome, 'bin', 'grok')));
    assert.ok(fs.statSync(path.join(grokHome, 'runtime', 'runtime-fixture-sha')).isDirectory());
    for (const excluded of ['config.toml', 'auth.json.lock', 'auth.json.commit.lock', 'mcp_credentials.json', 'sessions', 'memory-v2', 'skills', 'plugins', 'trusted_folders.toml', 'worktrees.db']) {
      assert.ok(!fs.existsSync(path.join(grokHome, excluded)), excluded);
    }
    assert.deepStrictEqual(grokBuild.credentialFiles({ grokAuth: auth }), [auth]);
  });
});

test('credential redaction covers every long string in synthetic auth data', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const values = ['fake-session-key-123456', 'fake-refresh-token-123456', 'tester@example.invalid', 'fake-user-id-123456'];
    const auth = writeAuth(home, { key: values[0], refresh_token: values[1], email: values[2], user_id: values[3], short: 'tiny' });
    const secrets = collectSecrets({}, grokBuild.credentialFiles({ grokAuth: auth }));
    const redacted = redactText(values.join(' '), secrets);
    for (const value of values) assert.ok(!redacted.includes(value), value);
    assert.strictEqual((redacted.match(/\[REDACTED\]/g) || []).length, values.length);
  });
});

test('exported arm omits the Grok Build release fragment', () => {
  const root = fx.makeRepo();
  const dest = `${root}-arm`;
  const fragment = 'changelog.d/feat.reachability-eval-grok-build.md';
  try {
    fx.put(root, fragment, 'scope: benchmarks\nnote: Add the Grok Build reachability host.\n');
    fx.git(root, 'add', fragment);
    fx.git(root, 'commit', '-m', 'test: add Grok Build fragment fixture');
    exportArm({ root, ref: 'HEAD', dest });
    assert.ok(!fs.existsSync(path.join(dest, fragment)));
    assert.strictEqual(fx.git(root, 'ls-files', fragment).trim(), fragment);
  } finally { fx.rmrf(root); fx.rmrf(dest); }
});

test('Cursor and Grok Build install the rules from an arm tree without cursor/', () => {
  withTemp((dir) => {
    const armTree = path.join(dir, 'arm');
    putFile(path.join(armTree, 'dist', 'plugin', 'com.cursor', 'rules', 'kernel.mdc'), 'arm rule\n');
    for (const [name, host] of [['cursor', require('../benchmarks/reachability/lib/hosts/cursor')], ['grok-build', grokBuild]]) {
      const work = path.join(dir, name);
      host.installRules(armTree, work);
      assert.strictEqual(fs.readFileSync(path.join(work, '.cursor', 'rules', 'kernel.mdc'), 'utf8'), 'arm rule\n', name);
    }
  });
});

run('reachability-grok-build');
