'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(ROOT, 'scripts/hooks/context-reset-advisory.js');
const HOOKS = path.join(ROOT, 'hooks/hooks.json');
const TELEMETRY = path.join(ROOT, 'scripts/dispatch-telemetry-report.js');
const fixtures = [];
process.on('exit', () => fixtures.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-context-reset-'));
  fixtures.push(root);
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const projectOptions = options.projectOptions || {};
  fs.writeFileSync(path.join(project, '.claude/settings.local.json'), JSON.stringify({
    pluginConfigs: { 'dhpk@dhpk': { options: projectOptions } },
  }));
  const transcript = path.join(root, 'transcript.jsonl');
  return { root, project, home, transcript, projectOptions };
}

function assistant(promptTokens, id = 'message-1') {
  return JSON.stringify({
    type: 'assistant',
    message: {
      id,
      usage: {
        input_tokens: promptTokens,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
}

function writeUsage(fx, promptTokens, records = []) {
  fs.writeFileSync(fx.transcript, [...records, assistant(promptTokens)].join('\n') + '\n');
}

function invoke(fx, overrides = {}, args = []) {
  const input = {
    hook_event_name: 'PostToolUse',
    session_id: 'session-a',
    project_dir: fx.project,
    cwd: fx.project,
    transcript_path: fx.transcript,
    ...overrides,
  };
  return spawnSync(process.execPath, [HOOK, ...args], {
    cwd: fx.project,
    env: { ...process.env, HOME: fx.home },
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
}

function output(fx, overrides, args) {
  const result = invoke(fx, overrides, args);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stderr, '');
  return result.stdout.trim();
}

function advisory(stdout) {
  assert.ok(stdout, 'expected an advisory result');
  const result = JSON.parse(stdout);
  assert.ok(result.systemMessage, 'result should include a user-facing systemMessage');
  assert.ok(result.hookSpecificOutput?.additionalContext, 'result should include model additionalContext');
  assert.strictEqual(stdout.split('\n').length, 1, 'the hook must emit one JSON result');
  return result;
}

test('below the default threshold stays silent', () => {
  const fx = fixture();
  writeUsage(fx, 399999);
  assert.strictEqual(output(fx), '');
  writeUsage(fx, 400000);
  assert.strictEqual(output(fx), '');
});

test('crossing the threshold advises once, then again after 100000 more tokens', () => {
  const fx = fixture();
  writeUsage(fx, 400001);
  const first = advisory(output(fx));
  assert.match(first.systemMessage, /400,?001/);
  assert.match(first.systemMessage, /400,?000/);
  assert.strictEqual(output(fx), '');

  writeUsage(fx, 500000);
  assert.strictEqual(output(fx), '', 'the second advisory waits for another 100000 tokens');
  writeUsage(fx, 500001);
  advisory(output(fx));
});

test('dropping to or below the threshold resets the advisory sequence', () => {
  const fx = fixture();
  writeUsage(fx, 450000);
  advisory(output(fx));
  writeUsage(fx, 400000);
  assert.strictEqual(output(fx), '');
  writeUsage(fx, 400001);
  advisory(output(fx));
});

test('sub-agent payloads do not advise', () => {
  const fx = fixture();
  writeUsage(fx, 450000);
  assert.strictEqual(output(fx, { agent_id: 'agent-1' }), '');
});

test('zero disables the hook and an invalid threshold falls back to the default', () => {
  const disabled = fixture({ projectOptions: { context_reset_advisory_tokens: 0 } });
  writeUsage(disabled, 500000);
  assert.strictEqual(output(disabled), '');

  const invalid = fixture({ projectOptions: { context_reset_advisory_tokens: 'not-an-integer' } });
  writeUsage(invalid, 399999);
  assert.strictEqual(output(invalid), '');
  writeUsage(invalid, 400001);
  advisory(output(invalid));

  const fractional = fixture({ projectOptions: { context_reset_advisory_tokens: 1000.5 } });
  writeUsage(fractional, 399999);
  assert.strictEqual(output(fractional), '', 'fractional schema numbers are invalid and use the integer default');
  writeUsage(fractional, 400001);
  advisory(output(fractional));
});

test('settings.local.json wins as a whole file over settings.json', () => {
  const fx = fixture({ projectOptions: { hook_profile: 'standard' } });
  fs.writeFileSync(path.join(fx.project, '.claude/settings.json'), JSON.stringify({
    pluginConfigs: { 'dhpk@dhpk': { options: { context_reset_advisory_tokens: 0, hook_profile: 'minimal' } } },
  }));
  writeUsage(fx, 400001);
  advisory(output(fx));
});

test('minimal is silent while standard and strict profiles advise', () => {
  for (const profile of ['standard', 'strict']) {
    const fx = fixture({ projectOptions: { hook_profile: profile } });
    writeUsage(fx, 450000);
    advisory(output(fx));
  }
  const minimal = fixture({ projectOptions: { hook_profile: 'minimal' } });
  writeUsage(minimal, 450000);
  assert.strictEqual(output(minimal), '');
});

test('missing, unreadable, and usage-free transcript tails stay silent with exit zero', () => {
  const missing = fixture();
  assert.strictEqual(output(missing), '');

  const unreadable = fixture();
  fs.mkdirSync(unreadable.transcript);
  assert.strictEqual(output(unreadable), '');

  const noUsage = fixture();
  fs.writeFileSync(noUsage.transcript, JSON.stringify({ type: 'assistant', message: { content: 'hello' } }) + '\n');
  assert.strictEqual(output(noUsage), '');
});

test('session end removes state so a later crossing starts a fresh sequence', () => {
  const fx = fixture();
  writeUsage(fx, 450000);
  advisory(output(fx));
  assert.strictEqual(output(fx, { hook_event_name: 'SessionEnd' }), '');
  advisory(output(fx));
});

test('agent-tagged SessionEnd does not remove main-session state', () => {
  const fx = fixture();
  writeUsage(fx, 450000);
  advisory(output(fx));
  assert.strictEqual(output(fx, { hook_event_name: 'SessionEnd', agent_id: 'agent-1' }), '');
  assert.strictEqual(output(fx), '', 'the main-session advisory state must remain intact');
});

test('advisory text guides a phase boundary with Batch Ledger and Context Reset terms', () => {
  const fx = fixture();
  writeUsage(fx, 450000);
  const result = advisory(output(fx));
  assert.match(result.hookSpecificOutput.additionalContext, /Batch Ledger/);
  assert.match(result.hookSpecificOutput.additionalContext, /Context Reset/);
  assert.doesNotMatch(result.systemMessage + result.hookSpecificOutput.additionalContext, /handoff/i);
  assert.match(result.hookSpecificOutput.additionalContext, /phase boundary/i);
});

test('hook default and telemetry oversized prompt-token thresholds remain separate', () => {
  const hookSource = fs.readFileSync(HOOK, 'utf8');
  const telemetrySource = fs.readFileSync(TELEMETRY, 'utf8');
  const hookDefault = hookSource.match(/DEFAULT_THRESHOLD(?:_TOKENS)?\s*=\s*(\d+)/)?.[1];
  const telemetryDefault = telemetrySource.match(/OVERSIZE_PROMPT_TOKENS\s*=\s*(\d+)/)?.[1];
  assert.ok(hookDefault, 'hook default threshold should be declared in the source');
  assert.ok(telemetryDefault, 'telemetry threshold should be declared in the source');
  assert.strictEqual(Number(hookDefault), 400000);
  assert.strictEqual(Number(telemetryDefault), 200000);
});

function bigUserLine(bytes) {
  return JSON.stringify({ type: 'user', message: { content: 'x'.repeat(bytes) } });
}

function countedReads(action) {
  const original = fs.readSync;
  let total = 0;
  fs.readSync = (...args) => {
    const count = original(...args);
    total += count;
    return count;
  };
  try { return { value: action(), total }; } finally { fs.readSync = original; }
}

test('a usage line followed by one line larger than the window still advises', () => {
  const fx = fixture();
  fs.writeFileSync(fx.transcript, [assistant(450000), bigUserLine(300 * 1024)].join('\n') + '\n');
  advisory(output(fx));
});

test('a window that starts mid-line is handled', () => {
  const fx = fixture();
  const filler = bigUserLine(200 * 1024);
  fs.writeFileSync(fx.transcript, [filler, assistant(450000), filler].join('\n') + '\n');
  advisory(output(fx));
});

test('more trailing data than the cap after the usage line stays silent with exit zero', () => {
  const fx = fixture();
  const lines = [assistant(450000)];
  for (let index = 0; index < 5; index += 1) lines.push(bigUserLine(1024 * 1024));
  fs.writeFileSync(fx.transcript, lines.join('\n') + '\n');
  assert.strictEqual(output(fx), '');
});

test('an all-zero usage line is not a measurement and does not reset the cadence', () => {
  const fx = fixture();
  writeUsage(fx, 450000);
  advisory(output(fx));
  fs.writeFileSync(fx.transcript, [assistant(450000), assistant(0, 'message-2')].join('\n') + '\n');
  assert.strictEqual(output(fx), '', 'the earlier measurement still counts and is not advised twice');
  writeUsage(fx, 450000);
  assert.strictEqual(output(fx), '', 'the zero line must not have deleted the advisory state');
});

test('sidechain assistant lines are not measurements', () => {
  const fx = fixture();
  const side = JSON.stringify({ ...JSON.parse(assistant(250000, 'side')), isSidechain: true });
  fs.writeFileSync(fx.transcript, [assistant(100000), side].join('\n') + '\n');
  assert.strictEqual(output(fx), '');
});

test('an empty or blank agent id is the main session', () => {
  for (const blank of ['', '   ']) {
    const fx = fixture();
    writeUsage(fx, 450000);
    advisory(output(fx, { agent_id: blank }));
  }
  const camel = fixture();
  writeUsage(camel, 450000);
  advisory(output(camel, { agentId: '' }));
  const real = fixture();
  writeUsage(real, 450000);
  assert.strictEqual(output(real, { agentId: 'agent-2' }), '');
});

test('a jump of 450000 in one step gives exactly one advisory', () => {
  const fx = fixture();
  writeUsage(fx, 450000);
  advisory(output(fx));
  assert.strictEqual(output(fx), '');
});

test('a decrease that stays above the threshold gives no advisory and does not reset', () => {
  const fx = fixture();
  writeUsage(fx, 500000);
  advisory(output(fx));
  writeUsage(fx, 450000);
  assert.strictEqual(output(fx), '');
  writeUsage(fx, 500001);
  assert.strictEqual(output(fx), '', 'state was kept, so 500001 is not 100000 above the 500000 advised');
});

test('negative, unsafe, and numeric-string thresholds fall back as documented', () => {
  for (const value of [-5, 2 ** 60]) {
    const fx = fixture({ projectOptions: { context_reset_advisory_tokens: value } });
    writeUsage(fx, 399999);
    assert.strictEqual(output(fx), '');
    writeUsage(fx, 400001);
    advisory(output(fx));
  }
  const text = fixture({ projectOptions: { context_reset_advisory_tokens: '5000' } });
  writeUsage(text, 6000);
  advisory(output(text));
  const zero = fixture({ projectOptions: { context_reset_advisory_tokens: '0' } });
  writeUsage(zero, 500000);
  assert.strictEqual(output(zero), '');
});

test('the plugin option environment variable sets the threshold', () => {
  const fx = fixture();
  fs.writeFileSync(fx.transcript, assistant(6000) + '\n');
  const result = spawnSync(process.execPath, [HOOK], {
    cwd: fx.project,
    env: { ...process.env, HOME: fx.home, CLAUDE_PLUGIN_OPTION_CONTEXT_RESET_ADVISORY_TOKENS: '5000' },
    input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's-env', project_dir: fx.project, transcript_path: fx.transcript }),
    encoding: 'utf8',
  });
  assert.strictEqual(result.status, 0, result.stderr);
  advisory(result.stdout.trim());
});

test('a session id with path separators is hashed and stays inside the state directory', () => {
  const fx = fixture();
  writeUsage(fx, 450000);
  const session = '../../escape/..\\x/y';
  advisory(output(fx, { session_id: session }));
  assert.strictEqual(output(fx, { session_id: session }), '');
  assert.ok(!fs.existsSync(path.join(fx.root, 'escape')));
  const stateDir = path.join(fx.home, '.claude', 'dhpk', 'context-reset-advisory');
  assert.strictEqual(fs.readdirSync(stateDir).filter((name) => name.endsWith('.json')).length, 1);
});

test('the transcript reader never reads more than the 4 MB cap', () => {
  const fx = fixture();
  const descriptor = fs.openSync(fx.transcript, 'w');
  try {
    fs.writeSync(descriptor, Buffer.alloc(32 * 1024 * 1024, 120));
    fs.writeSync(descriptor, `\n${assistant(250000)}\n`);
  } finally {
    fs.closeSync(descriptor);
  }
  const { latestPromptUsage, MAX_TRANSCRIPT_READ_BYTES } = require(HOOK);
  assert.strictEqual(MAX_TRANSCRIPT_READ_BYTES, 4 * 1024 * 1024);
  const { value, total } = countedReads(() => latestPromptUsage(fx.transcript));
  assert.strictEqual(value, 250000);
  assert.ok(total > 0 && total <= MAX_TRANSCRIPT_READ_BYTES, `read ${total} bytes`);
  const none = fixture();
  fs.writeFileSync(none.transcript, Buffer.alloc(32 * 1024 * 1024, 120));
  const capped = countedReads(() => latestPromptUsage(none.transcript));
  assert.strictEqual(capped.value, null);
  assert.ok(capped.total <= MAX_TRANSCRIPT_READ_BYTES, `read ${capped.total} bytes`);
});

test('a large transcript is processed within the PostToolUse hook timeout', () => {
  const fx = fixture();
  const descriptor = fs.openSync(fx.transcript, 'w');
  try {
    fs.writeSync(descriptor, Buffer.alloc(32 * 1024 * 1024, 120));
    fs.writeSync(descriptor, `\n${assistant(450000)}\n`);
  } finally {
    fs.closeSync(descriptor);
  }
  const wiring = JSON.parse(fs.readFileSync(HOOKS, 'utf8'));
  const hook = wiring.hooks.PostToolUse.flatMap((entry) => entry.hooks || [])
    .find((entry) => entry.args?.includes('${CLAUDE_PLUGIN_ROOT}/scripts/hooks/context-reset-advisory.js'));
  assert.ok(hook, 'the hook should be wired under PostToolUse');
  assert.ok(Number.isFinite(hook.timeout) && hook.timeout > 0, 'the hook should declare a bounded timeout');
  const started = process.hrtime.bigint();
  advisory(output(fx));
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < hook.timeout * 1000, `hook took ${elapsedMs.toFixed(1)}ms for a large transcript`);
});

run('context-reset-advisory');
