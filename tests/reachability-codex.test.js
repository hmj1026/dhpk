'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const codex = require('../benchmarks/reachability/lib/hosts/codex');
const { collectSecrets, redactText } = require('../benchmarks/reachability/lib/safety');

const FLAGS = ['--json', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--trust', '--dangerously-bypass-approvals-and-sandbox', '-m'];
const HELP = `codex exec ${FLAGS.join(' ')}`;

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-codex-test-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeBinary(file, content = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01])) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o755);
  return file;
}

function writeAuth(home) {
  const auth = path.join(home, '.codex', 'auth.json');
  fs.mkdirSync(path.dirname(auth), { recursive: true });
  fs.writeFileSync(auth, JSON.stringify({
    OPENAI_API_KEY: 'sk-fake-api-key-123456',
    tokens: {
      id_token: 'fake-id-token-123456789',
      access_token: 'fake-access-token-123456789',
      refresh_token: 'fake-refresh-token-123456789',
      account_id: 'fake-account-123456789',
    },
    last_refresh: '2026-12-19T00:00:00.000Z',
  }));
  return auth;
}

function makePackage(dir, name = 'standalone') {
  const packageDir = path.join(dir, name);
  const bin = writeBinary(path.join(packageDir, 'bin', 'codex'));
  fs.writeFileSync(path.join(packageDir, 'codex-package.json'), '{}\n');
  return { packageDir, bin };
}

function preflightDeps(help = HELP, bin = null) {
  return {
    detectBinary: (name) => {
      assert.strictEqual(name, 'codex');
      return bin;
    },
    detectSystem: (opts) => ({ homeDir: opts.homeDir, linuxbrew: false }),
    execFileSync: (file, args) => {
      assert.strictEqual(file, bin);
      assert.deepStrictEqual(args, ['exec', '--help']);
      return help;
    },
  };
}

test('Codex transcript normalizes command, file, MCP, final text and completed result events', () => {
  const events = [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', command: 'printf safe', aggregated_output: 'ok\n', exit_code: 0, status: 'completed' } },
    { type: 'item.completed', item: { id: 'cmd-2', type: 'command_execution', command: 'false', aggregated_output: 'failed\n', exit_code: 2, status: 'failed' } },
    { type: 'item.completed', item: { id: 'file-1', type: 'file_change', changes: [{ path: 'src/a.js' }] } },
    { type: 'item.completed', item: { id: 'mcp-1', type: 'mcp_tool_call', server: 'fixture', tool: 'read' } },
    { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'first answer' } },
    { type: 'item.completed', item: { id: 'msg-2', type: 'agent_message', text: 'last answer' } },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 3 } },
    { type: 'future.event', value: 'ignored' },
    { type: 'item.completed', item: { id: 'future-1', type: 'future_item', value: 'ignored' } },
  ];
  const trace = codex.parseTranscript(events.map((event) => JSON.stringify(event)).join('\n'));
  assert.deepStrictEqual(trace.calls.map((call) => call.name), ['Bash', 'Bash', 'file_change', 'mcp_tool_call']);
  assert.strictEqual(trace.calls[0].input, JSON.stringify({ command: 'printf safe' }));
  assert.strictEqual(trace.calls[0].output, 'ok\n');
  assert.strictEqual(trace.calls[0].isError, false);
  assert.strictEqual(trace.calls[1].input, JSON.stringify({ command: 'false' }));
  assert.strictEqual(trace.calls[1].output, 'failed\n');
  assert.strictEqual(trace.calls[1].isError, true);
  assert.strictEqual(trace.finalText, 'last answer');
  assert.strictEqual(trace.result.costUSD, 0);
  assert.strictEqual(trace.result.isError, false);
});

test('Codex transcript treats turn.failed as an error and non-terminal error as no result', () => {
  const failed = codex.parseTranscript(JSON.stringify({ type: 'turn.failed', error: { message: 'synthetic failure' } }));
  assert.strictEqual(failed.result.isError, true);
  const incomplete = codex.parseTranscript([
    JSON.stringify({ type: 'error', message: 'synthetic stream error' }),
    JSON.stringify({ type: 'unknown.event' }),
  ].join('\n'));
  assert.strictEqual(incomplete.result, null);
});

test('Codex preflight resolves package and file layouts and checks required CLI flags', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const auth = writeAuth(home);
    const packageRoot = path.join(home, '.codex', 'packages');
    const { packageDir, bin } = makePackage(packageRoot);
    const calls = [];
    const deps = {
      ...preflightDeps(HELP, bin),
      detectBinary: (name) => { calls.push(name); return bin; },
      execFileSync: (file, args) => { calls.push([file, args]); return HELP; },
    };
    const packageEnv = codex.preflight({ homeDir: home }, deps);
    assert.deepStrictEqual(calls[0], 'codex');
    assert.strictEqual(packageEnv.codexBin, fs.realpathSync(bin));
    assert.strictEqual(packageEnv.codexAuth, auth);
    assert.strictEqual(packageEnv.codexPackage, fs.realpathSync(packageDir));

    const singleBin = writeBinary(path.join(dir, 'single', 'codex'));
    const singleEnv = codex.preflight({ homeDir: home, codexBin: singleBin, codexAuth: auth }, preflightDeps(HELP, singleBin));
    assert.strictEqual(singleEnv.codexPackage, null);

    const missingFlag = FLAGS.filter((flag) => flag !== '--ephemeral').join(' ');
    assert.throws(() => codex.preflight({ homeDir: home, codexBin: bin, codexAuth: auth }, preflightDeps(missingFlag, bin)),
      (error) => error.message.includes(bin) && error.message.includes('--ephemeral'));
  });
});

test('Codex preflight names missing auth and refuses package paths containing the real home or script wrappers', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const auth = writeAuth(home);
    const singleBin = writeBinary(path.join(dir, 'single', 'codex'));
    assert.throws(() => codex.preflight({ homeDir: home, codexBin: path.join(dir, 'missing', 'codex'), codexAuth: auth }, preflightDeps(HELP, singleBin)), /--codex-bin/);
    assert.throws(() => codex.preflight({ homeDir: home, codexBin: singleBin, codexAuth: path.join(dir, 'missing.json') }, preflightDeps(HELP, singleBin)), /--codex-auth/);

    const packageDir = path.join(dir, 'package-containing-home');
    const nestedHome = path.join(packageDir, 'home');
    fs.mkdirSync(path.join(nestedHome, '.codex'), { recursive: true });
    const nestedAuth = writeAuth(nestedHome);
    const { bin } = makePackage(packageDir, '');
    assert.throws(() => codex.preflight({ homeDir: nestedHome, codexBin: bin, codexAuth: nestedAuth }, preflightDeps(HELP, bin)), /real home/);

    const script = writeBinary(path.join(dir, 'script', 'codex'), Buffer.from('#!/usr/bin/env node\n'));
    assert.throws(() => codex.preflight({ homeDir: home, codexBin: script, codexAuth: auth }, preflightDeps(HELP, script)), /standalone executable|layout/);
  });
});

test('Codex fake home copies auth at 0600 and creates only the needed mount point', () => {
  withTemp((dir) => {
    const sourceHome = path.join(dir, 'source-home');
    fs.mkdirSync(sourceHome);
    const auth = writeAuth(sourceHome);
    const { packageDir, bin } = makePackage(dir);
    const home = path.join(dir, 'cell-home');
    fs.mkdirSync(home);
    codex.prepareHome(home, { codexAuth: auth, codexPackage: packageDir, codexBin: bin });
    const copiedAuth = path.join(home, '.codex', 'auth.json');
    assert.strictEqual(fs.statSync(copiedAuth).mode & 0o777, 0o600);
    assert.deepStrictEqual(fs.readdirSync(path.join(home, '.codex')).sort(), ['auth.json', 'packages']);
    assert.ok(fs.statSync(path.join(home, '.codex', 'packages', 'standalone', 'current')).isDirectory());
    assert.ok(!fs.existsSync(path.join(home, '.codex', 'config.toml')));
    assert.deepStrictEqual(codex.credentialFiles({ codexAuth: auth }), [auth]);
  });
});

test('Codex credential redaction covers every long synthetic auth string', () => {
  withTemp((dir) => {
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const auth = writeAuth(home);
    const values = [
      'sk-fake-api-key-123456', 'fake-id-token-123456789', 'fake-access-token-123456789',
      'fake-refresh-token-123456789', 'fake-account-123456789', '2026-12-19T00:00:00.000Z',
    ];
    const secrets = collectSecrets({}, codex.credentialFiles({ codexAuth: auth }));
    const redacted = redactText(values.join(' '), secrets);
    for (const value of values) assert.ok(!redacted.includes(value), value);
    assert.strictEqual((redacted.match(/\[REDACTED\]/g) || []).length, values.length);
  });
});

test('Codex consumer install uses a cleared scratch environment, ignores projections, and fails without skills', () => {
  withTemp((dir) => {
    const armTree = path.join(dir, 'arm');
    const installer = path.join(armTree, 'scripts', 'hooks', 'install-codex-skills.sh');
    fs.mkdirSync(path.dirname(installer), { recursive: true });
    fs.writeFileSync(installer, '# fixture installer\n');
    const work = path.join(dir, 'toy-repo');
    fs.mkdirSync(work);
    execFileSync('git', ['init', work], { stdio: 'ignore' });
    const calls = [];
    codex.installRules(armTree, work, {
      execFileSync: (file, args, options) => {
        calls.push({ file, args, options });
        assert.strictEqual(file, 'bash');
        assert.deepStrictEqual(args, [installer, '--copy']);
        assert.strictEqual(options.cwd, work);
        assert.deepStrictEqual(Object.keys(options.env).sort(), ['DHPK_INSTALLER_ROOT', 'DHPK_INSTALL_HISTORY_FILE', 'HOME', 'PATH']);
        assert.strictEqual(options.env.DHPK_INSTALLER_ROOT, armTree);
        assert.ok(options.env.HOME && options.env.DHPK_INSTALL_HISTORY_FILE.startsWith(options.env.HOME));
        fs.mkdirSync(path.join(work, '.agents', 'skills', 'flow-guide'), { recursive: true });
        fs.writeFileSync(path.join(work, '.agents', 'skills', 'flow-guide', 'SKILL.md'), '# fixture\n');
        fs.mkdirSync(path.join(work, '.codex'), { recursive: true });
      },
    });
    assert.strictEqual(calls.length, 1);
    const exclude = fs.readFileSync(path.join(work, '.git', 'info', 'exclude'), 'utf8');
    assert.ok(exclude.split(/\r?\n/).includes('.agents/'));
    assert.ok(exclude.split(/\r?\n/).includes('.codex/'));
    assert.ok(!fs.existsSync(path.join(armTree, '.git')));

    assert.throws(() => codex.installRules(armTree, work, { execFileSync: () => { throw new Error('exit status 5'); } }), /exit status 5/);
    fs.rmSync(path.join(work, '.agents'), { recursive: true, force: true });
    assert.throws(() => codex.installRules(armTree, work, { execFileSync: () => {} }), /\.agents\/skills/);
  });
});

run('reachability-codex');
