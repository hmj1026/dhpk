'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

// --- check plugin version ---

// Coverage for check-plugin-version.sh (SessionStart advisory):
//   - no pin file → silent no-op
//   - running version matches "verified" range → silent
//   - running version matches "incompatible" range → advisory printed
//   - running version matches neither → "(unverified)" advisory

const PLUGIN_VERSION_HOOK = path.join(ROOT, 'scripts', 'hooks', 'check-plugin-version.sh');

function mkScratch() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk cpv ')));
}

// Package fixture: a copy of the hook and the _lib files it sources next to its own plugin.json,
// so the hook resolves its owning package (ADR 0038), not CLAUDE_PLUGIN_ROOT.
function mkPluginRoot(version) {
  const dir = mkScratch();
  const hooks = path.join(dir, 'scripts', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.copyFileSync(PLUGIN_VERSION_HOOK, path.join(hooks, 'check-plugin-version.sh'));
  fs.mkdirSync(path.join(hooks, '_lib'));
  for (const lib of ['session-env.sh', 'plugin-root.sh']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', 'hooks', '_lib', lib), path.join(hooks, '_lib', lib));
  }
  const runtime = path.join(dir, 'scripts', 'lib');
  fs.mkdirSync(runtime);
  for (const lib of ['host-registry-state.js', 'bounded-filesystem.js', 'host-executable.js']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', 'lib', lib), path.join(runtime, lib));
  }
  fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ version })
  );
  return dir;
}

function writePinFile(projectDir, pins) {
  fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, '.claude', 'dhpk-versions.json'),
    JSON.stringify(pins)
  );
}

function runHookPluginVersion(projectDir, pluginRoot, envRoot) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: projectDir };
  if (envRoot !== undefined) env.CLAUDE_PLUGIN_ROOT = envRoot;
  else delete env.CLAUDE_PLUGIN_ROOT;
  const script = path.join(pluginRoot, 'scripts', 'hooks', 'check-plugin-version.sh');
  return spawnSync('bash', [script], { cwd: projectDir, env, encoding: 'utf8', timeout: 10000 });
}

test('no pin file present → silent no-op, exit 0', () => {
  const project = mkScratch();
  const plugin = mkPluginRoot('0.10.5');
  try {
    const res = runHookPluginVersion(project, plugin);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.strictEqual(res.stdout.trim(), '', `expected silent stdout, got: ${res.stdout}`);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(plugin, { recursive: true, force: true });
  }
});

test('running version matches verified range → silent, no advisory', () => {
  const project = mkScratch();
  const plugin = mkPluginRoot('0.10.5');
  writePinFile(project, { verified: [{ range: '0.10.x', note: 'ok' }], incompatible: [] });
  try {
    const res = runHookPluginVersion(project, plugin);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(!res.stdout.includes('advisory'), `expected no advisory, got: ${res.stdout}`);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(plugin, { recursive: true, force: true });
  }
});

test('running version matches incompatible range → advisory printed', () => {
  const project = mkScratch();
  const plugin = mkPluginRoot('0.3.0');
  writePinFile(project, { verified: [{ range: '0.10.x' }], incompatible: [{ range: '0.3', note: 'broken' }] });
  try {
    const res = runHookPluginVersion(project, plugin);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(res.stdout.includes('0.3.0(incompatible)'),
      `expected incompatible advisory, got: ${res.stdout}`);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(plugin, { recursive: true, force: true });
  }
});

test('running version matches neither list → "(unverified)" advisory', () => {
  const project = mkScratch();
  const plugin = mkPluginRoot('9.8.7');
  writePinFile(project, { verified: [{ range: '0.10.x' }], incompatible: [{ range: '0.3' }] });
  try {
    const res = runHookPluginVersion(project, plugin);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(res.stdout.includes('9.8.7(unverified)'),
      `expected unverified advisory, got: ${res.stdout}`);
    assert.ok(res.stdout.includes('realpath .claude/dhpk-versions.json'),
      `expected symlink-safe write guidance, got: ${res.stdout}`);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(plugin, { recursive: true, force: true });
  }
});

test('foreign CLAUDE_PLUGIN_ROOT does not supply the running version', () => {
  const project = mkScratch();
  const plugin = mkPluginRoot('9.8.7');
  const foreign = mkScratch();
  fs.mkdirSync(path.join(foreign, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(foreign, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'foreign-fixture', version: '999.0.0' })
  );
  writePinFile(project, { verified: [{ range: '0.10.x' }], incompatible: [] });
  try {
    const res = runHookPluginVersion(project, plugin, foreign);
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(!res.stdout.includes('999.0.0'), `foreign version leaked: ${res.stdout}`);
    assert.ok(res.stdout.includes('9.8.7(unverified)'), `expected own version, got: ${res.stdout}`);
  } finally {
    for (const d of [project, plugin, foreign]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('hook run through a symlink reads its physical package version', () => {
  const project = mkScratch();
  const plugin = mkPluginRoot('9.8.7');
  const linkDir = mkScratch();
  writePinFile(project, { verified: [{ range: '0.10.x' }], incompatible: [] });
  try {
    const link = path.join(linkDir, 'cpv-link.sh');
    fs.symlinkSync(path.join(plugin, 'scripts', 'hooks', 'check-plugin-version.sh'), link);
    const env = { ...process.env, CLAUDE_PROJECT_DIR: project };
    delete env.CLAUDE_PLUGIN_ROOT;
    const res = spawnSync('bash', [link], { cwd: project, env, encoding: 'utf8', timeout: 10000 });
    assert.strictEqual(res.status, 0, `expected exit 0: ${res.stderr}`);
    assert.ok(res.stdout.includes('9.8.7(unverified)'), `got: ${res.stdout}`);
  } finally {
    for (const d of [project, plugin, linkDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

// --- cli worker send advisory hook ---

const ADVISORY_HOOK_HOOK = path.join(__dirname, '..', '.claude', 'hooks', 'cli-worker-send-advisory.js');

function runHookInput(input) {
  return spawnSync(process.execPath, [ADVISORY_HOOK_HOOK], { input, encoding: 'utf8' });
}

function runHookAdvisoryHook(command, { event = 'PreToolUse', stdout, response, includeEvent = true } = {}) {
  const payload = { tool_name: 'Bash', tool_input: { command } };
  if (includeEvent) payload.hook_event_name = event;
  if (response !== undefined) payload.tool_response = response;
  else if (stdout !== undefined) payload.tool_response = { stdout };
  const input = JSON.stringify(payload);
  return runHookInput(input);
}

function assertSilent(command) {
  const result = runHookAdvisoryHook(command);
  assert.strictEqual(result.status, 0, `expected exit 0 for: ${command}\n${result.stderr}`);
  assert.strictEqual(result.stdout, '', `expected no stdout for: ${command}`);
  assert.strictEqual(result.stderr, '', `expected no stderr for: ${command}`);
}

test('testHook_leadingOrcaWorkerSend_emitsModelVisibleRedispatchAdvisory', () => {
  const result = runHookAdvisoryHook('  orca orchestration send --from term --task-id task-1');
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stderr, '', 'advisory must not use stderr');

  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.hookSpecificOutput.hookEventName, 'PreToolUse');
  const context = output.hookSpecificOutput.additionalContext;
  assert.ok(context.includes('UNKNOWN'), context);
  assert.ok(context.includes('cold'), context);
  assert.ok(context.includes('same worktree'), context);
});

test('testHook_otherLeadingCommandsAndLaterMentions_areSilent', () => {
  assertSilent('orca terminal list');
  assertSilent('orca orchestration check');
  assertSilent('git status');
  assertSilent('echo "orca orchestration send"');
  assertSilent('git status && orca orchestration send --from term');
});

test('testHook_checkWithWorkerCompletion_emitsPostToolUseAdvisory', () => {
  const stdout = [
    'msg_d66f8de410fc worker_done from term_692b17a8-dff7-4feb-8a26-6d1266162834',
    '  Implemented #1791 handoff help schema',
    '  payload: taskId=task_ffa93db747f8 dispatchId=ctx_397419539e4d outcome=succeeded',
  ].join('\n');
  const result = runHookAdvisoryHook('/usr/local/bin/orca orchestration check --terminal term', {
    event: 'PostToolUse',
    stdout,
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stderr, '', 'advisory must not use stderr');

  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.hookSpecificOutput.hookEventName, 'PostToolUse');
  const context = output.hookSpecificOutput.additionalContext;
  assert.ok(context.includes('UNKNOWN'), context);
  assert.ok(context.includes('cold'), context);
  assert.ok(context.includes('same worktree'), context);
});

test('testHook_checkWithStringToolResponse_emitsPostToolUseAdvisory', () => {
  const result = runHookAdvisoryHook('orca orchestration check --terminal term', {
    event: 'PostToolUse',
    response: 'msg_d66f8de410fc worker_done from term_692b17a8-dff7-4feb-8a26-6d1266162834\n  Implemented #1791 handoff help schema',
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.ok(output.hookSpecificOutput.additionalContext.includes('UNKNOWN'));
});

test('testHook_checkWithUnsupportedToolResponseShape_isSilentAndSucceeds', () => {
  for (const response of [null, 5, { stdout: 5 }, { output: 'worker_done from task-1' }]) {
    const result = runHookAdvisoryHook('orca orchestration check --terminal term', {
      event: 'PostToolUse',
      response,
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '');
    assert.strictEqual(result.stderr, '');
  }
});

test('testHook_sendWithoutHookEventName_emitsPreToolUseAdvisory', () => {
  const result = runHookAdvisoryHook('orca orchestration send --from term --task-id task-1', {
    includeEvent: false,
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.ok(output.hookSpecificOutput.additionalContext.includes('UNKNOWN'));
});

test('testHook_sendOnPostToolUse_isSilentAndSucceeds', () => {
  const result = runHookAdvisoryHook('orca orchestration send --from term --task-id task-1', {
    event: 'PostToolUse',
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, '');
  assert.strictEqual(result.stderr, '');
});

test('testHook_checkWithoutWorkerCompletionAndUnrelatedCommand_areSilent', () => {
  for (const [command, stdout] of [
    ['orca orchestration check --terminal term', 'No new messages.'],
    ['git status', 'worker_done from /worker/task-1: succeeded'],
  ]) {
    const result = runHookAdvisoryHook(command, { event: 'PostToolUse', stdout });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '', `expected no stdout for: ${command}`);
    assert.strictEqual(result.stderr, '', `expected no stderr for: ${command}`);
  }
});

test('testSettings_PostToolUseWiresTheAdvisoryForBash', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude', 'settings.json'), 'utf8'));
  const entry = settings.hooks.PostToolUse.find((hook) => hook.matcher === 'Bash');
  assert.deepStrictEqual(entry.hooks, [{
    type: 'command',
    command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/cli-worker-send-advisory.js"',
    timeout: 5,
  }]);
});

test('testHook_invalidJson_isSilentAndSucceeds', () => {
  const result = spawnSync(process.execPath, [ADVISORY_HOOK_HOOK], { input: 'not json', encoding: 'utf8' });
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.strictEqual(result.stderr, '');
});

test('testHook_emptyAndMalformedPayloadsAndSendSuffix_areSilentAndSucceed', () => {
  const inputs = [
    ['empty stdin', ''],
    ['empty object', '{}'],
    ['non-string command', JSON.stringify({ tool_name: 'Bash', tool_input: { command: 5 } })],
    ['send suffix', JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'orca orchestration send-x' } })],
  ];

  for (const [label, input] of inputs) {
    const result = runHookInput(input);
    assert.strictEqual(result.status, 0, `expected exit 0 for ${label}\n${result.stderr}`);
    assert.strictEqual(result.stdout, '', `expected no stdout for ${label}`);
    assert.strictEqual(result.stderr, '', `expected no stderr for ${label}`);
  }
});

// --- block raw gh pr merge hook ---

const MERGE_HOOK_HOOK = path.join(__dirname, '..', '.claude', 'hooks', 'block-raw-gh-pr-merge.js');

function runHookMergeHook(command) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  return spawnSync(process.execPath, [MERGE_HOOK_HOOK], { input, encoding: 'utf8' });
}

function assertBlocked(command) {
  const r = runHookMergeHook(command);
  assert.strictEqual(r.status, 2, `expected exit 2 for: ${command}\n${r.stderr}`);
  assert.ok(r.stderr.includes('node scripts/maintainer/delivery-gate.js --help'), 'message must name the gate help command');
  assert.ok(r.stderr.includes('--execute'), 'message must name --execute');
  return r;
}

function assertAllowed(command) {
  const r = runHookMergeHook(command);
  assert.strictEqual(r.status, 0, `expected exit 0 for: ${command}\n${r.stderr}`);
  assert.strictEqual(r.stderr, '', 'allowed command must not print');
}

test('testHook_pastMergeCommand_blockedNamingDeliveryGate', () => {
  assertBlocked('gh pr merge 1770 --repo hmj1026/dhpk --merge');
});

test('testHook_mergeAfterSeparators_blocked', () => {
  assertBlocked('git push && gh pr merge 5 --merge');
  assertBlocked('echo done; gh pr merge 5');
  assertBlocked('cat x | gh pr merge 5');
  assertBlocked('echo ok\ngh pr merge 5');
  assertBlocked('echo "$(gh pr merge 5)"');
  assertBlocked('x=$(gh pr merge 5 --squash)');
  assertBlocked('GH_TOKEN=abc gh pr merge 5');
  assertBlocked('gh --repo hmj1026/dhpk pr merge 5');
});

test('testHook_mergeAfterShellKeyword_blocked', () => {
  assertBlocked('if true; then gh pr merge 1; fi');
  assertBlocked('for n in 1 2; do gh pr merge $n; done');
  assertBlocked('{ gh pr merge 1; }');
  assertBlocked('! gh pr merge 1');
  assertBlocked('while true; do gh pr merge 1; done');
  assertBlocked('until false; do gh pr merge 1; done');
  assertBlocked('if false; then true; else gh pr merge 1; fi');
  assertBlocked('if false; then true; elif true; then gh pr merge 1; fi');
  assertBlocked('time gh pr merge 1');
});

test('testHook_mergeBehindWrapper_blocked', () => {
  assertBlocked('command gh pr merge 1');
  assertBlocked('env GH_TOKEN=x gh pr merge 1');
  assertBlocked('exec gh pr merge 1');
  assertBlocked('nohup gh pr merge 1');
  assertBlocked('/usr/bin/gh pr merge 1');
  assertBlocked('env -i /usr/bin/gh pr merge 1');
});

test('testHook_flagAndSpacingVariants_blocked', () => {
  assertBlocked('gh -R o/r pr merge 1');
  assertBlocked('gh pr  merge 1');
  assertBlocked('gh pr merge --help');
});

test('testHook_commentAndEchoMentions_allowed', () => {
  assertAllowed('echo gh pr merge');
  assertAllowed('echo ok # gh pr merge 1');
  assertAllowed('# gh pr merge 1');
  assertAllowed('echo then gh pr merge');
  assertAllowed('gh alias set m "pr merge"');
});

test('testHook_mentionInQuotedArgument_allowed', () => {
  assertAllowed('git commit -m "fix: stop using gh pr merge directly"');
  assertAllowed("git commit -m 'note; gh pr merge is blocked && more'");
  assertAllowed('gh issue comment 12 --body "do not run\ngh pr merge 5"');
  assertAllowed('git commit -F - <<\'EOF\'\nfix: block\n\ngh pr merge 5\nEOF');
});

test('testHook_otherGhAndGateCommands_allowed', () => {
  assertAllowed('gh pr view 1770 --repo hmj1026/dhpk');
  assertAllowed('gh pr create --base develop --title x');
  assertAllowed('gh pr checks 5');
  assertAllowed('node scripts/maintainer/delivery-gate.js --pr 1770 --execute');
  assertAllowed('node scripts/maintainer/delivery-gate.js --help');
});

test('testHook_malformedInput_allowed', () => {
  const r = spawnSync(process.execPath, [MERGE_HOOK_HOOK], { input: 'not json', encoding: 'utf8' });
  assert.strictEqual(r.status, 0);
});

// --- block guard security reviewer hook ---

const REVIEWER_HOOK_HOOK = path.join(__dirname, '..', '.claude', 'hooks', 'block-guard-security-reviewer.js');

function runHookReviewerHook(toolInput, toolName = 'Agent') {
  const input = JSON.stringify({ tool_name: toolName, tool_input: toolInput });
  return spawnSync(process.execPath, [REVIEWER_HOOK_HOOK], { input, encoding: 'utf8' });
}

function assertBlockedReviewerHook(toolInput, toolName = 'Agent') {
  const res = runHookReviewerHook(toolInput, toolName);
  assert.strictEqual(res.status, 2, `expected exit 2 for ${JSON.stringify(toolInput)}\nstderr: ${res.stderr}`);
  assert.ok(/Guard Review/i.test(res.stderr), `stderr must redirect to Guard Review: ${res.stderr}`);
  assert.ok(/ADR[- ]?0037/i.test(res.stderr), `stderr must cite ADR 0037: ${res.stderr}`);
  return res;
}

function assertAllowedReviewerHook(toolInput, toolName = 'Agent') {
  const res = runHookReviewerHook(toolInput, toolName);
  assert.strictEqual(res.status, 0, `expected exit 0 for ${JSON.stringify(toolInput)}\nstderr: ${res.stderr}`);
  assert.strictEqual(res.stderr, '', 'allowed call must not write to stderr');
}

test('blocks security-reviewer on Agent when prompt or description targets dhpk guards', () => {
  assertBlockedReviewerHook({
    subagent_type: 'security-reviewer',
    description: 'Security review of scripts/hooks/_lib/command_git_gate.py',
    prompt: 'Review the diff.',
  });
  assertBlockedReviewerHook({
    subagent_type: 'dhpk:security-reviewer',
    description: 'Audit PR',
    prompt: 'Check modules/php-7.4/hooks/pre-commit-php-validation.sh for bypasses',
  });
  assertBlockedReviewerHook({
    subagent_type: 'security-reviewer',
    description: 'Review command_destructive',
    prompt: 'Inspect parser',
  });
  assertBlockedReviewerHook({
    subagent_type: 'security-reviewer',
    description: 'Review pre-bash-dispatch',
    prompt: 'Check pretool-git-gate',
  });
});

test('blocks security-reviewer on Task tool when targeting dhpk guards', () => {
  assertBlockedReviewerHook({
    subagent_type: 'security-reviewer',
    description: 'Review credential_policy',
    prompt: 'Look for bypasses',
  }, 'Task');
});

test('allows security-reviewer on non-guard paths', () => {
  assertAllowedReviewerHook({
    subagent_type: 'security-reviewer',
    description: 'Security review of web handler',
    prompt: 'Review scripts/maintainer/delivery-gate.js for injection',
  });
});

test('allows code-reviewer and Guard Review calls even on guard paths', () => {
  assertAllowedReviewerHook({
    subagent_type: 'code-reviewer',
    description: 'Guard Review of scripts/hooks/_lib/command_git_gate.py',
    prompt: 'Check regressions vs base and false blocks only.',
  });
  assertAllowedReviewerHook({
    subagent_type: 'dhpk:code-reviewer',
    description: 'Review command_destructive',
    prompt: 'Check Guard Review invariants.',
  });
});

test('fails open on malformed JSON', () => {
  const res = spawnSync(process.execPath, [REVIEWER_HOOK_HOOK], { input: '{not valid json', encoding: 'utf8' });
  assert.strictEqual(res.status, 0);
});

run('session-hooks');
