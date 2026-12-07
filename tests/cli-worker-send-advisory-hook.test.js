'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const HOOK = path.join(__dirname, '..', '.claude', 'hooks', 'cli-worker-send-advisory.js');

function runHook(command) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  return spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8' });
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
  assert.ok(context.includes('size threshold'), context);
  assert.ok(context.includes('After the worker reports one completed round'), context);
  assert.ok(context.includes('new `cold` dispatch'), context);
  assert.ok(context.includes('same worktree'), context);
  assert.ok(context.includes('fix-spec'), context);
});

test('testHook_otherLeadingCommandsAndLaterMentions_areSilent', () => {
  assertSilent('orca terminal list');
  assertSilent('orca orchestration check');
  assertSilent('git status');
  assertSilent('echo "orca orchestration send"');
  assertSilent('git status && orca orchestration send --from term');
});

test('testHook_invalidJson_isSilentAndSucceeds', () => {
  const result = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' });
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
  assert.strictEqual(result.stderr, '');
});

run('cli-worker-send-advisory-hook');
