'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { extractInvocationClass } = require('../scripts/ci/_lib/frontmatter');

// --- context reset advisory ---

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
  assert.match(result.hookSpecificOutput.additionalContext, /Do not suggest compaction/);
  const script = result.hookSpecificOutput.additionalContext.match(/`node "([^"]+)" check <ledger>`/);
  assert.ok(script && fs.existsSync(script[1]), 'the advisory names a script that exists');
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

test('a large transcript is processed by the hook, which declares a bounded timeout', () => {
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
  advisory(output(fx));
});

// --- userpromptsubmit skill hint ---

// Coverage for userpromptsubmit-skill-hint.sh (UserPromptSubmit hook,
// advisory only). Uses a custom DHPK_ROUTE_TABLE (test override, honoured by
// skills/dhpk-do/scripts/pre-route.sh) rather than the real route-table.json,
// so this suite is decoupled from real route-table content changes.
//
//   - A prompt matching the test route pattern → additionalContext hint.
//   - A prompt starting with "/" → no hint (already a command).
//   - A prompt shorter than 8 chars → no hint (noise floor).
//   - DHPK_DISABLE_SKILL_HINT=1 → no hint (one-shot opt-out).
//   - CLAUDE_PLUGIN_OPTION_SKILL_HINT_ENABLED=false → no hint.
//   - A Playwright agent route → explicit UNAVAILABLE-aware dispatch hint.
//   - Unknown agent targets → no hint (fail closed).
//   - Always exits 0.

const SKILL_HINT_HOOK = path.join(ROOT, 'scripts', 'hooks', 'userpromptsubmit-skill-hint.sh');

function mkRouteTable() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-uph-')));
  const file = path.join(dir, 'route-table.json');
  fs.writeFileSync(file, JSON.stringify({
    schema: 'dhpk.route-table.v2',
    rules: [
      {
        pattern: 'deploy.{0,20}(prod|production)',
        label: 'production deploy',
        target: { kind: 'skill', id: 'deploy-list' },
      },
    ],
  }));
  return { dir, file };
}

function mkUnknownRouteTable() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-uph-unknown-')));
  const file = path.join(dir, 'route-table.json');
  fs.writeFileSync(file, JSON.stringify({
    schema: 'dhpk.route-table.v2',
    rules: [
      {
        pattern: 'deploy.{0,20}(prod|production)',
        label: 'production deploy',
        target: { kind: 'skill', id: 'deploy-prod' },
      },
    ],
  }));
  return { dir, file };
}

function mkUnknownAgentRouteTable() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-uph-unknown-agent-')));
  const file = path.join(dir, 'route-table.json');
  fs.writeFileSync(file, JSON.stringify({
    schema: 'dhpk.route-table.v2',
    rules: [
      {
        pattern: 'playwright',
        label: 'missing Playwright agent',
        target: { kind: 'agent', id: 'missing-role' },
      },
    ],
  }));
  return { dir, file };
}

function runHookWithRoute(prompt, routeFile, extraEnv = {}) {
  try {
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT, DHPK_ROUTE_TABLE: routeFile, ...extraEnv };
    delete env.DHPK_DISABLE_SKILL_HINT;
    delete env.CLAUDE_PLUGIN_OPTION_SKILL_HINT_ENABLED;
    delete env.CLAUDE_PLUGIN_OPTION_HOOK_PROFILE;
    Object.assign(env, extraEnv);
    const payload = JSON.stringify({ prompt });
    return spawnSync('bash', ['-c', 'printf %s "$P" | bash "$1"', '_', SKILL_HINT_HOOK], {
      env: { ...env, P: payload },
      encoding: 'utf8',
      timeout: 10000,
    });
  } finally {
    if (routeFile) fs.rmSync(path.dirname(routeFile), { recursive: true, force: true });
  }
}

function runHook(prompt, extraEnv = {}) {
  const rt = mkRouteTable();
  return runHookWithRoute(prompt, rt.file, extraEnv);
}

function runHookAgainstRealRoutes(prompt, extraEnv = {}) {
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT, ...extraEnv };
  delete env.DHPK_ROUTE_TABLE;
  delete env.DHPK_DISABLE_SKILL_HINT;
  delete env.CLAUDE_PLUGIN_OPTION_SKILL_HINT_ENABLED;
  delete env.CLAUDE_PLUGIN_OPTION_HOOK_PROFILE;
  Object.assign(env, extraEnv);
  const payload = JSON.stringify({ prompt });
  return spawnSync('bash', ['-c', 'printf %s "$P" | bash "$1"', '_', SKILL_HINT_HOOK], {
    env: { ...env, P: payload },
    encoding: 'utf8',
    timeout: 10000,
  });
}

function assertHintOutput(result, expectedAdditionalContext, label) {
  assert.strictEqual(result.status, 0, `${label} expected exit 0: ${result.stderr}`);
  const output = JSON.parse(result.stdout);
  assert.deepStrictEqual(output, {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: expectedAdditionalContext,
    },
  }, `${label} emitted an unexpected hook payload`);
  return output.hookSpecificOutput.additionalContext;
}

function resolveInvocationClass(name) {
  const skillFile = path.join(ROOT, 'skills', name, 'SKILL.md');
  const cmdFile = path.join(ROOT, 'commands', `${name}.md`);
  const file = fs.existsSync(skillFile) ? skillFile : fs.existsSync(cmdFile) ? cmdFile : null;
  if (!file) return null;
  const metadata = extractInvocationClass(fs.readFileSync(file, 'utf8'));
  return metadata.present && !metadata.unknownValue ? metadata.value : null;
}

test('prompt matching the route pattern emits an additionalContext hint', () => {
  const res = runHook('please deploy to production now');
  assertHintOutput(
    res,
    '[skill-hint] This prompt looks like a production deploy task — the /dhpk:deploy-list workflow may fit. Suggest it (or run it) if appropriate.',
    'production deploy hint'
  );
});

test('prompt with no match → no hint emitted', () => {
  const res = runHook('what is the weather like today');
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `expected no hint, got: ${res.stdout}`);
});

test('slash-prefixed prompt (already a command) → no hint', () => {
  const res = runHook('/deploy to production please');
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `expected no hint for slash-prefixed prompt, got: ${res.stdout}`);
});

test('short prompt (<8 chars) → no hint (noise floor)', () => {
  const res = runHook('deploy');
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `expected no hint for short prompt, got: ${res.stdout}`);
});

test('DHPK_DISABLE_SKILL_HINT=1 suppresses the hint even for a matching prompt', () => {
  const res = runHook('please deploy to production now', { DHPK_DISABLE_SKILL_HINT: '1' });
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `expected no hint when disabled, got: ${res.stdout}`);
});

test('CLAUDE_PLUGIN_OPTION_SKILL_HINT_ENABLED=false suppresses the hint', () => {
  const res = runHook('please deploy to production now', { CLAUDE_PLUGIN_OPTION_SKILL_HINT_ENABLED: 'false' });
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `expected no hint when option disabled, got: ${res.stdout}`);
});

test('[SYSTEM NOTIFICATION] input → no hint (system-generated turn)', () => {
  const res = runHook('[SYSTEM NOTIFICATION] background task done: please deploy to production now');
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `expected no hint for system notification, got: ${res.stdout}`);
});

test('<task-notification> input → no hint (system-generated turn)', () => {
  const res = runHook('<task-notification>agent finished</task-notification> deploy to production now');
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `expected no hint for task notification, got: ${res.stdout}`);
});

test('normal matching prompt still hints after notification filter added', () => {
  const res = runHook('please deploy to production now');
  assertHintOutput(
    res,
    '[skill-hint] This prompt looks like a production deploy task — the /dhpk:deploy-list workflow may fit. Suggest it (or run it) if appropriate.',
    'production deploy hint after notification filter'
  );
});

test('minimal hook_profile suppresses the hint even for a matching prompt', () => {
  const res = runHook('please deploy to production now', { CLAUDE_PLUGIN_OPTION_HOOK_PROFILE: 'minimal' });
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `expected no hint under minimal profile, got: ${res.stdout}`);
});

test('retired unattended goal requests emit no skill hint', () => {
  const res = runHookAgainstRealRoutes('please run an unattended OpenSpec goal session');
  assert.strictEqual(res.status, 0, res.stderr);
  assert.strictEqual(res.stdout.trim(), '');
});

test('real explicit-only routes emit exact commands without Skill-tool advice', () => {
  const cases = [
    [
      'please create a release',
      'release-creator',
      '[skill-hint] This prompt looks like a create release task — run /dhpk:release-creator directly; do not call the generic Skill tool.',
    ],
    [
      'please commit these changes',
      'git-smart-commit',
      '[skill-hint] This prompt looks like a smart commit task — run /dhpk:git-smart-commit directly; do not call the generic Skill tool.',
    ],
  ];
  for (const [prompt, name, expectedAdditionalContext] of cases) {
    assert.strictEqual(resolveInvocationClass(name), 'explicit-only', `${name} must be explicit-only in canonical metadata`);
    const res = runHookAgainstRealRoutes(prompt);
    const context = assertHintOutput(res, expectedAdditionalContext, name);
    assert.ok(context.includes(`/dhpk:${name}`), `${name} must show exact command: ${context}`);
    assert.match(context, /do not call the generic Skill tool/i, `${name} must forbid Skill-tool invocation: ${context}`);
    assert.ok(!context.includes('/dhpk:dhpk:'), `${name} must not duplicate route namespace: ${context}`);
    assert.ok(!context.includes('Suggest it (or run it)'), `${name} must not use generic implicit wording: ${context}`);
  }
});

test('real implicit-eligible route retains generic advisory wording', () => {
  assert.strictEqual(resolveInvocationClass('change-verdict'), 'implicit-eligible');
  const res = runHookAgainstRealRoutes('please review this diff');
  const context = assertHintOutput(
    res,
    '[skill-hint] This prompt looks like a manual code review task — the /dhpk:change-verdict pending [--files=<paths>] workflow may fit. Suggest it (or run it) if appropriate.',
    'implicit route hint'
  );
  assert.ok(context.includes('/dhpk:change-verdict pending'), `expected implicit route command: ${context}`);
  assert.ok(context.includes('Suggest it (or run it)'), `expected generic wording: ${context}`);
  assert.ok(!/do not call the generic Skill tool/i.test(context), `implicit route must not get explicit-only restriction: ${context}`);
});

test('a pull request prompt gets implicit advisory wording for create-pr', () => {
  assert.strictEqual(resolveInvocationClass('create-pr'), 'implicit-eligible');
  const res = runHookAgainstRealRoutes('please create a PR for this branch');
  const context = assertHintOutput(
    res,
    '[skill-hint] This prompt looks like a create PR task — the /dhpk:create-pr workflow may fit. Suggest it (or run it) if appropriate.',
    'create-pr implicit hint'
  );
  assert.ok(!/do not call the generic Skill tool/i.test(context), `create-pr must not get explicit-only restriction: ${context}`);
});

function mkSkillActionRouteTable(target, fallback = false) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-uph-action-')));
  const file = path.join(dir, 'route-table.json');
  const rules = [{ pattern: 'review', label: 'selected pending review', target }];
  if (fallback) rules.push({ pattern: 'review', label: 'fallback review', target: { kind: 'skill', id: 'change-verdict' } });
  fs.writeFileSync(file, JSON.stringify({ schema: 'dhpk.route-table.v2', rules }));
  return { dir, file };
}

test('a selected skill action hint preserves its complete canonical syntax', () => {
  const route = mkSkillActionRouteTable({ kind: 'skill', id: 'change-verdict', skillAction: 'pending' });
  const result = runHookWithRoute('please review this diff', route.file);
  assertHintOutput(
    result,
    '[skill-hint] This prompt looks like a selected pending review task — the /dhpk:change-verdict pending [--files=<paths>] workflow may fit. Suggest it (or run it) if appropriate.',
    'selected action hint',
  );
});

test('unknown or malformed action selectors suppress hints without matching a fallback', () => {
  for (const skillAction of ['missing', '', 'pending extra', 'pending;echo unsafe', 1, null, ['pending']]) {
    const route = mkSkillActionRouteTable({ kind: 'skill', id: 'change-verdict', skillAction }, true);
    const result = runHookWithRoute('please review this diff', route.file);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout.trim(), '', `invalid selector must suppress the hint: ${JSON.stringify(skillAction)}`);
  }
});

test('command and agent targets cannot select a skill action hint', () => {
  for (const target of [
    { kind: 'command', id: 'change-verdict', skillAction: 'pending' },
    { kind: 'agent', id: 'e2e-runner', skillAction: 'pending' },
  ]) {
    const route = mkSkillActionRouteTable(target, true);
    const result = runHookWithRoute('please review this diff', route.file);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout.trim(), '', `${target.kind} must not select a skill action`);
  }
});

test('real Playwright route emits an explicit unavailable agent dispatch hint without remapping', () => {
  const res = runHookAgainstRealRoutes('please author a Playwright journey for checkout');
  const context = assertHintOutput(
    res,
    '[skill-hint] This prompt looks like a Playwright E2E journey (→ e2e-runner; UNAVAILABLE if the Playwright agent capability is unavailable) task — dispatch agent:e2e-runner when available; if that capability is unavailable, report UNAVAILABLE and do not remap it to another workflow.',
    'Playwright agent hint'
  );
  assert.ok(context.includes('agent:e2e-runner'), `expected agent target in hint: ${context}`);
  assert.match(context, /UNAVAILABLE/);
  assert.match(context, /dispatch|agent/i, `expected an agent dispatch hint: ${context}`);
  assert.ok(!context.includes('dhpk-post-dev-test'), `retired route must not be suggested: ${context}`);
  assert.ok(!context.includes('tdd'), `Playwright route must not remap to TDD: ${context}`);
  assert.ok(!/generic Skill tool/i.test(context), `agent route must not suggest Skill-tool invocation: ${context}`);
});

test('matching a route with missing canonical metadata fails closed', () => {
  const rt = mkUnknownRouteTable();
  const res = runHookWithRoute('please deploy to production now', rt.file);
  assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `missing target metadata must suppress hint: ${res.stdout}`);
});

test('matching an unknown agent route fails closed without an unavailable fallback target', () => {
  const rt = mkUnknownAgentRouteTable();
  const res = runHookWithRoute('please use Playwright now', rt.file);
  assert.strictEqual(res.status, 0, `unknown agent expected exit 0: ${res.stderr}`);
  assert.strictEqual(res.stdout.trim(), '', `unknown agent target must suppress hint: ${res.stdout}`);
});

run('prompt-advisories');
