'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const HOOK = path.join(__dirname, '..', '.claude', 'hooks', 'cli-worker-send-advisory.js');

function runHookInput(input) {
  return spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8' });
}

function runHook(command, { event = 'PreToolUse', stdout, response, includeEvent = true } = {}) {
  const payload = { tool_name: 'Bash', tool_input: { command } };
  if (includeEvent) payload.hook_event_name = event;
  if (response !== undefined) payload.tool_response = response;
  else if (stdout !== undefined) payload.tool_response = { stdout };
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
  const stdout = [
    'msg_d66f8de410fc worker_done from term_692b17a8-dff7-4feb-8a26-6d1266162834',
    '  Implemented #1791 handoff help schema',
    '  payload: taskId=task_ffa93db747f8 dispatchId=ctx_397419539e4d outcome=succeeded',
  ].join('\n');
  const result = runHook('/usr/local/bin/orca orchestration check --terminal term', {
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
  const result = runHook('orca orchestration check --terminal term', {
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
    const result = runHook('orca orchestration check --terminal term', {
      event: 'PostToolUse',
      response,
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '');
    assert.strictEqual(result.stderr, '');
  }
});

test('testHook_sendWithoutHookEventName_emitsPreToolUseAdvisory', () => {
  const result = runHook('orca orchestration send --from term --task-id task-1', {
    includeEvent: false,
  });
  assert.strictEqual(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.strictEqual(output.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.ok(output.hookSpecificOutput.additionalContext.includes('UNKNOWN'));
});

test('testHook_sendOnPostToolUse_isSilentAndSucceeds', () => {
  const result = runHook('orca orchestration send --from term --task-id task-1', {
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
