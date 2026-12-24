'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const codex = require('../benchmarks/reachability/lib/hosts/codex');
const { orchestrate } = require('../benchmarks/reachability/lib/orchestrate');
const { parseArgs } = require('../benchmarks/reachability/lib/args');
const { renderMarkdown } = require('../benchmarks/reachability/lib/report');
const { cases } = require('./_lib/reachability-section-fixtures');
const fx = require('./_lib/reachability-fixture');
const { git } = fx;
const { collectSecrets, redactText } = require('../benchmarks/reachability/lib/safety');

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

run('reachability-codex');
