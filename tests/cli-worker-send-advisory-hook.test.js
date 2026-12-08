'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const HOOK = path.join(__dirname, '..', '.claude', 'hooks', 'cli-worker-send-advisory.js');

function runHookInput(input) {
  return spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8' });
}

function runHook(command, { event = 'PreToolUse', stdout } = {}) {
  const payload = { hook_event_name: event, tool_name: 'Bash', tool_input: { command } };
  if (stdout !== undefined) payload.tool_response = { stdout };
  const input = JSON.stringify(payload);
  return runHookInput(input);
}

function assertSilent(command) {
  const result = runHook(command);
  assert.strictEqual(result.status, 0, `expected exit 0 for: ${command}\n${result.stderr}`);
  assert.strictEqual(result.stdout, '', `expected no stdout for: ${command}`);
  assert.strictEqual(result.stderr, '', `expected no stderr for: ${command}`);
}

test('testHook_leadingOrcaWorkerSend_emitsModelVisibleRedispatchAdvisory', () => {
  const result = runHook('  orca orchestration send --from term --task-id task-1');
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
  const result = runHook('/usr/local/bin/orca orchestration check --terminal term', {
    event: 'PostToolUse',
    stdout: 'worker_done from /worker/task-1: succeeded\nfindings available',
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

test('testHook_checkWithoutWorkerCompletionAndUnrelatedCommand_areSilent', () => {
  for (const [command, stdout] of [
    ['orca orchestration check --terminal term', 'No new messages.'],
    ['git status', 'worker_done from /worker/task-1: succeeded'],
  ]) {
    const result = runHook(command, { event: 'PostToolUse', stdout });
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
  const result = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' });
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

run('cli-worker-send-advisory-hook');
