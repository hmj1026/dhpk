'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { test, run, assert } = require('./_lib/tinytest');
const { ROOT, hookPath, runHook } = require('./_lib/hookharness');

const HOOK = 'pretool-agent-model-floor.sh';
const FLOORED = ['fast-worker', 'qa-executor', 'smoke-tester'];
const ALLOWED = ['sonnet', 'opus', 'fable'];

function dispatch(input, options = {}) {
  return runHook(HOOK, {
    payload: { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: input },
    cwd: ROOT,
    ...options,
  });
}

function assertPasses(result) {
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, '');
  assert.strictEqual(result.stderr, '');
}

function assertBlocked(result, role, model) {
  assert.strictEqual(result.status, 2, `expected block, got ${result.status}: ${result.stderr}`);
  assert.ok(result.stderr.includes(role), result.stderr);
  assert.ok(result.stderr.includes(model), result.stderr);
  for (const allowed of ALLOWED) assert.ok(result.stderr.includes(allowed), result.stderr);
  assert.match(result.stderr, /omit/i);
}

for (const role of FLOORED) {
  test(`${role} with model haiku is blocked`, () => {
    assertBlocked(dispatch({ subagent_type: role, model: 'haiku' }), role, 'haiku');
  });

  test(`dhpk:${role} with model haiku is blocked`, () => {
    assertBlocked(dispatch({ subagent_type: `dhpk:${role}`, model: 'haiku' }), role, 'haiku');
  });

  test(`${role} with an unknown model string is blocked`, () => {
    assertBlocked(dispatch({ subagent_type: role, model: 'mystery-9' }), role, 'mystery-9');
  });

  for (const model of ALLOWED) {
    test(`${role} with model ${model} passes`, () => {
      assertPasses(dispatch({ subagent_type: role, model }));
    });
  }

  test(`${role} without a model passes`, () => {
    assertPasses(dispatch({ subagent_type: role }));
  });

  test(`${role} with an empty model passes`, () => {
    assertPasses(dispatch({ subagent_type: role, model: '' }));
  });
}

test('roles outside the floor pass with model haiku', () => {
  for (const role of ['Explore', 'doc-reviewer', 'dhpk:doc-reviewer', 'quick-worker']) {
    assertPasses(dispatch({ subagent_type: role, model: 'haiku' }));
  }
});

test('role comparison is literal: a different case or suffix is not floored', () => {
  assertPasses(dispatch({ subagent_type: 'Fast-Worker', model: 'haiku' }));
  assertPasses(dispatch({ subagent_type: 'fast-worker-2', model: 'haiku' }));
});

test('a payload without subagent_type passes', () => {
  assertPasses(dispatch({ model: 'haiku' }));
});

test('an empty payload and invalid JSON pass', () => {
  assertPasses(runHook(HOOK, { payload: '', cwd: ROOT }));
  assertPasses(runHook(HOOK, { payload: '{not json', cwd: ROOT }));
});

test('profile minimal passes a floored role with haiku', () => {
  assertPasses(dispatch({ subagent_type: 'qa-executor', model: 'haiku' }, { profile: 'minimal' }));
});

test('profile strict still blocks a floored role with haiku', () => {
  assertBlocked(dispatch({ subagent_type: 'smoke-tester', model: 'haiku' }, { profile: 'strict' }), 'smoke-tester', 'haiku');
});

test('one payload is handled well under the five-second hook timeout', () => {
  const started = performance.now();
  assertBlocked(dispatch({ subagent_type: 'fast-worker', model: 'haiku' }), 'fast-worker', 'haiku');
  assert.ok(performance.now() - started < 4000, 'hook exceeded its time bound');
});

// Parity: the guard's role list and the tier map's floor phrase must agree.
const PHRASE = 'do not pass `model: haiku`';

function guardRoles() {
  const source = fs.readFileSync(hookPath(HOOK), 'utf8');
  const match = source.match(/^FLOORED_ROLES="([^"]*)"$/m);
  assert.ok(match, 'the guard must declare FLOORED_ROLES="..." on one line');
  return match[1].split(/\s+/).filter(Boolean);
}

function floorRows() {
  const text = fs.readFileSync(path.join(ROOT, 'rules', 'model-economics.md'), 'utf8');
  return text.split('\n').filter((line) => line.startsWith('|') && line.includes(PHRASE));
}

test('every role in the guard is named in a tier map row carrying the floor phrase', () => {
  const rows = floorRows();
  assert.ok(rows.length > 0, 'no tier map row carries the floor phrase');
  const roles = guardRoles();
  assert.ok(roles.length > 0);
  for (const role of roles) {
    assert.ok(rows.some((row) => row.includes(`\`${role}\``)), `guard role ${role} is not named in a floor row of rules/model-economics.md`);
  }
});

test('every tier map row with the floor phrase names at least one guard role', () => {
  const roles = guardRoles();
  for (const row of floorRows()) {
    assert.ok(roles.some((role) => row.includes(`\`${role}\``)), `floor row names no guard role: ${row}`);
  }
});

test('the guard list matches the three floored roles named by the tier map', () => {
  assert.deepStrictEqual([...guardRoles()].sort(), [...FLOORED].sort());
});

run('pretool-agent-model-floor');
