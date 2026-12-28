'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { cases } = require('./_lib/reachability-section-fixtures');
const fx = require('./_lib/reachability-fixture');
const codex = require('../benchmarks/reachability/lib/hosts/codex');
const { orchestrate } = require('../benchmarks/reachability/lib/orchestrate');
const { parseArgs } = require('../benchmarks/reachability/lib/args');
const { renderMarkdown } = require('../benchmarks/reachability/lib/report');
const { collectSecrets, redactText } = require('../benchmarks/reachability/lib/safety');
const grokBuild = require('../benchmarks/reachability/lib/hosts/grok-build');
const { exportArm } = require('../benchmarks/reachability/lib/arms');

// --- codex ---

const { git } = fx;

const FLAGS = ['--json', '--ephemeral', '--skip-git-repo-check', '--trust', '--dangerously-bypass-approvals-and-sandbox', '-m'];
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

// The stub records each call with its environment and installs like the real client does.
function stubCodex(dir, mode = '') {
  const log = path.join(dir, 'client.jsonl');
  const bin = path.join(dir, 'stub-codex');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: process.env }) + '\\n');
const mode = ${JSON.stringify(mode)};
if (mode === 'fail') { console.error('stub install refused'); process.exit(3); }
if (mode === 'hang') return setInterval(Function.prototype, 1e6);
const home = process.env.CODEX_HOME;
const marker = path.join(home, 'stub-source');
if (args[1] === 'marketplace') fs.writeFileSync(marker, args[3]);
else fs.cpSync(path.join(fs.readFileSync(marker, 'utf8'), 'dist', 'plugin'), path.join(home, 'plugins', 'cache', 'dhpk', 'dhpk', '1.0.0'), { recursive: true });
`);
  fs.chmodSync(bin, 0o755);
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  return { bin, calls };
}

// An arm tree without the dhpk-setup skill, as an older revision has it.
function writeArm(armTree) {
  const put = (rel, body) => fx.put(armTree, rel, body);
  put('package.json', '{"version":"1.2.3"}\n');
  put('manifests/distribution-inventory.json', '{"supporting_assets":[{"source":"assets/note.md","destination":"dhpk/note.md"}]}\n');
  put('assets/note.md', 'arm note\n');
  put('codex/agents/code-reviewer.toml', 'name = "code-reviewer"\ndeveloper_instructions = """\nArm body.\n"""\n');
  put('dist/plugin/.codex-plugin/plugin.json', '{"name":"dhpk"}\n');
  put('dist/plugin/skills/alpha/SKILL.md', '# alpha\n');
  // A skill names the trap sheets of the plugin; Codex never reads the agents and extension directories of the plugin.
  put('dist/plugin/agent-traps/_common/prompt-defense.md', '# trap sheet\n');
  put('dist/plugin/com.anthropic.claude-code/note.md', '# other Host\n');
}

function toyRepo(dir) {
  const work = path.join(dir, 'toy-repo');
  fs.mkdirSync(work);
  execFileSync('git', ['init', work], { stdio: 'ignore' });
  return work;
}

test('Codex arm install runs the native steps with CODEX_HOME inside the home template', () => {
  withTemp((dir) => {
    const armTree = path.join(dir, 'arm');
    writeArm(armTree);
    const client = stubCodex(dir);
    const home = path.join(dir, 'template');
    const installed = codex.prepareArm(armTree, home, { codexBin: client.bin });
    const calls = client.calls();
    assert.deepStrictEqual(calls.map((call) => call.args), [['plugin', 'marketplace', 'add', armTree], ['plugin', 'add', 'dhpk@dhpk']]);
    for (const { env } of calls) {
      assert.strictEqual(env.HOME, home);
      assert.strictEqual(env.CODEX_HOME, path.join(home, '.codex'));
      assert.strictEqual(env.XDG_CONFIG_HOME, path.join(home, '.config'));
    }
    assert.deepStrictEqual(Object.keys(installed).sort(),
      ['.codex/agents/code-reviewer.toml', '.codex/dhpk/note.md', 'agent-traps/_common/prompt-defense.md', 'skills/alpha/SKILL.md']);
    assert.ok(!fs.existsSync(path.join(home, '.codex', 'auth.json')), 'no login file in the template');
  });
});

test('Codex subagents come from the payload of the arm tree and an arm without dhpk-setup works', () => {
  withTemp((dir) => {
    const armTree = path.join(dir, 'arm');
    writeArm(armTree);
    assert.ok(!fs.existsSync(path.join(armTree, 'skills', 'dhpk-setup')));
    const work = toyRepo(dir);
    codex.installRules(armTree, work);
    assert.ok(fs.readFileSync(path.join(work, '.codex', 'agents', 'code-reviewer.toml'), 'utf8').includes('Arm body.'));
    assert.strictEqual(fs.readFileSync(path.join(work, '.codex', 'dhpk', 'note.md'), 'utf8'), 'arm note\n');
    assert.ok(!fs.existsSync(path.join(work, '.agents')));
    assert.ok(fs.readFileSync(path.join(work, '.git', 'info', 'exclude'), 'utf8').split(/\r?\n/).includes('.codex/'));
    assert.strictEqual(git(work, 'status', '--porcelain'), '');
  });
});

test('Codex arm without the package manifest is unbuildable before any install step', () => {
  withTemp((dir) => {
    const armTree = path.join(dir, 'arm');
    writeArm(armTree);
    fs.rmSync(path.join(armTree, 'dist', 'plugin', '.codex-plugin'), { recursive: true });
    const client = stubCodex(dir);
    assert.throws(() => codex.prepareArm(armTree, path.join(dir, 'template'), { codexBin: client.bin }),
      /dist\/plugin\/\.codex-plugin\/plugin\.json/);
    assert.deepStrictEqual(client.calls(), []);
  });
});

test('a failed or endless install step and a refused agent file fail the arm', () => {
  withTemp((dir) => {
    const armTree = path.join(dir, 'arm');
    writeArm(armTree);
    const home = path.join(dir, 'template');
    const failing = stubCodex(dir, 'fail');
    assert.throws(() => codex.prepareArm(armTree, home, { codexBin: failing.bin }),
      (error) => !error.infrastructure && /status 3[\s\S]*stub install refused/.test(error.message));
    assert.strictEqual(failing.calls().length, 1);
    const hanging = stubCodex(dir, 'hang');
    assert.throws(() => codex.prepareArm(armTree, home, { codexBin: hanging.bin }, { timeoutMs: 500 }),
      (error) => error.infrastructure === true && /did not end within 500 ms/.test(error.message));
    fx.put(armTree, 'codex/agents/code-reviewer.toml', "name = 'code-reviewer'\n");
    assert.throws(() => codex.prepareArm(armTree, home, { codexBin: stubCodex(dir).bin }), /codex\/agents\/code-reviewer\.toml/);
  });
});

const REVIEWER = 'agents/code-reviewer.md';
const DRIVE = 'skills/flow-drive/SKILL.md';
const GATE_BODY = 'Gate body that is long enough to anchor the coverage.';
const AGENT_TEXT = `# agent\n\n## Gate\n\n${GATE_BODY}\n\n## Rest\n\nRest body.\n`;
// A skill that the package of the arm does not ship, as the framework skills are.
const UNSHIPPED = 'skills/react/references/18.md';
const sectionFiles = { 'flow-drive': DRIVE, 'code-reviewer': REVIEWER, 'react-18': UNSHIPPED };
const coverage = {
  files: {
    ...fx.SECTION_COVERAGE.files,
    ...Object.fromEntries(Object.values(sectionFiles).map((file) => [file, {
      sections: { Gate: { tasks: [file === UNSHIPPED ? 'D2' : 'D1'], anchors: [GATE_BODY] }, Rest: { untested: 'fixture section without a task' } },
    }])),
  },
};

function armRepo() {
  const root = fx.makeRepo();
  writeArm(root);
  for (const rel of [UNSHIPPED, DRIVE, `dist/plugin/${DRIVE}`, REVIEWER, `dist/plugin/${REVIEWER}`, 'dist/plugin/com.cursor/agents/code-reviewer.md']) fx.put(root, rel, AGENT_TEXT);
  fx.put(root, 'codex/agents/code-reviewer.toml', `name = "code-reviewer"\ndeveloper_instructions = """\n${AGENT_TEXT}"""\n`);
  fx.git(root, 'add', '.');
  fx.git(root, 'commit', '-qm', 'arm package');
  return root;
}

async function withRun(argv, extraDeps, fn) {
  const root = armRepo();
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-codex-run-'));
  const client = stubCodex(dir);
  const cells = [];
  const out = path.join(dir, 'out');
  try {
    const auth = writeAuth(dir);
    const opts = { ...parseArgs(['--host', 'codex', '--max-cells', '20', ...argv, '--n', '1', '--out', out]), root };
    const deps = {
      preflight: () => ({ homeDir: '/home/test', codexBin: client.bin, codexAuth: auth, codexPackage: null }),
      spawner: async ({ cell, stdoutPath }) => { cells.push(cell); fs.writeFileSync(stdoutPath, cases.D1.pass); return { code: 0 }; },
      hostOverrides: { parseTranscript: (text) => ({ calls: [], finalText: text, result: { costUSD: 0, isError: false } }) },
      sectionFiles, coverage, log: () => {}, concurrency: 1, ...extraDeps,
    };
    await fn({ run: () => orchestrate(opts, deps), cells, client, out, root });
  } finally { fx.rmrf(root); fx.rmrf(dir); }
}

test('the report lists the installed files that a Codex section arm changes', async () => {
  await withRun(['--mode', 'leave-one-out', '--sections', 'flow-drive-1,code-reviewer-1', '--tasks', 'D1'], {}, async ({ run: go, out }) => {
    const result = await go();
    assert.strictEqual(result.exitCode, 0);
    const diffs = Object.fromEntries(result.report.arms.map((arm) => [arm.id, arm.installedDiff]));
    assert.deepStrictEqual(diffs, { 'flow-drive-1': [DRIVE], 'code-reviewer-1': ['.codex/agents/code-reviewer.toml'] });
    const markdown = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
    assert.ok(markdown.includes('## Installed files that differ from the baseline') && markdown.includes(`- ${DRIVE}`));
  });
});

test('an arm that Codex does not receive is listed and starts no cell while the other arms run', async () => {
  const messages = [];
  const argv = ['--mode', 'leave-one-out', '--sections', 'flow-drive-1,react-18-1', '--tasks', 'D1,D2'];
  await withRun(argv, { log: (message) => messages.push(message) }, async ({ run: go, cells, out }) => {
    const result = await go();
    assert.strictEqual(result.exitCode, 0);
    assert.deepStrictEqual(result.report.arms.map((arm) => arm.id), ['flow-drive-1']);
    assert.deepStrictEqual(result.report.notDelivered, [{ id: 'react-18-1', file: UNSHIPPED, section: 'Gate' }]);
    // D2 belongs to the skipped arm only, so the baseline does not pay for it either.
    assert.deepStrictEqual(cells.map((cell) => `${cell.arm}:${cell.task}`), ['baseline:D1', 'flow-drive-1:D1']);
    const notice = `react-18-1: not delivered on codex (${UNSHIPPED}, section "Gate")`;
    assert.ok(messages.includes(notice), messages.join('\n'));
    assert.ok(fs.readFileSync(path.join(out, 'report.md'), 'utf8').includes(`- ${notice}`));
  });
});

test('the cell cap message of Codex says that skipped arms still count', async () => {
  const messages = [];
  const argv = ['--mode', 'leave-one-out', '--sections', 'flow-drive-1,react-18-1', '--tasks', 'D1,D2', '--max-cells', '1'];
  await withRun(argv, { log: (message) => messages.push(message) }, async ({ run: go, cells }) => {
    const result = await go();
    assert.strictEqual(result.exitCode, 1);
    assert.strictEqual(cells.length, 0);
    assert.ok(messages.some((message) => message.startsWith('cell cap rejected')
      && message.includes('arms that are later skipped as not delivered still count')), messages.join('\n'));
  });
});

test('the report prints the installed-files heading only for arms that changed a file', () => {
  const arm = (id, installedDiff) => ({ id, verdict: 'keep', tasks: {}, coveringTasks: [], transcripts: [], installedDiff });
  const render = (...arms) => renderMarkdown({ host: 'codex', arms, baseline: { id: 'baseline', drifted: [], transcripts: [] } });
  assert.ok(!render(arm('a1', [])).includes('Installed files'));
  const mixed = render(arm('a1', []), arm('a2', [DRIVE]));
  assert.ok(mixed.includes(`### a2\n\n- ${DRIVE}`));
  assert.strictEqual(mixed.split('### a1').length, 2, 'a1 stays only in the transcript list');
});

test('a run whose selected arms are all not delivered to Codex ends with an error and no cell', async () => {
  for (const argv of [['--mode', 'leave-one-out', '--sections', 'react-18-1', '--tasks', 'D2'], ['--mode', 'compare', '--arm-compare', 'HEAD', '--tasks', 'D1']]) {
    const messages = [];
    await withRun(argv, { log: (message) => messages.push(message) }, async ({ run: go, cells }) => {
      await assert.rejects(go(), /no selected arm is delivered on codex/);
      assert.strictEqual(cells.length, 0);
      assert.ok(messages.some((message) => message.includes('not delivered on codex')), messages.join('\n'));
    });
  }
});

// --- grok build ---

const REQUIRED_HELP = ['--single', '--model', '--output-format', 'stream-json', '--always-approve', '--cwd', '--no-memory', '--no-subagents', '--disable-web-search', '--tools', '--disallowed-tools'];
const GROK_BUILD_HELP = `grok ${REQUIRED_HELP.join(' ')}\n`;

function withTempGrokBuild(fn) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-grok-build-test-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function putFile(file, text = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function writeAuthGrokBuild(home, values = null) {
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

function fakeExec({ help = GROK_BUILD_HELP, version = 'grok test\n', trust = true, unpack = true } = {}) {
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

function preflightDepsGrokBuild(execFileSync, workBase) {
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

test('preflight refuses a legacy CLI and names what it reported', () => {
  withTempGrokBuild((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const bin = putFile(path.join(dir, 'grok')); const auth = writeAuthGrokBuild(home);
    const fake = fakeExec({ version: '2026.12.15-legacy\n' });
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, preflightDepsGrokBuild(fake.execFileSync, dir)),
      /"2026\.12\.15-legacy".*not the Grok Build CLI$/);
  });
});

test('preflight reports every missing help token', () => {
  for (const missing of REQUIRED_HELP) {
    withTempGrokBuild((dir) => {
      const home = path.join(dir, 'home'); fs.mkdirSync(home);
      const bin = putFile(path.join(dir, 'grok')); const auth = writeAuthGrokBuild(home);
      const fake = fakeExec({ help: REQUIRED_HELP.filter((token) => token !== missing).join(' ') });
      assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, preflightDepsGrokBuild(fake.execFileSync, dir)),
        (error) => error.message.includes(bin) && error.message.includes(missing));
    });
  }
});

test('preflight requires --trust support and the supplied auth file', () => {
  withTempGrokBuild((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const bin = putFile(path.join(dir, 'grok')); const auth = writeAuthGrokBuild(home);
    const fake = fakeExec({ trust: false });
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, preflightDepsGrokBuild(fake.execFileSync, dir)), /--trust/);
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: path.join(home, 'missing-auth.json') }, preflightDepsGrokBuild(fakeExec().execFileSync, dir)), /--grok-auth/);
  });
});

test('preflight refuses directory binaries and a bind candidate that contains the real home', () => {
  withTempGrokBuild((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const deps = preflightDepsGrokBuild(fakeExec().execFileSync, dir);
    const directory = path.join(dir, 'directory-bin');
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: directory }, deps), /--grok-bin/);
    fs.mkdirSync(directory);
    for (const grokBin of [directory, home, dir]) {
      assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin }, deps), /regular file/);
    }
  });
});

test('preflight unpacks exactly one runtime in a private scratch home and returns its path and name', () => {
  withTempGrokBuild((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const auth = writeAuthGrokBuild(home); const bin = putFile(path.join(home, '.grok', 'downloads', 'grok'));
    const workBase = path.join(dir, 'work-base'); fs.mkdirSync(workBase, { mode: 0o700 });
    const fake = fakeExec();
    const env = grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, { ...preflightDepsGrokBuild(fake.execFileSync), workBase });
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
  withTempGrokBuild((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const auth = writeAuthGrokBuild(home); const bin = putFile(path.join(dir, 'grok'));
    const fake = fakeExec({ unpack: false });
    assert.throws(() => grokBuild.preflight({ homeDir: home, grokBin: bin, grokAuth: auth }, { ...preflightDepsGrokBuild(fake.execFileSync), workBase: dir }), /runtime/);
  });
});

test('fake home copies auth at 0600 and creates only the Grok mount points', () => {
  withTempGrokBuild((dir) => {
    const sourceHome = path.join(dir, 'source-home'); fs.mkdirSync(sourceHome);
    const auth = writeAuthGrokBuild(sourceHome);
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
  withTempGrokBuild((dir) => {
    const home = path.join(dir, 'home'); fs.mkdirSync(home);
    const values = ['fake-session-key-123456', 'fake-refresh-token-123456', 'tester@example.invalid', 'fake-user-id-123456'];
    const auth = writeAuthGrokBuild(home, { key: values[0], refresh_token: values[1], email: values[2], user_id: values[3], short: 'tiny' });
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

test('Grok Build installs the rules from an arm tree without cursor/', () => {
  withTempGrokBuild((dir) => {
    const armTree = path.join(dir, 'arm');
    putFile(path.join(armTree, 'dist', 'plugin', 'com.cursor', 'rules', 'kernel.mdc'), 'arm rule\n');
    const work = path.join(dir, 'grok-build');
    grokBuild.installRules(armTree, work);
    assert.strictEqual(fs.readFileSync(path.join(work, '.cursor', 'rules', 'kernel.mdc'), 'utf8'), 'arm rule\n');
  });
});

run('reachability-clients');
