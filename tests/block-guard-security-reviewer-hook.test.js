'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const HOOK = path.join(__dirname, '..', '.claude', 'hooks', 'block-guard-security-reviewer.js');

function runHook(toolInput, toolName = 'Agent') {
  const input = JSON.stringify({ tool_name: toolName, tool_input: toolInput });
  return spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8' });
}

function assertBlocked(toolInput, toolName = 'Agent') {
  const res = runHook(toolInput, toolName);
  assert.strictEqual(res.status, 2, `expected exit 2 for ${JSON.stringify(toolInput)}\nstderr: ${res.stderr}`);
  assert.ok(/Guard Review/i.test(res.stderr), `stderr must redirect to Guard Review: ${res.stderr}`);
  assert.ok(/ADR[- ]?0037/i.test(res.stderr), `stderr must cite ADR 0037: ${res.stderr}`);
  return res;
}

function assertAllowed(toolInput, toolName = 'Agent') {
  const res = runHook(toolInput, toolName);
  assert.strictEqual(res.status, 0, `expected exit 0 for ${JSON.stringify(toolInput)}\nstderr: ${res.stderr}`);
  assert.strictEqual(res.stderr, '', 'allowed call must not write to stderr');
}

test('blocks security-reviewer on Agent when prompt or description targets dhpk guards', () => {
  assertBlocked({
    subagent_type: 'security-reviewer',
    description: 'Security review of scripts/hooks/_lib/command_git_gate.py',
    prompt: 'Review the diff.',
  });
  assertBlocked({
    subagent_type: 'dhpk:security-reviewer',
    description: 'Audit PR',
    prompt: 'Check modules/php-7.4/hooks/pre-commit-php-validation.sh for bypasses',
  });
  assertBlocked({
    subagent_type: 'security-reviewer',
    description: 'Review command_destructive',
    prompt: 'Inspect parser',
  });
  assertBlocked({
    subagent_type: 'security-reviewer',
    description: 'Review pre-bash-dispatch',
    prompt: 'Check pretool-git-gate',
  });
});

test('blocks security-reviewer on Task tool when targeting dhpk guards', () => {
  assertBlocked({
    subagent_type: 'security-reviewer',
    description: 'Review credential_policy',
    prompt: 'Look for bypasses',
  }, 'Task');
});

test('allows security-reviewer on non-guard paths', () => {
  assertAllowed({
    subagent_type: 'security-reviewer',
    description: 'Security review of web handler',
    prompt: 'Review scripts/maintainer/delivery-gate.js for injection',
  });
});

test('allows code-reviewer and Guard Review calls even on guard paths', () => {
  assertAllowed({
    subagent_type: 'code-reviewer',
    description: 'Guard Review of scripts/hooks/_lib/command_git_gate.py',
    prompt: 'Check regressions vs base and false blocks only.',
  });
  assertAllowed({
    subagent_type: 'dhpk:code-reviewer',
    description: 'Review command_destructive',
    prompt: 'Check Guard Review invariants.',
  });
});

test('fails open on malformed JSON', () => {
  const res = spawnSync(process.execPath, [HOOK], { input: '{not valid json', encoding: 'utf8' });
  assert.strictEqual(res.status, 0);
});

run('block-guard-security-reviewer-hook');
