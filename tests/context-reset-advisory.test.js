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
  writeUsage(fx, 199999);
  assert.strictEqual(output(fx), '');
});

test('crossing the threshold advises once, then again after 100000 more tokens', () => {
  const fx = fixture();
  writeUsage(fx, 200001);
  const first = advisory(output(fx));
  assert.match(first.systemMessage, /200,?001/);
  assert.match(first.systemMessage, /200,?000/);
  assert.strictEqual(output(fx), '');

  writeUsage(fx, 300000);
  assert.strictEqual(output(fx), '', 'the second advisory waits for another 100000 tokens');
  writeUsage(fx, 300001);
  advisory(output(fx));
});

test('dropping to or below the threshold resets the advisory sequence', () => {
  const fx = fixture();
  writeUsage(fx, 250000);
  advisory(output(fx));
  writeUsage(fx, 200000);
  assert.strictEqual(output(fx), '');
  writeUsage(fx, 200001);
  advisory(output(fx));
});

test('sub-agent payloads do not advise', () => {
  const fx = fixture();
  writeUsage(fx, 250000);
  assert.strictEqual(output(fx, { agent_id: 'agent-1' }), '');
});

test('zero disables the hook and an invalid threshold falls back to the default', () => {
  const disabled = fixture({ projectOptions: { context_reset_advisory_tokens: 0 } });
  writeUsage(disabled, 500000);
  assert.strictEqual(output(disabled), '');

  const invalid = fixture({ projectOptions: { context_reset_advisory_tokens: 'not-an-integer' } });
  writeUsage(invalid, 199999);
  assert.strictEqual(output(invalid), '');
  writeUsage(invalid, 200001);
  advisory(output(invalid));

  const fractional = fixture({ projectOptions: { context_reset_advisory_tokens: 1000.5 } });
  writeUsage(fractional, 199999);
  assert.strictEqual(output(fractional), '', 'fractional schema numbers are invalid and use the integer default');
  writeUsage(fractional, 200001);
  advisory(output(fractional));
});

test('settings.local.json wins as a whole file over settings.json', () => {
  const fx = fixture({ projectOptions: { hook_profile: 'standard' } });
  fs.writeFileSync(path.join(fx.project, '.claude/settings.json'), JSON.stringify({
    pluginConfigs: { 'dhpk@dhpk': { options: { context_reset_advisory_tokens: 0, hook_profile: 'minimal' } } },
  }));
  writeUsage(fx, 200001);
  advisory(output(fx));
});

test('minimal is silent while standard and strict profiles advise', () => {
  for (const profile of ['standard', 'strict']) {
    const fx = fixture({ projectOptions: { hook_profile: profile } });
    writeUsage(fx, 250000);
    advisory(output(fx));
  }
  const minimal = fixture({ projectOptions: { hook_profile: 'minimal' } });
  writeUsage(minimal, 250000);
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
  writeUsage(fx, 250000);
  advisory(output(fx));
  assert.strictEqual(output(fx, { hook_event_name: 'SessionEnd' }), '');
  advisory(output(fx));
});

test('agent-tagged SessionEnd does not remove main-session state', () => {
  const fx = fixture();
  writeUsage(fx, 250000);
  advisory(output(fx));
  assert.strictEqual(output(fx, { hook_event_name: 'SessionEnd', agent_id: 'agent-1' }), '');
  assert.strictEqual(output(fx), '', 'the main-session advisory state must remain intact');
});

test('advisory text guides a phase boundary with Batch Ledger and Context Reset terms', () => {
  const fx = fixture();
  writeUsage(fx, 250000);
  const result = advisory(output(fx));
  assert.match(result.hookSpecificOutput.additionalContext, /Batch Ledger/);
  assert.match(result.hookSpecificOutput.additionalContext, /Context Reset/);
  assert.doesNotMatch(result.systemMessage + result.hookSpecificOutput.additionalContext, /handoff/i);
  assert.match(result.hookSpecificOutput.additionalContext, /phase boundary/i);
});

test('hook default equals the telemetry oversized prompt-token threshold', () => {
  const hookSource = fs.readFileSync(HOOK, 'utf8');
  const telemetrySource = fs.readFileSync(TELEMETRY, 'utf8');
  const hookDefault = hookSource.match(/DEFAULT_THRESHOLD(?:_TOKENS)?\s*=\s*(\d+)/)?.[1];
  const telemetryDefault = telemetrySource.match(/OVERSIZE_PROMPT_TOKENS\s*=\s*(\d+)/)?.[1];
  assert.ok(hookDefault, 'hook default threshold should be declared in the source');
  assert.ok(telemetryDefault, 'telemetry threshold should be declared in the source');
  assert.strictEqual(Number(hookDefault), Number(telemetryDefault));
});

test('a large transcript is processed within the PostToolUse hook timeout', () => {
  const fx = fixture();
  const descriptor = fs.openSync(fx.transcript, 'w');
  try {
    fs.writeSync(descriptor, Buffer.alloc(32 * 1024 * 1024, 120));
    fs.writeSync(descriptor, `\n${assistant(250000)}\n`);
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
