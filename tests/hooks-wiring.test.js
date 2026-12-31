'use strict';

// Every shell script referenced from hooks/hooks.json must exist and be
// executable — a missing or non-executable hook script fails silently at
// runtime, which is exactly the class of breakage this test guards.

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { ROLES, matcherText } = require('../scripts/lib/cli-registry');

const ROOT = path.join(__dirname, '..');
const raw = fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8');

// Collect ${CLAUDE_PLUGIN_ROOT}-relative .sh references from the hook commands.
const refs = [...raw.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"']+?\.sh)/g)].map((m) => m[1]);

test('hooks.json is valid JSON with a hooks key', () => {
  const parsed = JSON.parse(raw);
  assert.ok(parsed.hooks, 'missing hooks key');
});

test('hooks.json references at least one script', () => {
  assert.ok(refs.length > 0, 'no ${CLAUDE_PLUGIN_ROOT}/...sh references found');
});

test('every referenced hook script exists', () => {
  for (const ref of refs) {
    assert.ok(fs.existsSync(path.join(ROOT, ref)), `missing hook script: ${ref}`);
  }
});

test('every referenced hook script is executable', () => {
  for (const ref of refs) {
    const fp = path.join(ROOT, ref);
    if (!fs.existsSync(fp)) continue; // existence covered above
    const mode = fs.statSync(fp).mode;
    assert.ok(mode & 0o111, `not executable: ${ref}`);
  }
});

test('default lifecycle wiring includes native validation events and deterministic gates', () => {
  const parsed = JSON.parse(raw);
  assert.deepStrictEqual(Object.keys(parsed.hooks).sort(), [
    'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionEnd', 'SessionStart', 'SubagentStart', 'SubagentStop',
  ]);
  assert.strictEqual(parsed.hooks.PreToolUse.length, 3, 'only the Agent model floor, edit, and Bash gates are default PreToolUse hooks');
  const agent = parsed.hooks.PreToolUse.find((entry) => entry.matcher === 'Agent|Task');
  assert.deepStrictEqual(agent && agent.hooks, [{
    type: 'command',
    command: 'bash',
    args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/pretool-agent-model-floor.sh'],
    timeout: 5,
    onFailure: 'block',
  }]);
  assert.strictEqual(parsed.hooks.SubagentStop.length, 2, 'cleanup and log, then the CLI receipt gate');
  assert.deepStrictEqual(parsed.hooks.SessionEnd, [{
    hooks: [{
      type: 'command',
      command: 'node',
      args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/context-reset-advisory.js', '--cleanup'],
      timeout: 5,
    }],
  }]);
});

test('PostToolUse wires context reset advice and validation diagnostics', () => {
  const parsed = JSON.parse(raw);
  assert.deepStrictEqual(parsed.hooks.PostToolUse, [
    {
      hooks: [{
        type: 'command',
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/context-reset-advisory.js'],
        timeout: 5,
      }],
    },
    {
      matcher: 'Bash',
      hooks: [{
        type: 'command',
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/validation-diagnostics.js'],
      }],
    },
  ]);
  assert.deepStrictEqual(parsed.hooks.PostToolUseFailure, [{
    matcher: 'Bash',
    hooks: [{
      type: 'command',
      command: 'node',
      args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/validation-diagnostics.js'],
    }],
  }]);
});

test('Edit|Write|MultiEdit wires the protected-path guard and the diagnostics gate', () => {
  const parsed = JSON.parse(raw);
  const edit = parsed.hooks.PreToolUse.find((entry) => entry.matcher === 'Edit|Write|MultiEdit');
  assert.ok(edit, 'missing edit PreToolUse entry');
  assert.deepStrictEqual(edit.hooks, [{
    type: 'command',
    command: 'bash',
    args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/pre-edit-guard.sh'],
    timeout: 5,
    onFailure: 'block',
  }, {
    type: 'command',
    command: 'node',
    args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/validation-diagnostics.js'],
    timeout: 5,
    onFailure: 'block',
  }, {
    // The write check of the CLI roles (#2758). Its own error never blocks.
    type: 'command',
    command: 'node',
    args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/cli-receipt-gate.js'],
    timeout: 5,
  }]);
});

test('Bash safety and all SubagentStop handlers are wired', () => {
  const parsed = JSON.parse(raw);
  const bash = parsed.hooks.PreToolUse.find((entry) => entry.matcher === 'Bash');
  assert.ok(bash, 'missing Bash PreToolUse entry');
  assert.deepStrictEqual(bash.hooks, [{
    type: 'command',
    command: 'bash',
    args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/pre-bash-dispatch.sh'],
    timeout: 1800,
    onFailure: 'block',
  }]);
  assert.deepStrictEqual(parsed.hooks.SubagentStop[0], {
    hooks: [{
      type: 'command',
      command: 'bash',
      args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/subagent-stop-verify.sh'],
    }, {
      type: 'command',
      command: 'node',
      args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/validation-diagnostics.js'],
    }],
  });
});

test('the CLI receipt gate is registered at start and stop for the four CLI roles only', () => {
  const parsed = JSON.parse(raw);
  const gate = [{
    type: 'command',
    command: 'node',
    args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/cli-receipt-gate.js'],
    timeout: 10,
  }];
  const entries = Object.entries(parsed.hooks).flatMap(([event, list]) => list
    .filter((entry) => entry.hooks.some((hook) => (hook.args || []).join(' ').includes('cli-receipt-gate.js')))
    .map((entry) => ({ event, ...entry })))
    // The write check is in the edit group, which the test above pins.
    .filter((entry) => entry.event !== 'PreToolUse');
  assert.deepStrictEqual(entries.map((entry) => entry.event).sort(), ['SubagentStart', 'SubagentStop']);
  const roles = Object.keys(ROLES);
  for (const entry of entries) {
    assert.deepStrictEqual(entry.hooks, gate);
    assert.strictEqual(entry.matcher, matcherText(roles));
    const matcher = new RegExp(entry.matcher);
    for (const role of roles) assert.ok(matcher.test(role) && matcher.test(`dhpk:${role}`), role);
    for (const other of ['fast-worker', 'dhpk:architect', 'codex-worker-x', 'x:agy-worker', '']) {
      assert.ok(!matcher.test(other), other);
    }
  }
});

test('SessionStart wires only module activation', () => {
  const parsed = JSON.parse(raw);
  assert.deepStrictEqual(parsed.hooks.SessionStart, [{
    hooks: [{
      type: 'command',
      command: 'bash',
      args: ['${CLAUDE_PLUGIN_ROOT}/scripts/hooks/session-start.sh'],
      timeout: 20,
    }],
  }]);
});

// Consolidated source suite: default-hook-events.
{

  const fs = require('node:fs');
  const path = require('node:path');
  const { test, assert } = require('./_lib/tinytest');

  const ROOT = path.join(__dirname, '..');

  test('default hook event manifest matches hooks.json and declares optional events', () => {
    const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
    const defaults = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'default-events.json'), 'utf8'));
    const explicitlyRegisteredOptional = Object.keys(hooks.hooks).filter((event) => !defaults.events.includes(event));
    assert.deepStrictEqual(explicitlyRegisteredOptional, ['SessionEnd']);
    assert.deepStrictEqual(defaults.events.slice().sort(), Object.keys(hooks.hooks)
      .filter((event) => !explicitlyRegisteredOptional.includes(event)).sort());
    assert.ok(defaults.optionalEvents.includes('SessionEnd'));
    assert.deepStrictEqual(defaults.events.slice().sort(), [
      'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionStart', 'SubagentStart', 'SubagentStop',
    ]);
    assert.ok(defaults.optionalEvents.includes('UserPromptSubmit'));
  });
}

// Every script that hooks.json wires is named, with its event, by the hook guides.
const wired = Object.entries(JSON.parse(raw).hooks).flatMap(([event, entries]) => entries
  .flatMap((entry) => entry.hooks)
  .flatMap((hook) => [hook.command, ...(hook.args || [])].join(' ').match(/[\w.-]+\.(?:sh|js|py)\b/g) || [])
  .map((script) => ({ event, script })));

const readDoc = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

test('the wired script list is read from command and args', () => {
  assert.ok(wired.some(({ event, script }) => event === 'SessionEnd' && script === 'context-reset-advisory.js'));
  assert.ok(wired.every(({ script }) => !script.includes('/')));
});

// The (event, script) pairs that a document states. A guide has one table row
// per pair; a README has one Hooks row where each event name opens its group.
const guidePairs = (text) => text.split('\n')
  .map((line) => line.match(/^\| `(\w+)[^`]*`[^|]*\| `([^`]+)` \|/))
  .filter(Boolean)
  .map(([, event, script]) => `${event} ${script}`);

const readmePairs = (text) => {
  const row = text.split('\n').find((line) => line.startsWith('| Hooks |')) || '';
  // The whole word is one part, so PostToolUseFailure never counts as PostToolUse.
  const events = [...new Set(wired.map(({ event }) => event))];
  const parts = row.split(new RegExp(`\\b(${events.join('|')})\\b`));
  return parts.flatMap((part, index) => (index % 2 === 0 ? []
    : [...parts[index + 1].matchAll(/`([^`]+)`/g)].map(([, script]) => `${part} ${script}`)));
};

const documents = [
  ['docs/hook-extension.md', guidePairs],
  ['docs/hook-extension.zh-TW.md', guidePairs],
  ['README.md', readmePairs],
  ['README.zh-TW.md', readmePairs],
];

for (const [name, pairsOf] of documents) {
  test(`${name} names every wired script under its event`, () => {
    const stated = new Set(pairsOf(readDoc(name)));
    const missing = wired.map(({ event, script }) => `${event} ${script}`).filter((pair) => !stated.has(pair));
    assert.deepStrictEqual(missing, []);
  });
}

for (const guide of ['docs/hook-extension.md', 'docs/hook-extension.zh-TW.md']) {
  test(`${guide} names each wired event that the manifest calls optional`, () => {
    const { optionalEvents } = JSON.parse(readDoc('hooks/default-events.json'));
    const intro = readDoc(guide).split('\n|')[0];
    const events = [...new Set(wired.map(({ event }) => event))];
    const unexplained = events.filter((event) => optionalEvents.includes(event) && !intro.includes(`\`${event}\``));
    assert.deepStrictEqual(unexplained, []);
  });
}


run('hooks-wiring');
