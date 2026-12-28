'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withIsolatedSkill } = require('./_lib/skill-directory-isolation');
const {
  readSkillDirectory,
  readSkillDirectories,
  parseDistribution,
  DISTRIBUTION_SCHEMA,
} = require('../scripts/lib/skill-distribution-source');
const { run: generate } = require('../scripts/ci/gen-skill-directory-coverage');
const { extractPhase, roundTrip } = require('../scripts/lib/skill-distribution-extract');
const { validateDistributionInventoryV2 } = require('../scripts/lib/distribution-inventory');
const { generateClaudeSkillRoots } = require('../scripts/lib/claude-projection-adapter');
const {
  renderProgressionTable,
  checkProgressionTable,
  collectDeclarations,
} = require('../scripts/ci/gen-skill-progression-tables');
const { validateNextGraph, resolveNext } = require('../scripts/lib/skill-next-map');

// --- distribution source ---

function fixture(body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-directory-source-'));
  const dir = path.join(root, 'skills', 'fixture');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: fixture\ndescription: Fixture task\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\n');
  if (body != null) fs.writeFileSync(path.join(dir, 'distribution.yaml'), body);
  return { root, dir };
}

test('missing authoring file supplies empty maps without a runtime dependency', () => {
  const { root, dir } = fixture();
  try {
    const skill = readSkillDirectory(root, dir);
    assert.strictEqual(skill.id, 'fixture');
    assert.strictEqual(skill.capability_id, 'dhpk.skill.fixture');
    assert.deepStrictEqual(skill.distribution, {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('versioned YAML supports comments and nested bulk data', () => {
  const parsed = parseDistribution('schema: dhpk.skill-distribution.v1\n# authoring comment\ncoverage:\n  references:\n    - references/task.md\ncommands:\n  - id: fixture\n    public_name: fixture\n', 'skills/fixture/distribution.yaml');
  assert.strictEqual(DISTRIBUTION_SCHEMA, 'dhpk.skill-distribution.v1');
  assert.deepStrictEqual(parsed.coverage.references, ['references/task.md']);
  assert.strictEqual(parsed.commands[0].id, 'fixture');
});

test('unknown version or bulk keys fail with authoring file identity', () => {
  for (const source of ['schema: other\n', 'schema: dhpk.skill-distribution.v1\nunknown: true\n']) {
    assert.throws(() => parseDistribution(source, 'skills/fixture/distribution.yaml'), /skills\/fixture\/distribution.yaml/);
  }
});

test('usage invocation class cannot disagree with compact frontmatter', () => {
  const { root, dir } = fixture('schema: dhpk.skill-distribution.v1\nusage:\n  invocation_class: explicit-only\n');
  try { assert.throws(() => readSkillDirectory(root, dir), /fixture.*invocation_class/); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('stable identity survives a different public directory name', () => {
  for (const [directory, id] of [['tdd-workflow', 'tdd'], ['openspec-artifact-guard', 'openspec-artifact-guard']]) {
    const root = path.join(__dirname, '..');
    const skill = readSkillDirectory(root, path.join(root, 'skills', directory));
    assert.strictEqual(skill.id, id);
    assert.strictEqual(skill.capability_id, `dhpk.skill.${id}`);
  }
});

test('duplicate authoring keys and unsupported YAML constructs fail closed', () => {
  for (const source of [
    'schema: dhpk.skill-distribution.v1\ncoverage: {}\ncoverage: {}\n',
    '{"schema":"dhpk.skill-distribution.v1","coverage":{},"coverage":{}}',
    'schema: dhpk.skill-distribution.v1\ncoverage: &anchor {}\n',
    'schema: dhpk.skill-distribution.v1\nusage: |\n  procedure\n',
  ]) assert.throws(() => parseDistribution(source, 'fixture/distribution.yaml'), /fixture\/distribution.yaml/);
});

// --- distribution generation ---

test('coverage check rejects aggregate-only data and writes only directory-authored rows', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-coverage-source-'));
  try {
    fs.mkdirSync(path.join(root, 'skills', 'fixture'), { recursive: true });
    fs.mkdirSync(path.join(root, 'manifests'));
    fs.writeFileSync(path.join(root, 'skills/fixture/SKILL.md'), '---\nname: fixture\n---\n');
    fs.writeFileSync(path.join(root, 'skills/fixture/distribution.yaml'), JSON.stringify({ schema: 'dhpk.skill-distribution.v1', coverage: { entry: 'SKILL.md', references: ['references/a.md'], executable_entries: [], host_capabilities: [] } }));
    const file = path.join(root, 'manifests/skill-directory-coverage.json');
    fs.writeFileSync(file, JSON.stringify({ schema: 'dhpk.skill-directory-coverage.v1', skills: { fixture: { entry: 'SKILL.md' }, orphan: { entry: 'SKILL.md' } } }));
    const before = fs.readFileSync(file, 'utf8');
    const output = [];
    const io = { write: text => output.push(text) };
    assert.strictEqual(generate({ root, argv: ['--check'], stdout: io, stderr: io }).status, 1);
    assert.match(output.join(''), /fixture|orphan/);
    assert.match(output.join(''), /npm run gen:fixpoint/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.strictEqual(generate({ root, argv: ['--write'], stdout: io, stderr: io }).status, 0);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file)).skills, { fixture: { entry: 'SKILL.md', references: ['references/a.md'], executable_entries: [], host_capabilities: [] } });
    assert.strictEqual(generate({ root, argv: ['--check'], stdout: io, stderr: io }).status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// --- distribution extraction ---

test('all four extract phases round-trip literal rows without rewriting authoritative aggregates', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-extract-roundtrip-'));
  const put = (file, value) => { const target = path.join(root, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); };
  const coverage = { entry: 'SKILL.md', references: ['references/a.md'], executable_entries: [], host_capabilities: [] };
  const copies = [{ source: 'shared/a.js', destination: 'scripts/a.js' }];
  const usage = { invocation_class: 'implicit-eligible', summary: 'Literal usage' };
  const command = { id: 'inspect', path: 'commands/inspect.md', public_name: '/dhpk:inspect', argument_contract: '<input>', authority: 'read-only', skill_owner: 'stable', disposition: 'thin-front-door', resource: 'skills/public/SKILL.md' };
  put('skills/public/SKILL.md', '---\nname: public\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\n');
  put('manifests/distribution-inventory.json', { schema: 'dhpk.distribution-inventory.v2', skills: [{ id: 'stable', name: 'public', path: 'skills/public', capability_id: 'dhpk.skill.stable', invocation_class: 'implicit-eligible', usage }], modules: [] });
  put('manifests/skill-directory-coverage.json', { schema: 'dhpk.skill-directory-coverage.v1', skills: { stable: coverage } });
  put('manifests/skill-resources.json', { schema: 'dhpk.skill-resources.v1', skills: { stable: copies } });
  put('manifests/command-skill-dispositions.json', { schema: 'dhpk.command-skill-dispositions.v3', commands: [command] });
  const files = fs.readdirSync(path.join(root, 'manifests'));
  const before = files.map(file => fs.readFileSync(path.join(root, 'manifests', file), 'utf8'));
  try {
    assert.strictEqual(roundTrip(root, 'coverage').ok, false);
    for (const phase of ['identity', 'coverage', 'resources', 'inventory', 'commands']) {
      assert.strictEqual(extractPhase(root, phase, true).ok, true);
      assert.strictEqual(roundTrip(root, phase).ok, true, phase);
    }
    const local = JSON.parse(fs.readFileSync(path.join(root, 'skills/public/distribution.yaml')));
    assert.deepStrictEqual(local.coverage, coverage);
    assert.deepStrictEqual(local.resource_copies, copies);
    assert.deepStrictEqual(local.usage, usage);
    assert.deepStrictEqual(local.commands, [{ id: 'inspect', public_name: '/dhpk:inspect', argument_contract: '<input>', authority: 'read-only', disposition: 'thin-front-door' }]);
    assert.deepStrictEqual(files.map(file => fs.readFileSync(path.join(root, 'manifests', file), 'utf8')), before);
    local.coverage.references = [];
    put('skills/public/distribution.yaml', local);
    assert.deepStrictEqual(roundTrip(root, 'coverage'), { ok: false, drift: ['stable: coverage'] });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// --- topology ---

// Task 1 contract tests. These fixtures describe the post-migration topology
// without asserting that the current 105-package tree has already migrated.
// The real-tree migration assertions belong to the later tasks.

function skill(overrides = {}) {
  return {
    id: 'tdd',
    name: 'dhpk-tdd',
    path: 'skills/dhpk-tdd',
    capability_id: 'dhpk.tdd',
    invocation_class: 'implicit-eligible',
    lifecycle: 'promoted',
    tier: 'core',
    profiles: ['default'],
    surfaces: ['claude-core', 'codex-sync'],
    usage: {
      display_name: 'Demo TDD',
      summary: 'Guide one behavior-first task with bounded tests',
      syntax: '$dhpk-tdd <task>',
      input_kind: 'free-text',
      inputs: [{ id: 'task', syntax: '<task>', value_kind: 'string', required: true, summary: 'Task to guide' }],
      invocation_class: 'implicit-eligible',
      effect_authority: 'read-only',
      actions: [],
      options: [],
      examples: [{ prompt: '$dhpk-tdd inspect this task', summary: 'Guide a test-first task' }],
    },
    ...overrides,
  };
}

function inventory(skills = [skill()]) {
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills,
  };
}

test('v2 inventory accepts the required naming, identity, lifecycle, tier, profile, and surface fields', () => {
  assert.strictEqual(typeof validateDistributionInventoryV2, 'function', 'canonical v2 inventory validator is required');
  assert.deepStrictEqual(validateDistributionInventoryV2({ inventory: inventory() }).errors, []);
});

test('v2 inventory rejects schema drift, invalid public names, duplicate names/capabilities, and flat-path violations', () => {
  assert.strictEqual(typeof validateDistributionInventoryV2, 'function', 'canonical v2 inventory validator is required');

  const bad = inventory([
    skill({
      name: 'dhpk-tdd',
      path: 'modules/js/skills/tdd-workflow',
      capability_id: 'dhpk.tdd',
      profiles: ['default', 'default'],
      legacy_names: ['old-tdd', 'old-tdd'],
    }),
    skill({ id: 'other', name: 'dhpk-tdd', path: 'skills/dhpk-tdd', capability_id: 'dhpk.tdd' }),
  ]);
  bad.schema = 'dhpk.distribution-inventory.v1';
  const result = validateDistributionInventoryV2({ inventory: bad });
  assert.ok(result.errors.some((error) => /schema/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /name/i.test(error) && /dhpk/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /duplicate.*name/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /capability/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /flat|canonical.*path|skills\//i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /profile/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /legacy/i.test(error)), result.errors.join('\n'));
});

test('v2 inventory rejects missing required fields and invalid tier/capability/profile values', () => {
  assert.strictEqual(typeof validateDistributionInventoryV2, 'function', 'canonical v2 inventory validator is required');
  const malformed = inventory([
    skill({
      id: '',
      name: 'dhpk-Bad',
      capability_id: 'capability',
      tier: 'experimental',
      profiles: [],
      surfaces: 'claude-core',
    }),
  ]);
  const result = validateDistributionInventoryV2({ inventory: malformed });
  assert.ok(result.errors.some((error) => /required|id/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /name/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /capability/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /tier/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /profile/i.test(error)), result.errors.join('\n'));
  assert.ok(result.errors.some((error) => /surface/i.test(error)), result.errors.join('\n'));
});

test('Claude generator publishes one flat skill root and all live ids for v2 inventories', () => {
  assert.deepStrictEqual(generateClaudeSkillRoots(inventory([
    skill(),
    skill({ id: 'old', name: 'dhpk-old', path: 'skills/dhpk-old', capability_id: 'dhpk.old', lifecycle: 'deprecated' }),
    skill({ id: 'optional', name: 'dhpk-optional', path: 'skills/dhpk-optional', capability_id: 'dhpk.optional', tier: 'optional', lifecycle: 'optional' }),
  ])), {
    roots: ['./skills/'],
    registeredSkillIds: ['optional', 'tdd'],
    generatedSkillIds: ['optional', 'tdd'],
  });
  assert.deepStrictEqual(generateClaudeSkillRoots(inventory([
    skill({ lifecycle: 'deprecated' }),
  ])), { roots: [], registeredSkillIds: [], generatedSkillIds: [] });
});

// --- next graph ---

const terminal = { PASS: 'none', FAIL: 'none', BLOCKED: 'none', NOT_RUN: 'none', UNAVAILABLE: 'none' };
function fixtureNextGraph(next = {}, modes = ['code']) {
  return {
    source: { values: { 'dhpk-next': { ...terminal, ...next } } },
    target: { values: { 'dhpk-next': terminal, 'dhpk-modes': modes } },
  };
}

test('one graph-integrity suite accepts closed maps and rejects invalid edges', () => {
  const valid = fixtureNextGraph({ PASS: 'target:code' });
  assert.deepStrictEqual(validateNextGraph(valid), []);
  const ownConstructor = fixtureNextGraph({ PASS: 'constructor' });
  ownConstructor.constructor = { values: { 'dhpk-next': terminal } };
  assert.deepStrictEqual(validateNextGraph(ownConstructor), []);
  const openModes = fixtureNextGraph({ PASS: 'target:fast' });
  delete openModes.target.values['dhpk-modes'];
  assert.deepStrictEqual(validateNextGraph(openModes), []);
  const table = renderProgressionTable(valid);
  assert.match(table, /source.*PASS.*target:code/);
  assert.deepStrictEqual(checkProgressionTable(valid, table), []);
  assert.ok(checkProgressionTable(valid, 'stale table').length > 0);
  const invalid = [
    [fixtureNextGraph({ PARTIAL: 'none' }), /state/i],
    [fixtureNextGraph({ PASS: 'missing' }), /target|skill/i],
    [fixtureNextGraph({ PASS: 'constructor' }), /target|skill/i],
    [fixtureNextGraph({ PASS: 'target:missing' }), /mode/i],
    [fixtureNextGraph({ PASS: '/target' }), /identity|target|value/i],
    [fixtureNextGraph({ PASS: '$target' }), /identity|target|value/i],
    [fixtureNextGraph({ 'unknown:PASS': 'none' }), /mode/i],
  ];
  for (const [skills, message] of invalid) {
    const errors = validateNextGraph(skills);
    assert.ok(errors.length > 0, JSON.stringify(skills));
    assert.match(errors.join('\n'), message);
  }
  assert.ok(validateNextGraph({ source: { values: {} } }, { requiredSkills: ['source'] }).length > 0);
  const inherited = Object.create({ source: { values: { 'dhpk-next': terminal } } });
  assert.ok(validateNextGraph(inherited, { requiredSkills: ['source'] }).length > 0);
  const inheritedTarget = Object.assign(Object.create({ target: { values: { 'dhpk-next': terminal } } }), { source: valid.source });
  assert.ok(validateNextGraph(inheritedTarget).length > 0);
});

test('canonical Methods return control for every outcome while workflows retain progression', () => {
  const declarations = collectDeclarations(path.resolve(__dirname, '..'));
  for (const name of ['tdd-workflow', 'code-simplify', 'code-trace']) {
    for (const state of Object.keys(terminal)) {
      assert.strictEqual(resolveNext(declarations, { name, state }).terminal, true, `${name}:${state}`);
    }
  }
  for (const name of ['repo-verify', 'precommit', 'git-smart-commit']) {
    assert.strictEqual(resolveNext(declarations, { name, state: 'PASS' }).terminal, false, name);
  }
  assert.strictEqual(resolveNext(declarations, { name: 'change-verdict', mode: 'code', state: 'PASS' }).terminal, false);
  assert.strictEqual(resolveNext(declarations, { name: 'doc-maintain', mode: 'update', state: 'PASS' }).terminal, false);
});

// --- runtime path contract ---

// Resource closure checks for canonical and relocated policy bundles.

const ROOT = path.join(__dirname, '..');
const mappings = require('../manifests/skill-resources.json').skills;
const coverage = require('../manifests/skill-directory-coverage.json').skills;
// ---- Policy-bundle contract (source suite: skill-policy-bundle-contract) ----
// Static evidence only; this does not execute a Host orchestrator or claim reviewer availability.
function inspectPolicyBundle(selectedPolicy, policyDocuments) {
  const policy = fs.realpathSync(selectedPolicy);
  assert.strictEqual(path.basename(path.dirname(policy)), 'rules');
  const bundleRoot = path.dirname(path.dirname(policy));
  const required = new Set();
  for (const document of policyDocuments) {
    const content = fs.readFileSync(path.join(bundleRoot, document), 'utf8');
    for (const match of content.matchAll(/\$\{POLICY_BUNDLE_ROOT\}\/([A-Za-z0-9_./-]+\.(?:md|js|json))\b/g)) {
      const relative = match[1];
      assert.ok(!relative.split('/').includes('..'), `escaping policy resource: ${relative}`);
      const target = path.join(bundleRoot, relative);
      assert.ok(fs.existsSync(target), `missing selected policy resource: ${relative}`);
      assert.ok(fs.lstatSync(target).isFile(), `nonphysical policy resource: ${relative}`);
      required.add(relative);
    }
  }
  return { bundleRoot, required };
}

const policyDocuments = mappings['flow-guide'].filter(item => item.source.endsWith('.md')).map(item => item.source);

test('canonical policy binds the parent of rules without using the active Skill', () => {
  const { bundleRoot } = inspectPolicyBundle(path.join(ROOT, 'rules/execution-policy.md'), policyDocuments);
  assert.strictEqual(bundleRoot, fs.realpathSync(ROOT));
});

for (const skill of ['flow-guide']) {
  test(`${skill} policy uses only declared physical resources in its relocated bundle`, () => {
    withIsolatedSkill({ source: path.join(ROOT, 'skills', skill) }, context => {
      const prefix = 'references/execution-bundle/';
      const result = inspectPolicyBundle(path.join(context.skillDir, prefix, 'rules/execution-policy.md'), policyDocuments);
      assert.strictEqual(result.bundleRoot, path.join(context.skillDir, 'references/execution-bundle'));
      const row = coverage[skill];
      const declared = new Set([...row.references, ...row.executable_entries.map(item => item.path),
        ...(row.api_entries || []).map(item => item.path), ...(row.internal_helpers || []).map(item => item.path)]);
      for (const resource of result.required) assert.ok(declared.has(prefix + resource), `uncovered policy resource: ${resource}`);
      const required = path.join(result.bundleRoot, 'rules/execution-policy-kernel.md');
      fs.unlinkSync(required);
      assert.throws(() => inspectPolicyBundle(path.join(result.bundleRoot, 'rules/execution-policy.md'), policyDocuments), /missing selected policy resource/);
    });
  });
}

test('flow-guide bundles a copy of its own reference only when a bundled policy document resolves it', () => {
  const { required } = inspectPolicyBundle(path.join(ROOT, 'rules/execution-policy.md'), policyDocuments);
  const unneeded = mappings['flow-guide'].map(item => item.source)
    .filter(source => source.startsWith('skills/flow-guide/') && !required.has(source));
  assert.deepStrictEqual(unneeded, [], `remove these resource_copies and point SKILL.md at references/ instead: ${unneeded.join(', ')}`);
});

test('relocated Laravel public task ignores distribution authoring data without manifests', () => {
  withIsolatedSkill({ source: path.join(ROOT, 'skills/laravel'), files: ['SKILL.md', 'distribution.yaml', 'scripts/resolve-version.js', 'scripts/version-resolver.js', 'references/11.md'] }, context => {
    fs.writeFileSync(path.join(context.skillDir, 'distribution.yaml'), 'schema: invalid\nusage: [unparseable authoring metadata\n');
    fs.writeFileSync(path.join(context.projectDir, 'composer.lock'), JSON.stringify({ packages: [{ name: 'laravel/framework', version: 'v11.0.7' }], 'packages-dev': [] }));
    fs.writeFileSync(path.join(context.projectDir, 'composer.json'), JSON.stringify({ require: { 'laravel/framework': '^10.0' } }));
    fs.writeFileSync(path.join(context.skillDir, 'probe.js'), [
      "const fs = require('node:fs');",
      "const reads = [];",
      "for (const method of ['readFileSync', 'openSync']) { const original = fs[method]; fs[method] = function (file, ...args) { const name = String(file); reads.push(name); if (/distribution\\.yaml|[/\\\\]manifests[/\\\\]|[/\\\\]scripts[/\\\\]ci[/\\\\]/.test(name)) throw new Error('forbidden authoring read: ' + name); return original.call(fs, file, ...args); }; }",
      "require('./scripts/resolve-version.js');",
      "process.stderr.write(JSON.stringify(reads));",
    ].join('\n'));
    const copiedRuntime = path.join(context.skillDir, 'scripts/resolve-version.js');
    const acceptedRuntime = fs.readFileSync(copiedRuntime);
    const runtimeText = acceptedRuntime.toString('utf8');
    assert.ok(runtimeText.startsWith('#!/usr/bin/env node\n\'use strict\';\n'));
    try {
      fs.writeFileSync(copiedRuntime, runtimeText.replace("'use strict';", "'use strict';\nrequire('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'distribution.yaml'), 'utf8');"));
      const negativeControl = context.run('probe.js', ['--json']);
      assert.notStrictEqual(negativeControl.status, 0, 'authoring-read mutation must fail');
      assert.match(negativeControl.stderr, /Error: forbidden authoring read: [^\n]+[/\\]distribution\.yaml/);
    } finally {
      fs.writeFileSync(copiedRuntime, acceptedRuntime);
    }
    assert.deepStrictEqual(fs.readFileSync(copiedRuntime), acceptedRuntime);
    const result = context.run('probe.js', ['--json']);
    assert.strictEqual(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepStrictEqual([report.status, report.family, report.selector, report.source, report.reference, report.loadedReferences], ['resolved', 'laravel', '11', 'composer.lock', 'references/11.md', ['references/11.md']]);
    assert.strictEqual(report.guidance, fs.readFileSync(path.join(context.skillDir, 'references/11.md'), 'utf8'));
    const reads = JSON.parse(result.stderr);
    assert.ok(reads.some(file => file.endsWith('references/11.md')));
    assert.ok(!reads.some(file => file.endsWith('distribution.yaml')));
    assert.ok(!fs.existsSync(path.join(context.skillDir, 'manifests')));
    assert.strictEqual(result.hostStatus, 'NOT_RUN');
  });
});

run('skill-distribution');
