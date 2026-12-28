'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { extractInvocationClass } = require('../scripts/ci/_lib/frontmatter');
const { compileSkillUsageCatalog, validateRuntimeIndex } = require('../scripts/lib/skill-usage');
const { createRouteResult, validateRouteResult } = require('../skills/flow-guide/scripts/route-result');

// --- validate invocation policy ---

// Behavioral guard for scripts/ci/validate-invocation-policy.js — covers the
// scenarios in openspec/changes/clarify-dhpk-skill-invocation-policy specs/
// skill-invocation-policy/spec.md: missing/unknown class, the dotted
// top-level substitute, user-invocable:false rejection, and command/skill
// pairing agreement.

const ROOT = path.join(__dirname, '..');

function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-invocation-policy-'));
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
  return tmp;
}

function writeSkill(tmp, name, content, base = 'skills') {
  const dir = path.join(tmp, base, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
}

function writeModuleSkill(tmp, moduleName, skillName, content) {
  const dir = path.join(tmp, 'modules', moduleName, 'skills', skillName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
}

function writeCommand(tmp, name, content) {
  const dir = path.join(tmp, 'commands');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
}

function runValidator(tmp) {
  const res = spawnSync('node', [path.join(tmp, 'scripts', 'ci', 'validate-invocation-policy.js')], {
    encoding: 'utf8',
  });
  return { status: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

const classified = (name, cls) =>
  `---\nname: ${name}\ndescription: a skill\nmetadata:\n  dhpk-invocation-class: ${cls}\n---\nbody\n`;

test('real repo passes invocation-policy validation', () => {
  const res = spawnSync('node', [path.join(ROOT, 'scripts', 'ci', 'validate-invocation-policy.js')], {
    encoding: 'utf8',
  });
  assert.strictEqual(res.status, 0, `expected real repo to pass, got:\n${res.stdout}${res.stderr}`);
});

test('a skill missing metadata.dhpk-invocation-class fails', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'unclassified', '---\nname: unclassified\ndescription: no class\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /missing metadata\.dhpk-invocation-class/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an optional-module skill missing its class fails just like a root skill', () => {
  const tmp = makeTempRepo();
  try {
    writeModuleSkill(tmp, 'some-module', 'module-skill', '---\nname: module-skill\ndescription: x\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /missing metadata\.dhpk-invocation-class/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unknown class value fails', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'weird', classified('weird', 'sometimes'));
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /unknown metadata\.dhpk-invocation-class value 'sometimes'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a dotted top-level key substitute fails with the entry path', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'dotted', '---\nname: dotted\ndescription: x\nmetadata.dhpk-invocation-class: explicit-only\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /dotted top-level 'metadata\.dhpk-invocation-class' key/);
    assert.match(out, /skills\/dotted\/SKILL\.md/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("'user-invocable: false' is rejected even for an implicit-eligible skill", () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'hidden', '---\nname: hidden\ndescription: x\nuser-invocable: false\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\nbody\n');
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /'user-invocable: false' is rejected/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unpaired command owns its own class', () => {
  const tmp = makeTempRepo();
  try {
    writeCommand(tmp, 'standalone.md', "---\ndescription: does a thing\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\nbody\n");
    const { status } = runValidator(tmp);
    assert.strictEqual(status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unpaired command missing its class fails', () => {
  const tmp = makeTempRepo();
  try {
    writeCommand(tmp, 'standalone.md', "---\ndescription: does a thing\n---\nbody\n");
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /unpaired command missing metadata\.dhpk-invocation-class/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a paired command that disagrees with its skill class fails', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'shared-name', classified('shared-name', 'explicit-only'));
    writeCommand(tmp, 'shared-name.md', "---\ndescription: does a thing\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\nbody\n");
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /paired command declares 'implicit-eligible' but its skill .* is 'explicit-only'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a paired command that declares an unknown class value on itself fails', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'shared-name', classified('shared-name', 'explicit-only'));
    writeCommand(tmp, 'shared-name.md', "---\ndescription: does a thing\nmetadata:\n  dhpk-invocation-class: sometimes\n---\nbody\n");
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /unknown metadata\.dhpk-invocation-class value 'sometimes'/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a paired command that inherits (declares nothing) passes', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'shared-name', classified('shared-name', 'explicit-only'));
    writeCommand(tmp, 'shared-name.md', '---\ndescription: does a thing\n---\nbody\n');
    const { status } = runValidator(tmp);
    assert.strictEqual(status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Core contract: missing/unknown class, dotted substitute,
// user-invocable:false, unpaired/paired command agreement, and the canonical
// flow-drive package's explicit-only model-invocation boundary.

test('canonical flow-drive skill is present, explicit-only, and model-invocation disabled', () => {
  const skillPath = path.join(ROOT, 'skills', 'flow-drive', 'SKILL.md');
  assert.ok(fs.existsSync(skillPath), 'skills/flow-drive/SKILL.md must exist');
  const body = fs.readFileSync(skillPath, 'utf8');
  assert.match(body, /disable-model-invocation:\s*true/);
  assert.match(body, /dhpk-invocation-class:\s*explicit-only/);
});

test('a well-formed explicit-only and implicit-eligible skill both pass', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'a', classified('a', 'explicit-only'));
    writeSkill(tmp, 'b', classified('b', 'implicit-eligible'));
    const { status } = runValidator(tmp);
    assert.strictEqual(status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a Codex MCP skill grant is rejected after MCP retirement', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'new-mcp', "---\nname: dhpk-new-mcp\ndescription: new\nallowed-tools: 'Read, mcp__codex__codex'\nmetadata:\n  dhpk-invocation-class: explicit-only\n---\nbody\n");
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /mcp__codex__\* grants are retired and forbidden/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a Codex MCP command grant is rejected after MCP retirement', () => {
  const tmp = makeTempRepo();
  try {
    writeCommand(tmp, 'new-mcp.md', "---\ndescription: new command\nallowed-tools: 'Read, mcp__codex__codex'\nmetadata:\n  dhpk-invocation-class: explicit-only\n---\nbody\n");
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /mcp__codex__\* grants are retired and forbidden/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a non-MCP Codex command is governed by its declared invocation class', () => {
  const tmp = makeTempRepo();
  writeCommand(tmp, 'codex-security.md', "---\ndescription: frozen forwarding alias\nmetadata:\n  dhpk-invocation-class: explicit-only\n---\nbody\n");
  const commandPath = path.join(tmp, 'commands', 'codex-security.md');
  try {
    const original = fs.readFileSync(commandPath, 'utf8');
    fs.writeFileSync(commandPath, original.replace(
      'dhpk-invocation-class: explicit-only',
      'dhpk-invocation-class: implicit-eligible',
    ));
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 0, out);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a formerly frozen Codex MCP skill is rejected regardless of invocation class', () => {
  const tmp = makeTempRepo();
  try {
    writeSkill(tmp, 'dhpk-codex-architect', "---\nname: dhpk-codex-architect\ndescription: architecture\nallowed-tools: 'mcp__codex__codex'\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\nbody\n");
    const { status, out } = runValidator(tmp);
    assert.strictEqual(status, 1);
    assert.match(out, /mcp__codex__\* grants are retired and forbidden/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- resolve invocation class ---

// Coverage for scripts/lib/resolve-invocation-class.js. The helper is a
// fail-closed boundary for shell hooks, so assertions exercise the exported
// resolver directly (including agent dispatch targets) while hook tests cover
// the CLI boundary.

const SCRIPT = path.join(ROOT, 'scripts', 'lib', 'resolve-invocation-class.js');
const { resolveInvocationClass } = require(SCRIPT);

function makeResolverFixture() {
  const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-invocation-class-'));
  for (const dir of ['agents', 'codex/agents', 'commands', 'skills']) {
    fs.mkdirSync(path.join(pluginRoot, dir), { recursive: true });
  }
  fs.mkdirSync(path.join(pluginRoot, 'skills', 'valid'), { recursive: true });
  fs.writeFileSync(
    path.join(pluginRoot, 'commands', 'valid.md'),
    '---\nmetadata:\n  dhpk-invocation-class: explicit-only\n---\n',
  );
  fs.writeFileSync(
    path.join(pluginRoot, 'skills', 'valid', 'SKILL.md'),
    '---\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\n',
  );
  fs.writeFileSync(path.join(pluginRoot, 'agents', 'valid-agent.md'), 'name: valid-agent\n');
  return pluginRoot;
}

test('resolves a explicit-only skill from a namespaced route target', () => {
  assert.strictEqual(resolveInvocationClass(ROOT, 'dhpk:git-smart-commit'), 'explicit-only');
});

test('resolves an implicit-eligible skill from a namespaced route target', () => {
  assert.strictEqual(resolveInvocationClass(ROOT, 'dhpk:change-verdict'), 'implicit-eligible');
});

test('recognizes an existing agent route without treating it as a Skill-tool invocation class', () => {
  assert.strictEqual(resolveInvocationClass(ROOT, 'agent:e2e-runner'), 'agent');
});

test('agent routes fail closed when the name or source is unknown', () => {
  for (const target of ['agent:missing-role', 'agent:../e2e-runner', 'agent:']) {
    assert.strictEqual(resolveInvocationClass(ROOT, target), null, `${target}: expected null class`);
  }
});

test('missing or malformed targets fail closed with no class output', () => {
  for (const target of ['dhpk:deploy-prod', 'dhpk:../commands', '']) {
    assert.strictEqual(resolveInvocationClass(ROOT, target), null, `${target}: expected null class`);
  }
});

test('rejects out-of-root symlink escapes and directory targets for agent and dhpk routes', () => {
  const pluginRoot = makeResolverFixture();
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-invocation-class-outside-'));
  try {
    const outsideFile = path.join(outsideRoot, 'escaped.md');
    fs.writeFileSync(outsideFile, '---\nmetadata:\n  dhpk-invocation-class: explicit-only\n---\n');
    fs.symlinkSync(outsideFile, path.join(pluginRoot, 'agents', 'escaped.md'));
    fs.mkdirSync(path.join(pluginRoot, 'skills', 'escaped'), { recursive: true });
    fs.symlinkSync(outsideFile, path.join(pluginRoot, 'skills', 'escaped', 'SKILL.md'));
    fs.mkdirSync(path.join(pluginRoot, 'agents', 'directory.md'));
    fs.mkdirSync(path.join(pluginRoot, 'commands', 'directory.md'));

    assert.strictEqual(resolveInvocationClass(pluginRoot, 'agent:escaped'), null);
    assert.strictEqual(resolveInvocationClass(pluginRoot, 'dhpk:escaped'), null);
    assert.strictEqual(resolveInvocationClass(pluginRoot, 'agent:directory'), null);
    assert.strictEqual(resolveInvocationClass(pluginRoot, 'dhpk:directory'), null);
  } finally {
    fs.rmSync(pluginRoot, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('accepts canonical in-root symlinks and a symlinked plugin root', () => {
  const pluginRoot = makeResolverFixture();
  const rootAlias = `${pluginRoot}-alias`;
  try {
    fs.symlinkSync('valid-agent.md', path.join(pluginRoot, 'agents', 'linked-agent.md'));
    fs.symlinkSync('valid', path.join(pluginRoot, 'skills', 'linked'));
    fs.symlinkSync(pluginRoot, rootAlias);

    assert.strictEqual(resolveInvocationClass(rootAlias, 'agent:linked-agent'), 'agent');
    assert.strictEqual(resolveInvocationClass(rootAlias, 'dhpk:linked'), 'implicit-eligible');
  } finally {
    fs.rmSync(rootAlias, { recursive: true, force: true });
    fs.rmSync(pluginRoot, { recursive: true, force: true });
  }
});

test('CLI answers from its own package even when CLAUDE_PLUGIN_ROOT names a foreign tree', () => {
  const foreign = makeResolverFixture();
  try {
    fs.mkdirSync(path.join(foreign, 'skills', 'change-verdict'), { recursive: true });
    fs.writeFileSync(
      path.join(foreign, 'skills', 'change-verdict', 'SKILL.md'),
      '---\nmetadata:\n  dhpk-invocation-class: explicit-only\n---\n',
    );
    for (const value of [foreign, '', path.join(foreign, 'missing')]) {
      const res = spawnSync(process.execPath, [SCRIPT, 'dhpk:change-verdict'], {
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: value },
      });
      assert.strictEqual(res.status, 0, `env=${value}: ${res.stderr}`);
      assert.strictEqual(res.stdout.trim(), 'implicit-eligible', `env=${value}`);
    }
  } finally {
    fs.rmSync(foreign, { recursive: true, force: true });
  }
});

// --- invocation precedence ---

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Resolve a bare skill/command name (as referenced by route-table.json) to its
// declared metadata.dhpk-invocation-class. Root-level only — matches the scope
// of both routing surfaces under test.
function resolveInvocationClassInvocationPrecedence(name) {
  const skillFile = path.join(ROOT, 'skills', name, 'SKILL.md');
  const cmdFile = path.join(ROOT, 'commands', `${name}.md`);
  const file = fs.existsSync(skillFile) ? skillFile : fs.existsSync(cmdFile) ? cmdFile : null;
  if (!file) return null;
  const metadata = extractInvocationClass(fs.readFileSync(file, 'utf8'));
  return metadata.present && !metadata.unknownValue ? metadata.value : null;
}

function resolveAgentRoute(kind, id) {
  if (kind !== 'agent') return null;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(id || ''))) return null;
  const file = path.join(ROOT, 'agents', id + '.md');
  return fs.existsSync(file) ? id : null;
}

test('every skill-local route-table.json target resolves to an invocation class or known agent route', () => {
  const routeTable = JSON.parse(read('skills/flow-guide/references/route-table.json'));
  for (const rule of routeTable.rules) {
    const kind = rule.target && rule.target.kind;
    const id = rule.target && rule.target.id;
    const agent = resolveAgentRoute(kind, id);
    if (agent) {
      assert.strictEqual(agent, 'e2e-runner', `route-table agent target '${id}' must be the Playwright e2e-runner role`);
      continue;
    }
    const cls = resolveInvocationClassInvocationPrecedence(id);
    assert.ok(cls, `route-table rule [${rule.label}] target '${kind}:${id}' did not resolve to a skill or command`);
    assert.ok(cls === 'explicit-only' || cls === 'implicit-eligible',
      `route-table rule [${rule.label}] target '${kind}:${id}' has unknown invocation class '${cls}'`);
  }
});

test('real route-table explicit-only targets retain their canonical classes', () => {
  const routeTable = JSON.parse(read('skills/flow-guide/references/route-table.json'));
  const explicitTargets = new Set(['release-creator', 'git-smart-commit']);
  const implicitTargets = new Set(['change-verdict', 'create-pr']);
  for (const target of explicitTargets) {
    assert.ok(routeTable.rules.some((rule) => rule.target && rule.target.id === target), `route table must contain ${target}`);
    assert.strictEqual(resolveInvocationClassInvocationPrecedence(target), 'explicit-only', `${target} must remain explicit-only`);
  }
  const pendingReview = routeTable.rules.find((rule) => rule.label === 'manual code review');
  assert.deepStrictEqual(pendingReview.target, { kind: 'skill', id: 'change-verdict', skillAction: 'pending' });
  for (const target of implicitTargets) {
    assert.ok(routeTable.rules.some((rule) => rule.target && rule.target.id === target), `route table must contain ${target}`);
    assert.strictEqual(resolveInvocationClassInvocationPrecedence(target), 'implicit-eligible', `${target} must remain implicit-eligible`);
  }
});

test('default route table does not target frozen Codex-MCP candidates', () => {
  const routeTable = JSON.parse(read('skills/flow-guide/references/route-table.json'));
  const frozen = new Set([
    'dhpk-codex-architect', 'dhpk-codex-implement', 'dhpk-change-review',
    'dhpk-doc-review', 'dhpk-test-review', 'dhpk-codebase-exploration',
    'feature-verify', 'issue-analyze', 'dhpk-feasibility-study',
    'codex-review', 'codex-review-branch', 'codex-review-doc',
    'codex-review-fast', 'codex-security', 'codex-test-gen',
    'codex-test-review', 'review-spec',
  ]);
  const violations = routeTable.rules
    .map((rule) => rule.target && rule.target.id)
    .filter((id) => frozen.has(id));
  assert.deepStrictEqual(violations, [], `default route table targets frozen MCP entries: ${violations.join(', ')}`);
});

test('flow-guide route table keeps typed targets', () => {
  const tablePath = path.join(ROOT, 'skills', 'flow-guide', 'references', 'route-table.json');
  if (!fs.existsSync(tablePath)) return;
  const table = JSON.parse(fs.readFileSync(tablePath, 'utf8'));
  assert.strictEqual(table.schema, 'dhpk.route-table.v2');
  for (const rule of table.rules) {
    assert.ok(rule.target && typeof rule.target === 'object', `${rule.label} must declare target`);
    assert.ok(['skill', 'command', 'agent'].includes(rule.target.kind), `${rule.label} kind`);
    assert.match(rule.target.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  }
});

test('flow-guide route table targets retain canonical invocation classes', () => {
  const routeTable = JSON.parse(read('skills/flow-guide/references/route-table.json'));
  let checked = 0;
  for (const rule of routeTable.rules) {
    const kind = rule.target && rule.target.kind;
    const id = rule.target && rule.target.id;
    if (kind === 'agent') continue;
    const cls = resolveInvocationClassInvocationPrecedence(id);
    assert.ok(cls, `route-table target '${id}' did not resolve to a skill or command`);
    assert.ok(cls === 'explicit-only' || cls === 'implicit-eligible',
      `route-table target '${id}' has unknown invocation class '${cls}'`);
    checked += 1;
  }
  assert.ok(checked >= 10, `expected to check at least 10 route-table entries, checked ${checked}`);
});

// --- skill action routing ---

function runtimeIndex({ actions = true } = {}) {
  return {
    targets: {
      'change-verdict': {
        id: 'change-verdict',
        publicName: 'change-verdict',
        invocationClass: 'implicit-eligible',
        command: '$change-verdict <target>',
        codexInvokable: true,
        ...(actions ? { actions: { pending: '$change-verdict pending [--files=<paths>]' } } : {}),
      },
    },
    aliases: {},
  };
}

function table(target = { kind: 'skill', id: 'change-verdict', skillAction: 'pending' }) {
  return {
    schema: 'dhpk.route-table.v2',
    rules: [{ pattern: 'review', label: 'manual code review', target }],
  };
}

function route(overrides = {}) {
  return createRouteResult({
    argv: ['review', 'the', 'diff'],
    routeTable: table(),
    runtimeIndex: runtimeIndex(),
    ...overrides,
  });
}

function catalog(actions = [{
  id: 'pending',
  summary: 'Review pending changes',
  syntax: '$change-verdict pending [--files=<paths>]',
  input_kind: 'none',
  effect_authority: 'read-only',
}]) {
  return compileSkillUsageCatalog({ inventory: { skills: [{
    id: 'change-verdict',
    name: 'change-verdict',
    invocation_class: 'implicit-eligible',
    surfaces: ['codex-native'],
    usage: {
      display_name: 'Change Verdict',
      summary: 'Summarize evidence for a scoped code review.',
      syntax: '$change-verdict <target>',
      input_kind: 'free-text',
      invocation_class: 'implicit-eligible',
      effect_authority: 'read-only',
      inputs: [{ id: 'target', syntax: '<target>', value_kind: 'string', required: true, summary: 'Select review target' }],
      actions,
      options: [],
      examples: [{ prompt: '$change-verdict pending', summary: 'Review current pending changes' }],
    },
  }] } });
}

test('the public catalog compiler projects only canonical action syntax for routing', () => {
  const index = catalog().runtimeIndex;
  assert.deepStrictEqual(index.targets['change-verdict'].actions, {
    pending: '$change-verdict pending [--files=<paths>]',
  });
  assert.ok(Object.isFrozen(index.targets['change-verdict'].actions));
  const result = route({ runtimeIndex: index });
  assert.strictEqual(result.target.command, '$change-verdict pending [--files=<paths>]');
  assert.strictEqual(result.target.skillAction, 'pending');
  assert.ok(!Object.prototype.hasOwnProperty.call(result.target, 'effect_authority'));
});

test('catalog entries without actions retain the original runtime descriptor and parent command', () => {
  const index = catalog([]).runtimeIndex;
  assert.ok(!Object.prototype.hasOwnProperty.call(index.targets['change-verdict'], 'actions'));
  assert.deepStrictEqual(index.targets['change-verdict'], {
    id: 'change-verdict',
    publicName: 'change-verdict',
    invocationClass: 'implicit-eligible',
    command: '$change-verdict <target>',
    codexInvokable: true,
  });
});

test('a selected skill action returns its complete canonical invocation', () => {
  const result = route();
  assert.deepStrictEqual(result.target, {
    id: 'change-verdict',
    publicName: 'change-verdict',
    invocationClass: 'implicit-eligible',
    command: '$change-verdict pending [--files=<paths>]',
    skillAction: 'pending',
  });
  assert.strictEqual(result.disposition, 'advice');
  assert.ok(Object.isFrozen(result.target));
});

test('selected action invocation is identical across supported providers', () => {
  for (const host of ['claude', 'codex', 'cursor', 'agy']) {
    const result = route({ host });
    assert.strictEqual(result.host, host);
    assert.strictEqual(result.target.command, '$change-verdict pending [--files=<paths>]', host);
    assert.strictEqual(result.target.invocationClass, 'implicit-eligible', host);
  }
});

test('selecting an action preserves explicit-only invocation authority', () => {
  const index = runtimeIndex();
  index.targets['change-verdict'].invocationClass = 'explicit-only';
  const result = route({
    argv: ['--go', 'review', 'diff'],
    runtimeIndex: index,
    observed: { published: ['change-verdict'], discovered: ['change-verdict'] },
  });
  assert.strictEqual(result.target.command, '$change-verdict pending [--files=<paths>]');
  assert.strictEqual(result.target.invocationClass, 'explicit-only');
  assert.strictEqual(result.disposition, 'explicit-required');
});

test('an absent selector preserves the complete parent command and target shape', () => {
  const result = route({ routeTable: table({ kind: 'skill', id: 'change-verdict' }) });
  assert.deepStrictEqual(result.target, {
    id: 'change-verdict',
    publicName: 'change-verdict',
    invocationClass: 'implicit-eligible',
    command: '$change-verdict <target>',
  });
  assert.strictEqual(validateRouteResult(result), true);
});

test('unknown or malformed selectors stop the matched route before a valid fallback', () => {
  for (const skillAction of ['missing', '', 'pending extra', 'pending;echo unsafe', 1, null, ['pending']]) {
    const routeTable = table({ kind: 'skill', id: 'change-verdict', skillAction });
    routeTable.rules.push({ pattern: 'review', label: 'fallback', target: { kind: 'skill', id: 'change-verdict' } });
    const result = route({ argv: ['--go', 'review', 'diff'], routeTable });
    assert.strictEqual(result.target, null, JSON.stringify(skillAction));
    assert.strictEqual(result.disposition, 'unavailable', JSON.stringify(skillAction));
    assert.strictEqual(result.availability, 'unavailable');
    assert.ok(result.diagnostics.some((message) => /action|selector/i.test(message)));
    assert.doesNotMatch(result.nextAction, /\$change-verdict/);
  }
});

test('an action requires normalized action metadata even when parent syntax mentions it', () => {
  const index = runtimeIndex({ actions: false });
  index.targets['change-verdict'].command = '$change-verdict pending [--files=<paths>]';
  const result = route({ argv: ['--go', 'review', 'diff'], runtimeIndex: index });
  assert.strictEqual(result.target, null);
  assert.strictEqual(result.disposition, 'unavailable');
  assert.strictEqual(result.availability, 'unavailable');
  assert.ok(result.diagnostics.some((message) => /action|selector/i.test(message)));
  assert.doesNotMatch(result.nextAction, /\$change-verdict/);
});

test('command and agent route kinds cannot select a skill action', () => {
  for (const kind of ['command', 'agent']) {
    const result = route({
      argv: ['--go', 'review', 'diff'],
      routeTable: table({ kind, id: 'change-verdict', skillAction: 'pending' }),
    });
    assert.strictEqual(result.target, null, kind);
    assert.strictEqual(result.disposition, 'unavailable', kind);
    assert.strictEqual(result.availability, 'unavailable');
    assert.ok(result.diagnostics.some((message) => /action|selector/i.test(message)));
    assert.doesNotMatch(result.nextAction, /\$change-verdict/);
  }
});

test('runtime index validation accepts the closed optional action syntax map', () => {
  const result = validateRuntimeIndex(runtimeIndex());
  assert.strictEqual(result.ok, true, result.errors.join('\n'));
});

test('runtime index validation rejects malformed action maps and entries', () => {
  for (const actions of [null, [], 'pending', { pending: 7 }, { pending: '' }, { 'pending extra': '$change-verdict pending' }]) {
    const index = runtimeIndex();
    index.targets['change-verdict'].actions = actions;
    assert.strictEqual(validateRuntimeIndex(index).ok, false, JSON.stringify(actions));
  }
});

test('selected action metadata survives serialization and public result validation', () => {
  const result = JSON.parse(JSON.stringify(route()));
  assert.strictEqual(result.target.skillAction, 'pending');
  assert.strictEqual(result.target.command, '$change-verdict pending [--files=<paths>]');
  assert.strictEqual(validateRouteResult(result), true);
});

test('result validation accepts a selected action and rejects malformed selector values', () => {
  const result = JSON.parse(JSON.stringify(route({ routeTable: table({ kind: 'skill', id: 'change-verdict' }) })));
  result.target.skillAction = 'pending';
  result.target.command = '$change-verdict pending [--files=<paths>]';
  assert.strictEqual(validateRouteResult(result), true);
  for (const skillAction of ['', 'pending extra', 1, null, ['pending']]) {
    const malformed = JSON.parse(JSON.stringify(result));
    malformed.target.skillAction = skillAction;
    assert.throws(() => validateRouteResult(malformed), /target|action|selector/i);
  }
});

run('invocation-policy');
