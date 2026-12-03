'use strict';

// scripts/build/parity.js: what the old Claude package, Public Plugin, and stacks
// package carried must still be carried by dist/plugin and dist/stacks.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { compareParity, main, readDirectory, formatReport } = require('../scripts/build/parity');
const { KNOWN_GAPS } = require('../scripts/build/cursor-extension');

function tempDir() {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-parity-test-'));
}

function put(root, relative, text) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function hooksJson(prefix, bindings) {
  const hooks = {};
  for (const [event, matcher, script] of bindings) {
    hooks[event] = hooks[event] || [];
    hooks[event].push({
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: 'command', command: 'bash', args: [`\${CLAUDE_PLUGIN_ROOT}/${prefix}scripts/hooks/${script}`], timeout: 5 }],
    });
  }
  return JSON.stringify({ hooks });
}

function manifest(agents) {
  return JSON.stringify({ name: 'x', agents: agents.map((name) => `./agents/${name}.md`) });
}

// One old/new fixture family; each test removes or adds one thing.
function fixture(parent, { dropSkill = false, dropAgent = false, dropHook = false, dropStack = false, extra = false } = {}) {
  const dirs = {};
  for (const name of ['oldPackage', 'publicPlugin', 'oldStacks', 'newPlugin', 'newStacks']) dirs[name] = path.join(parent, name);

  put(dirs.oldPackage, 'skills/alpha/SKILL.md', 'a');
  put(dirs.oldPackage, 'skills/beta/SKILL.md', 'b');
  put(dirs.oldPackage, 'agents/planner.md', 'p');
  put(dirs.oldPackage, 'agents/INDEX.md', 'index');
  put(dirs.oldPackage, 'hooks/hooks.json', hooksJson('', [['PreToolUse', 'Bash', 'guard.sh'], ['SessionStart', '', 'start.sh']]));
  put(dirs.publicPlugin, 'skills/alpha/SKILL.md', 'a');
  put(dirs.oldStacks, 'skills/php/SKILL.md', 'p');
  put(dirs.oldStacks, 'modules/php-8.x/MODULE.md', 'm');
  put(dirs.oldStacks, '.claude-plugin/plugin.json', manifest(['polyfill-reviewer']));
  put(dirs.oldStacks, 'hooks/hooks.json', hooksJson('', [['SessionStart', '', 'stacks-start.sh']]));

  put(dirs.newPlugin, 'skills/alpha/SKILL.md', 'a');
  if (!dropSkill) put(dirs.newPlugin, 'skills/beta/SKILL.md', 'b');
  if (extra) put(dirs.newPlugin, 'skills/gamma/SKILL.md', 'g');
  if (!dropAgent) put(dirs.newPlugin, 'com.anthropic.claude-code/agents/planner.md', 'p');
  put(dirs.newPlugin, 'com.anthropic.claude-code/hooks.json', hooksJson('com.anthropic.claude-code/', [
    ['PreToolUse', 'Bash', 'guard.sh'],
    ...(dropHook ? [] : [['SessionStart', '', 'start.sh']]),
  ]));
  put(dirs.newStacks, 'skills/php/SKILL.md', 'p');
  if (!dropStack) put(dirs.newStacks, 'modules/php-8.x/MODULE.md', 'm');
  put(dirs.newStacks, '.claude-plugin/plugin.json', manifest(['polyfill-reviewer']));
  put(dirs.newStacks, 'hooks/hooks.json', hooksJson('', [['SessionStart', '', 'stacks-start.sh']]));
  return dirs;
}

function compare(dirs) {
  return compareParity(Object.fromEntries(Object.entries(dirs).map(([key, dir]) => [key, readDirectory(dir)])));
}

function byName(result, name) {
  return result.categories.find((category) => category.name === name);
}

test('parity: identical content reports nothing missing', () => {
  const parent = tempDir();
  try {
    const result = compare(fixture(parent));
    assert.strictEqual(result.ok, true);
    for (const category of result.categories) assert.deepStrictEqual(category.missing, [], category.name);
    assert.deepStrictEqual(byName(result, 'agents').added, []);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: a dropped skill, agent, hook binding, or stack module is MISSING', () => {
  for (const [option, category, expected] of [
    [{ dropSkill: true }, 'skills (claude package)', 'beta'],
    [{ dropAgent: true }, 'agents', 'planner'],
    [{ dropHook: true }, 'hooks', 'SessionStart  bash ${CLAUDE_PLUGIN_ROOT}/scripts/hooks/start.sh'],
    [{ dropStack: true }, 'stack modules', 'php-8.x'],
  ]) {
    const parent = tempDir();
    try {
      const result = compare(fixture(parent, option));
      assert.strictEqual(result.ok, false, category);
      assert.deepStrictEqual(byName(result, category).missing, [expected], category);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  }
});

test('parity: hook bindings match once the com.anthropic.claude-code/ prefix is removed', () => {
  const parent = tempDir();
  try {
    const hooks = byName(compare(fixture(parent)), 'hooks');
    assert.deepStrictEqual(hooks.missing, []);
    assert.deepStrictEqual(hooks.added, []);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: an addition is reported and does not fail', () => {
  const parent = tempDir();
  try {
    const result = compare(fixture(parent, { extra: true }));
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(byName(result, 'skills (claude package)').added, ['gamma']);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: bytecode caches written by hooks are ignored', () => {
  const parent = tempDir();
  try {
    const dirs = fixture(parent);
    put(dirs.newPlugin, 'com.anthropic.claude-code/scripts/hooks/_lib/__pycache__/x.cpython-312.pyc', 'pyc');
    put(dirs.newPlugin, 'com.anthropic.claude-code/scripts/hooks/_lib/y.pyo', 'pyo');
    const files = readDirectory(dirs.newPlugin);
    assert.deepStrictEqual([...files.keys()].filter((name) => /__pycache__|\.py[co]$/.test(name)), []);
    assert.strictEqual(compare(dirs).ok, true);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: the report lists added, missing, and the Cursor known gaps', () => {
  const parent = tempDir();
  try {
    const report = formatReport(compare(fixture(parent, { dropSkill: true, extra: true })));
    assert.ok(report.includes('missing: beta'));
    assert.ok(report.includes('added: gamma'));
    for (const gap of KNOWN_GAPS) assert.ok(report.includes(gap), `report names known gap ${gap}`);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: main exits 1 on a missing item and 0 otherwise, reading fixture directories', () => {
  const parent = tempDir();
  const silent = { log() {}, error() {} };
  const args = (dirs) => Object.entries({
    '--old-package': dirs.oldPackage, '--public-plugin': dirs.publicPlugin, '--old-stacks': dirs.oldStacks,
    '--new-plugin': dirs.newPlugin, '--new-stacks': dirs.newStacks,
  }).flat();
  try {
    assert.strictEqual(main(args(fixture(path.join(parent, 'ok'))), silent), 0);
    assert.strictEqual(main(args(fixture(path.join(parent, 'bad'), { dropSkill: true })), silent), 1);
    assert.strictEqual(main(['--bogus'], silent), 2);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('parity: an empty old package fails instead of passing vacuously', () => {
  const parent = tempDir();
  const messages = [];
  const capture = { log: (line) => messages.push(line), error: (line) => messages.push(line) };
  try {
    const dirs = fixture(parent);
    fs.rmSync(dirs.oldPackage, { recursive: true, force: true });
    fs.mkdirSync(dirs.oldPackage);
    const result = compare(dirs);
    assert.strictEqual(result.ok, false);
    assert.ok(result.unreadable.includes('skills (claude package)'));
    assert.ok(result.unreadable.includes('hooks'));
    const args = Object.entries({
      '--old-package': dirs.oldPackage, '--public-plugin': dirs.publicPlugin, '--old-stacks': dirs.oldStacks,
      '--new-plugin': dirs.newPlugin, '--new-stacks': dirs.newStacks,
    }).flat();
    assert.strictEqual(main(args, capture), 1);
    assert.ok(messages.join('\n').includes('no old content was read for'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

run('portable-core-parity');
