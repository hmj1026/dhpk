'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveSkillIdentity } = require('../scripts/lib/distribution-inventory');

// --- skill usage contract ---

// RED contracts for the inventory-owned Codex usage grammar.  These tests are
// deliberately kept at the pure usage-module seam: they do not parse SKILL.md
// prose, invoke a target skill, or reimplement the validator.

const ROOT = path.join(__dirname, '..');
const USAGE_MODULE = path.join(ROOT, 'scripts', 'lib', 'skill-usage.js');
const CARD = path.join(ROOT, 'skills/flow-guide/scripts/usage-card.js');
const GENERATOR = path.join(ROOT, 'scripts/ci/gen-skill-usage.js');

function usageApi() {
  assert.ok(
    fs.existsSync(USAGE_MODULE),
    'RED: scripts/lib/skill-usage.js is absent; the inventory-owned usage validator is not implemented',
  );
  return require(USAGE_MODULE);
}

function skill(overrides = {}) {
  return {
    id: 'flow-drive',
    name: 'flow-drive',
    invocation_class: 'explicit-only',
    surfaces: ['codex-native'],
    ...overrides,
  };
}

function usage(overrides = {}) {
  return {
    display_name: 'Flow Drive',
    summary: 'Complete one bounded task with the current Host and Model',
    syntax: '$flow-drive <task-text|task-file|confirmed-spec-or-change-id> | --help',
    input_kind: 'mixed',
    invocation_class: 'explicit-only',
    effect_authority: 'workspace-write',
    inputs: [{
      id: 'task-input',
      syntax: '<task-text|task-file|confirmed-spec-or-change-id>',
      value_kind: 'string',
      required: true,
      summary: 'Provide one bounded task, task-file path, or confirmed specification/change ID',
    }],
    actions: [{
      id: 'apply',
      summary: 'Use the current Host and Model to complete the bounded task, verify its acceptance criteria, and report evidence or a blocker',
      syntax: '$flow-drive <task-text|task-file|confirmed-spec-or-change-id>',
      input_kind: 'mixed',
      effect_authority: 'workspace-write',
    }, {
      id: 'help',
      summary: 'Describe the task-only entry and migration path without changing the project',
      syntax: '$flow-drive --help',
      input_kind: 'none',
      effect_authority: 'read-only',
    }],
    options: [{
      id: 'help',
      syntax: '--help',
      value_kind: 'boolean',
      required: false,
      default: false,
      summary: 'Show current usage and the legacy-interface migration guide',
      applies_to: ['help'],
    }],
    examples: [{
      prompt: '$flow-drive "Fix the receipt total and verify it matches the receipt lines."',
      summary: 'Complete one bounded task and report observed verification',
    }, {
      prompt: '$flow-drive --help',
      summary: 'Show the current task-only entry',
    }],
    ...overrides,
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function validateUsageContract(skillValue = skill(), usageValue = usage()) {
  const api = usageApi();
  assert.strictEqual(typeof api.validateSkillUsage, 'function',
    'skill-usage.js must expose validateSkillUsage at the public contract seam');
  const result = api.validateSkillUsage({ skill: skillValue, usage: usageValue });
  assert.ok(result && typeof result === 'object' && !Array.isArray(result), 'validator must return a result object');
  assert.deepStrictEqual(Object.keys(result).sort(), ['errors', 'ok'], 'validator result must use its closed public shape');
  assert.strictEqual(typeof result.ok, 'boolean', 'validator result must expose a boolean ok field');
  assert.ok(Array.isArray(result.errors), 'validator result must expose an errors array');
  assert.ok(Object.isFrozen(result), 'validator result must be immutable');
  assert.ok(Object.isFrozen(result.errors), 'validator diagnostics must be immutable');
  assert.strictEqual(result.ok, result.errors.length === 0, 'ok must agree with whether errors are present');
  return result;
}

function assertUsageError(skillValue, usageValue, pattern) {
  const result = validateUsageContract(skillValue, usageValue);
  assert.strictEqual(result.ok, false, 'invalid usage must return ok=false');
  assert.ok(result.errors.length > 0, 'expected usage validation to fail');
  assert.ok(
    result.errors.some((error) => pattern.test(error)),
    `expected a fault-specific diagnostic matching ${pattern}, got: ${result.errors.join('\n')}`,
  );
}

function usageCardHelp(args = []) {
  return spawnSync(process.execPath, [CARD, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
}

function usageCardJsonHelp(name) {
  const result = usageCardHelp(['--json', name]);
  assert.strictEqual(result.status, 0, (result.stdout || '') + (result.stderr || ''));
  return JSON.parse(result.stdout);
}

test('a valid Codex usage contract passes the pure validator', () => {
  const result = validateUsageContract();
  assert.deepStrictEqual(result.errors, []);
});

test('usage schema rejects unsupported procedural fields', () => {
  const candidate = usage({ completion: 'run every release gate before merging' });
  assertUsageError(skill(), candidate, /usage\.completion is unsupported or unknown/i);
});

test('usage schema rejects duplicate action and option identifiers', () => {
  const candidate = usage({
    actions: [usage().actions[0], { ...usage().actions[0], summary: 'same public action' }],
    options: [usage().options[0], { ...usage().options[0], summary: 'same public option' }],
  });
  const result = validateUsageContract(skill(), candidate);
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.includes("flow-drive usage has duplicate action id 'apply'"), result.errors.join('\n'));
  assert.ok(result.errors.includes("flow-drive usage has duplicate option id 'help'"), result.errors.join('\n'));
});

test('usage schema requires closed positional-input metadata and valid enum defaults', () => {
  const missing = usage({
    inputs: [{ id: 'input', syntax: '<input>', value_kind: 'string', required: true }],
  });
  assertUsageError(skill(), missing, /usage\.inputs\[0\]\.summary must be a string/);

  const invalid = usage({
    inputs: [{
      ...usage().inputs[0],
      value_kind: 'enum',
      enum_values: ['one'],
      default: 'two',
    }],
  });
  assertUsageError(skill(), invalid, /usage\.inputs\[0\]\.default must be one of enum_values/);
});

test('usage schema validates legacy compatibility markers without promoting them', () => {
  const candidate = usage({
    options: [
      usage().options[0],
      {
        id: 'legacy-help',
        syntax: '--legacy-help',
        value_kind: 'boolean',
        required: false,
        summary: 'Retired help compatibility diagnostic',
        legacy: {
          replacement_id: 'help',
          diagnostic_only: true,
          reason: 'Use the canonical help option instead',
        },
      },
    ],
  });
  const result = validateUsageContract(skill(), candidate);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.errors, []);
  const normalized = usageApi().normalizeSkillUsage({ skill: skill(), usage: candidate });
  assert.strictEqual(normalized.options[1].legacy.diagnostic_only, true);
});

test('usage schema rejects unknown action references and invalid enum defaults', () => {
  const candidate = usage({
    options: [{
      ...usage().options[0],
      id: 'format',
      value_kind: 'enum',
      default: 'yaml',
      enum_values: ['json', 'text'],
      applies_to: ['missing-action'],
    }],
  });
  const result = validateUsageContract(skill(), candidate);
  assert.strictEqual(result.ok, false);
  assert.ok(
    result.errors.includes("flow-drive usage.options[0].applies_to references unknown action 'missing-action'"),
    result.errors.join('\n'),
  );
  assert.ok(result.errors.includes('flow-drive usage.options[0].default must be one of enum_values'), result.errors.join('\n'));
});

test('usage schema rejects empty examples and examples with extra fields', () => {
  const empty = usage({ examples: [{ prompt: '', summary: 'missing command' }] });
  assertUsageError(skill(), empty, /usage\.examples\[0\]\.prompt must not be empty/);

  const extra = usage({ examples: [{
    ...usage().examples[0],
    notes: 'procedural detail belongs in SKILL.md',
  }] });
  assertUsageError(skill(), extra, /usage\.examples\[0\]\.notes is unsupported or unknown/);
});

test('usage schema rejects grammar that does not begin with the canonical public name', () => {
  const candidate = usage({
    syntax: 'flow-drive <confirmed-spec-or-change-id>',
    examples: [{ ...usage().examples[0], prompt: 'flow-drive change-id' }],
  });
  assertUsageError(skill(), candidate, /usage\.syntax must begin with \$flow-drive/);
});

test('usage schema rejects invocation-class drift before projection', () => {
  const candidate = usage({ invocation_class: 'implicit-eligible' });
  assertUsageError(skill(), candidate, /usage\.invocation_class 'implicit-eligible' mismatches canonical invocation 'explicit-only'/);
});

test('usage schema rejects child authority above the parent maximum', () => {
  const candidate = usage({
    actions: [{
      ...usage().actions[0],
      effect_authority: 'external-write',
    }],
  });
  assertUsageError(
    skill(),
    candidate,
    /usage\.actions\[0\]\.effect_authority 'external-write' exceeds parent maximum 'workspace-write'/,
  );
});

function implicitWriteCase(id, authority) {
  const effect = (action) => ({ ...action, effect_authority: authority });
  return [
    skill({ id, invocation_class: 'implicit-eligible' }),
    usage({
      invocation_class: 'implicit-eligible',
      effect_authority: authority,
      actions: usage().actions.map(effect),
    }),
  ];
}

const REQUIRES_EXPLICIT = /requires explicit-only invocation/;

test('create-pr may be implicit-eligible with external-write', () => {
  const [entry, candidate] = implicitWriteCase('create-pr', 'external-write');
  assert.deepStrictEqual(validateUsageContract({ ...entry, name: 'flow-drive' }, candidate).errors, []);
});

test('create-pr may not be implicit-eligible with git-write', () => {
  const [entry, candidate] = implicitWriteCase('create-pr', 'git-write');
  assertUsageError(entry, candidate, REQUIRES_EXPLICIT);
});

test('another skill may not be implicit-eligible with external-write', () => {
  const [entry, candidate] = implicitWriteCase('release-creator', 'external-write');
  assertUsageError(entry, candidate, REQUIRES_EXPLICIT);
  assertUsageError({ ...entry, name: 'create-pr' }, {
    ...candidate,
    syntax: '$create-pr',
    actions: [],
    options: [],
    examples: [{ prompt: '$create-pr', summary: 'Borrow the reviewed public name' }],
  }, REQUIRES_EXPLICIT);
});

test('normalization returns a deterministic closed usage object', () => {
  const api = usageApi();
  assert.strictEqual(typeof api.normalizeSkillUsage, 'function',
    'skill-usage.js must expose normalizeSkillUsage at the public contract seam');
  const candidate = usage();
  const normalized = api.normalizeSkillUsage({ skill: skill(), usage: candidate });
  assert.ok(normalized && typeof normalized === 'object', 'normalized usage must be an object');
  assert.deepStrictEqual(Object.keys(normalized).sort(), [
    'actions', 'display_name', 'effect_authority', 'examples', 'input_kind', 'inputs',
    'invocation_class', 'options', 'summary', 'syntax',
  ]);
  assert.ok(Object.isFrozen(normalized), 'normalized usage must be immutable');
  assert.ok(Object.isFrozen(normalized.actions), 'normalized actions must be immutable');
  assert.ok(Object.isFrozen(normalized.inputs), 'normalized inputs must be immutable');
  assert.ok(Object.isFrozen(normalized.options), 'normalized options must be immutable');
});

test('normalization does not mutate the caller-owned usage object', () => {
  const api = usageApi();
  assert.strictEqual(typeof api.normalizeSkillUsage, 'function');
  const candidate = usage();
  const before = clone(candidate);
  api.normalizeSkillUsage({ skill: skill(), usage: candidate });
  assert.deepStrictEqual(candidate, before);
});

test('usage renderer discloses grammar and authority without procedure prose', () => {
  const api = usageApi();
  assert.strictEqual(typeof api.renderSkillUsageCard, 'function',
    'skill-usage.js must expose renderSkillUsageCard at the help-card seam');
  const card = api.renderSkillUsageCard({
    skill: skill(),
    usage: usage(),
    catalogEvidence: { schema: 'dhpk.skill-usage-catalog.v1', state: 'PASS' },
  });
  assert.ok(card && typeof card === 'object', 'usage card must be a structured value');
  assert.strictEqual(card.name || card.publicName || card.id, 'flow-drive');
  assert.match(card.syntax || card.usage && card.usage.syntax, /^\$flow-drive\b/);
  assert.strictEqual(
    card.invocation_class || card.invocationClass || card.usage && (card.usage.invocation_class || card.usage.invocationClass),
    'explicit-only',
  );
  assert.ok(JSON.stringify(card).includes('--help'), 'usage card must expose the supported option grammar');
  assert.doesNotMatch(JSON.stringify(card), /load references and execute|completion procedure/i);
});

test('$flow-guide help card exposes Flow Drive task input and read-only help', () => {
  const card = usageCardJsonHelp('flow-drive');
  assert.deepStrictEqual(card.inputs.map((input) => input.id), ['task-input']);
  assert.deepStrictEqual(card.actions.map((action) => action.id), ['apply', 'help']);
  const help = card.options.find((option) => option.id === 'help');
  assert.strictEqual(help.syntax, '--help');
  assert.strictEqual(help.default, false);
  assert.deepStrictEqual(help.applies_to, ['help']);
  assert.strictEqual(card.actions.find((action) => action.id === 'apply').effect_authority, 'workspace-write');
  assert.strictEqual(card.actions.find((action) => action.id === 'help').effect_authority, 'read-only');
  assert.deepStrictEqual(card.options.map((option) => option.id), ['help']);
});

test('$flow-guide help variants remain metadata-only and deterministic', () => {
  for (const name of ['flow-guide', 'flow-drive']) {
    const first = usageCardHelp([name]);
    const second = usageCardHelp([name]);
    assert.strictEqual(first.status, 0, (first.stdout || '') + (first.stderr || ''));
    assert.strictEqual(second.status, 0, (second.stdout || '') + (second.stderr || ''));
    assert.strictEqual(second.stdout, first.stdout, `${name} help output must be deterministic`);
    assert.match(first.stdout, new RegExp('\\$' + name));
    assert.doesNotMatch(first.stdout, /execute target|load target procedure|workspace-write granted/i);
  }
  assert.ok(usageCardHelp(['flow-drive']).stdout.includes('--help'));
  assert.doesNotMatch(usageCardHelp(['flow-drive']).stdout, /--worker|--reasoner|--cross|--plan|--architect|--codex/);
});

test('generated usage artifacts bind to one catalog revision and derive Argument Hints', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests/distribution-inventory.json'), 'utf8'));
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'skills/flow-guide/references/codex-usage-catalog.json'), 'utf8'));
  assert.strictEqual(catalog.schema, 'dhpk.skill-usage-catalog.v1');
  assert.match(catalog.sourceInventoryRevision, /^sha256:[a-f0-9]{64}$/);

  const generatorCheck = spawnSync(process.execPath, [GENERATOR, '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.strictEqual(generatorCheck.status, 0, (generatorCheck.stdout || '') + (generatorCheck.stderr || ''));
  assert.ok(generatorCheck.stdout.includes('catalog matches inventory'), generatorCheck.stdout);
  assert.ok(
    generatorCheck.stdout.includes('source ' + catalog.sourceInventoryRevision),
    `generator check must report the catalog revision ${catalog.sourceInventoryRevision}`,
  );

  const documentation = fs.readFileSync(path.join(ROOT, 'docs/codex-skill-usage.md'), 'utf8');
  assert.ok(
    documentation.includes('Source inventory revision: `' + catalog.sourceInventoryRevision + '`.'),
    'generated usage documentation must disclose the catalog source revision',
  );

  const flowDrive = inventory.skills.find((skill) => skill.id === 'flow-drive');
  assert.ok(flowDrive, 'the source inventory must contain flow-drive');
  const expectedArgumentHint = '<task-text|task-file|confirmed-spec-or-change-id> | --help';
  assert.strictEqual(flowDrive.usage.syntax, '$flow-drive <task-text|task-file|confirmed-spec-or-change-id> | --help');
  const frontmatter = fs.readFileSync(path.join(ROOT, 'skills/flow-drive/SKILL.md'), 'utf8');
  assert.ok(
    frontmatter.split(/\r?\n/).includes("argument-hint: '" + expectedArgumentHint + "'"),
    'flow-drive frontmatter must project the independently specified public grammar',
  );

  const helpCard = usageCardJsonHelp('flow-drive');
  assert.deepStrictEqual(helpCard.catalogEvidence, {
    schema: 'dhpk.skill-usage-catalog.v1',
    state: 'PASS',
    sourceInventoryRevision: catalog.sourceInventoryRevision,
    path: 'references/codex-usage-catalog.json',
  });
});

test('generator check detects manual edits to generated usage documentation', () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-usage-projection-')));
  try {
    fs.mkdirSync(path.join(fixture, 'manifests'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'skills/flow-guide/references'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'docs'), { recursive: true });
    for (const relative of ['manifests/distribution-inventory.json', 'manifests/marketplace-selection.json', 'skills/flow-guide/references/codex-usage-catalog.json', 'docs/codex-skill-usage.md', 'docs/codex-skill-usage.zh-TW.md']) {
      const destination = path.join(fixture, relative);
      fs.copyFileSync(path.join(ROOT, relative), destination);
    }
    fs.appendFileSync(path.join(fixture, 'docs/codex-skill-usage.md'), 'manual edit\n');
    const result = spawnSync(process.execPath, [GENERATOR, '--check', '--root', fixture], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.notStrictEqual(result.status, 0);
    assert.match((result.stdout || '') + (result.stderr || ''), /documentation|drift/i);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('Codex metadata keeps the narrow OpenAI interface without custom argument schema', () => {
  for (const name of ['flow-guide', 'flow-drive']) {
    const metadata = fs.readFileSync(path.join(ROOT, 'skills', name, 'agents/openai.yaml'), 'utf8');
    assert.doesNotMatch(metadata, /argument_schema|input_schema|parameters:|arguments:/i);
    assert.match(metadata, new RegExp('default_prompt: "Use \\$' + name));
  }
});

test('renamed shipped skill preserves stable identity and routes its old public name', () => {
  const inventory = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'manifests', 'distribution-inventory.json'),
    'utf8',
  ));
  const skill = inventory.skills.find((entry) => entry.id === 'software-architecture');
  assert.ok(skill, 'the shipped inventory must retain the software-architecture stable ID');

  const oldNameResolution = resolveSkillIdentity({ inventory, identifier: 'dhpk-module-design' });
  const legacyNameResolution = resolveSkillIdentity({ inventory, identifier: 'software-architecture' });
  const runtimeIndex = usageApi().compileSkillUsageCatalog({ inventory }).runtimeIndex;
  const matchingTargets = Object.values(runtimeIndex.targets)
    .filter((target) => target.id === 'software-architecture')
    .map(({ id, publicName }) => ({ id, publicName }));

  assert.deepStrictEqual({
    canonical: {
      id: skill.id,
      capabilityId: skill.capability_id,
      name: skill.name,
      path: skill.path,
      surfaces: skill.surfaces,
      retainsLegacyName: skill.legacy_names.includes('software-architecture'),
      oldPublicNameIsNotLegacy: !skill.legacy_names.includes('dhpk-module-design'),
    },
    oldNameResolution: {
      state: oldNameResolution.state,
      stableId: oldNameResolution.stableId,
      publicName: oldNameResolution.publicName,
      oldName: oldNameResolution.oldName,
    },
    legacyNameResolution: {
      state: legacyNameResolution.state,
      stableId: legacyNameResolution.stableId,
      publicName: legacyNameResolution.publicName,
    },
    runtime: {
      targetsForStableId: matchingTargets,
      oldNameAlias: runtimeIndex.aliases['dhpk-module-design'] || null,
    },
  }, {
    canonical: {
      id: 'software-architecture',
      capabilityId: 'dhpk.skill.software-architecture',
      name: 'module-design',
      path: 'skills/module-design',
      surfaces: ['claude-core'],
      retainsLegacyName: true,
      oldPublicNameIsNotLegacy: true,
    },
    oldNameResolution: {
      state: 'renamed',
      stableId: 'software-architecture',
      publicName: 'module-design',
      oldName: 'dhpk-module-design',
    },
    legacyNameResolution: {
      state: 'active',
      stableId: 'software-architecture',
      publicName: 'module-design',
    },
    runtime: {
      targetsForStableId: [{ id: 'software-architecture', publicName: 'module-design' }],
      oldNameAlias: { target: 'module-design', disposition: 'renamed' },
    },
  });
});

// --- gen skill usage ---

// RED contracts for the deterministic Codex usage catalog compiler.  The
// fixture contains one Codex-visible pair and one Claude-only entry so the
// tests prove selection, ordering, and source-revision binding independently
// of the live inventory migration.

const SKILL_USAGE_GENERATOR = path.join(ROOT, 'scripts', 'ci', 'gen-skill-usage.js');

function usageApiSkillUsage() {
  assert.ok(
    fs.existsSync(USAGE_MODULE),
    'RED: scripts/lib/skill-usage.js is absent; catalog compilation cannot start',
  );
  return require(USAGE_MODULE);
}

function usageSkillUsage(name, overrides = {}) {
  return {
    display_name: name === 'zeta' ? 'Zeta Work' : 'Alpha Work',
    summary: name === 'zeta'
      ? 'Run the selected Zeta workflow with bounded evidence'
      : 'Inspect the selected Alpha workflow and report evidence',
    syntax: `$${name} <input>`,
    input_kind: 'free-text',
    invocation_class: 'implicit-eligible',
    effect_authority: 'read-only',
    inputs: [{
      id: 'input',
      syntax: '<input>',
      value_kind: 'string',
      required: true,
      summary: 'Describe the bounded task input',
    }],
    actions: [],
    options: [],
    examples: [{
      prompt: `$${name} inspect this change`,
      summary: `Use ${name} for a bounded task`,
    }],
    ...overrides,
  };
}

function inventoryFixture() {
  return {
    schema: 'dhpk.distribution-inventory.v2',
    skills: [
      {
        id: 'zeta',
        name: 'zeta',
        path: 'skills/zeta',
        invocation_class: 'implicit-eligible',
        surfaces: ['codex-sync'],
        usage: usageSkillUsage('zeta'),
      },
      {
        id: 'alpha',
        name: 'alpha',
        path: 'skills/alpha',
        invocation_class: 'implicit-eligible',
        surfaces: ['codex-native', 'codex-sync'],
        usage: usageSkillUsage('alpha'),
      },
      {
        id: 'claude-only',
        name: 'claude-only',
        path: 'skills/claude-only',
        invocation_class: 'implicit-eligible',
        surfaces: ['claude-core'],
      },
    ],
  };
}

function catalogEntries(catalog) {
  assert.ok(Array.isArray(catalog.entries), 'usage catalog must expose an entries array');
  return catalog.entries;
}

function catalogRevision(catalog) {
  const revision = catalog.sourceInventoryRevision
    || (catalog.source && catalog.source.inventoryRevision)
    || catalog.inventoryRevision;
  assert.strictEqual(revision, 'inventory-fixture-1',
    'usage catalog must bind generated records to the source inventory revision');
  return revision;
}

function runGenerator(args = []) {
  assert.ok(
    fs.existsSync(SKILL_USAGE_GENERATOR),
    'RED: scripts/ci/gen-skill-usage.js is absent; --check/--write generation is not implemented',
  );
  return spawnSync(process.execPath, [SKILL_USAGE_GENERATOR, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('catalog compiler emits the v1 schema and deterministic public-name order', () => {
  const api = usageApiSkillUsage();
  assert.strictEqual(typeof api.compileSkillUsageCatalog, 'function',
    'skill-usage.js must expose compileSkillUsageCatalog at the catalog seam');
  const catalog = api.compileSkillUsageCatalog({
    inventory: inventoryFixture(),
    inventoryRevision: 'inventory-fixture-1',
  });
  assert.strictEqual(catalog.schema, 'dhpk.skill-usage-catalog.v1');
  catalogRevision(catalog);
  assert.deepStrictEqual(catalogEntries(catalog).map((entry) => entry.name || entry.publicName), [
    'alpha', 'zeta',
  ]);
  assert.strictEqual(catalogEntries(catalog).some((entry) => (
    entry.name === 'claude-only' || entry.publicName === 'claude-only'
  )), false, 'non-Codex skills must not receive fabricated usage cards');
});

test('catalog compiler preserves normalized usage without copying procedure fields', () => {
  const api = usageApiSkillUsage();
  assert.strictEqual(typeof api.compileSkillUsageCatalog, 'function');
  const fixture = inventoryFixture();
  fixture.skills[0].usage = usageSkillUsage('zeta', { procedure: 'load references and execute the target' });
  let failed = false;
  try {
    const result = api.compileSkillUsageCatalog({
      inventory: fixture,
      inventoryRevision: 'inventory-fixture-1',
    });
    failed = Boolean(result && result.ok === false);
    if (!failed) assert.fail('catalog compilation accepted procedure prose in usage metadata');
  } catch (error) {
    failed = true;
    assert.match(String(error && error.message ? error.message : error), /zeta|procedure|unknown|unsupported|usage/i);
  }
  assert.strictEqual(failed, true);
});

test('catalog compiler output is immutable and repeatable for unchanged input', () => {
  const api = usageApiSkillUsage();
  assert.strictEqual(typeof api.compileSkillUsageCatalog, 'function');
  const first = api.compileSkillUsageCatalog({
    inventory: inventoryFixture(),
    inventoryRevision: 'inventory-fixture-1',
  });
  const second = api.compileSkillUsageCatalog({
    inventory: inventoryFixture(),
    inventoryRevision: 'inventory-fixture-1',
  });
  assert.deepStrictEqual(second, first);
  assert.ok(Object.isFrozen(first), 'catalog root must be immutable');
  assert.ok(Object.isFrozen(first.entries), 'catalog entries must be immutable');
});

test('generator check mode is available as a deterministic no-write gate', () => {
  const result = runGenerator(['--check']);
  assert.strictEqual(result.status, 0, `${result.stdout || ''}${result.stderr || ''}`);
  assert.match(`${result.stdout || ''}${result.stderr || ''}`, /PASS|usage|catalog/i);
});

test('every Codex-selected inventory entry has one validated usage contract', () => {
  const api = usageApiSkillUsage();
  assert.strictEqual(typeof api.validateSkillUsage, 'function');
  const inventory = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'manifests', 'distribution-inventory.json'),
    'utf8',
  ));
  const codexEntries = inventory.skills.filter((entry) => (
    Array.isArray(entry.surfaces)
      && entry.surfaces.some((surface) => surface === 'codex-native' || surface === 'codex-sync')
      && entry.invokable !== false
  ));
  assert.ok(codexEntries.length > 0, 'fixture/inventory must contain Codex-selected skills');
  for (const entry of codexEntries) {
    assert.ok(entry.usage, `${entry.id} is Codex-selected but has no usage contract`);
    const result = api.validateSkillUsage({ skill: entry, usage: entry.usage });
    if (Array.isArray(result)) assert.deepStrictEqual(result, [], entry.id);
    else if (result && Array.isArray(result.errors)) assert.deepStrictEqual(result.errors, [], entry.id);
    else if (!(result === true || (result && result.ok === true))) {
      assert.fail(`${entry.id} usage validator returned no pass evidence`);
    }
    assert.match(entry.usage.syntax, new RegExp(`^\\$${entry.name}\\b`));
  }
});

test('generator check mode rejects a drifted catalog after accepting a valid baseline copy', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-usage-catalog-'));
  try {
    const catalogCopy = path.join(fixtureRoot, 'codex-usage-catalog.json');
    const checkedInCatalog = path.join(ROOT, 'skills', 'flow-guide', 'references', 'codex-usage-catalog.json');
    fs.copyFileSync(checkedInCatalog, catalogCopy);

    const baseline = runGenerator(['--check', '--root', ROOT, '--out', catalogCopy]);
    assert.strictEqual(baseline.status, 0, `${baseline.stdout || ''}${baseline.stderr || ''}`);

    fs.appendFileSync(catalogCopy, '\nmanual drift\n');
    const drifted = runGenerator(['--check', '--root', ROOT, '--out', catalogCopy]);
    const output = `${drifted.stdout || ''}${drifted.stderr || ''}`;
    assert.strictEqual(drifted.status, 1, output);
    assert.match(output, /FAIL \[gen-skill-usage\]: generated catalog drifted from inventory:/);
    assert.ok(output.includes(catalogCopy), `diagnostic must identify the corrupted temporary catalog: ${output}`);
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('directory usage drift fails before catalog parity can pass', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-usage-directory-'));
  try {
    fs.mkdirSync(path.join(root, 'skills/alpha'), { recursive: true });
    fs.mkdirSync(path.join(root, 'manifests'));
    const inv = inventoryFixture();
    inv.skills = inv.skills.filter(row => row.id === 'alpha');
    inv.modules = [];
    fs.writeFileSync(path.join(root, 'manifests/distribution-inventory.json'), JSON.stringify(inv));
    fs.writeFileSync(path.join(root, 'skills/alpha/SKILL.md'), '---\nname: alpha\nmetadata:\n  dhpk-invocation-class: implicit-eligible\n---\n');
    fs.writeFileSync(path.join(root, 'skills/alpha/distribution.yaml'), JSON.stringify({ schema: 'dhpk.skill-distribution.v1', usage: usageSkillUsage('alpha', { summary: 'Directory-owned changed summary' }) }));
    const result = runGenerator(['--check', '--root', root, '--inventory', 'manifests/distribution-inventory.json']);
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /alpha.*usage.*Skill directory/);
    assert.doesNotMatch(result.stderr, /generated catalog missing/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// #1245: without an explicit revision, the catalog binds only to the inputs the
// usage grammar reads, so unrelated inventory edits do not churn generated docs.
test('fallback catalog revision ignores inventory fields the usage grammar does not read', () => {
  const api = usageApiSkillUsage();
  const revision = (inventory) => api.compileSkillUsageCatalog({ inventory }).sourceInventoryRevision;
  const base = revision(inventoryFixture());
  assert.match(base, /^sha256:[a-f0-9]{64}$/);
  const unrelated = inventoryFixture();
  unrelated.schema = 'dhpk.distribution-inventory.v3';
  unrelated.description = 'changed prose';
  unrelated.supporting_assets = [{ path: 'scripts/lib/dispatch-engine.js' }];
  unrelated.agent_roster = [{ name: 'fast-worker' }];
  unrelated.project_agent_projection = { schema: 'x' };
  assert.strictEqual(revision(unrelated), base, 'unrelated inventory fields must not change the revision');
});

test('fallback catalog revision changes with any skill entry, usage, or alias input', () => {
  const api = usageApiSkillUsage();
  const revision = (inventory) => api.compileSkillUsageCatalog({ inventory }).sourceInventoryRevision;
  const base = revision(inventoryFixture());
  const mutations = {
    'usage summary': (inventory) => { inventory.skills[1].usage.summary = 'Inspect a different Alpha workflow and report'; },
    'Codex-selected entry': (inventory) => { inventory.skills[1].path = 'skills/alpha-moved'; },
    'non-Codex entry': (inventory) => { inventory.skills[2].surfaces = ['claude-core', 'cursor-plugin']; },
    'renamed skill names': (inventory) => { inventory.renamed_skill_names = [{ from: 'old-alpha', to: 'alpha' }]; },
    'retired skills': (inventory) => { inventory.retired_skills = [{ name: 'gone', replacements: [{ kind: 'skill', id: 'alpha' }] }]; },
  };
  for (const [label, mutate] of Object.entries(mutations)) {
    const inventory = inventoryFixture();
    mutate(inventory);
    assert.notStrictEqual(revision(inventory), base, `${label} must change the revision`);
  }
});

test('explicit catalog revisions keep their precedence over the fallback', () => {
  const api = usageApiSkillUsage();
  const compile = (inventory, inventoryRevision) => api.compileSkillUsageCatalog({ inventory, inventoryRevision })
    .sourceInventoryRevision;
  assert.strictEqual(compile(inventoryFixture(), 'requested-1'), 'requested-1');
  for (const field of ['sourceInventoryRevision', 'inventoryRevision', 'revision', 'version']) {
    const inventory = { ...inventoryFixture(), [field]: `field-${field}` };
    assert.strictEqual(compile(inventory), `field-${field}`, field);
    assert.strictEqual(compile(inventory, 'requested-2'), 'requested-2', `${field} with a requested revision`);
  }
  // Other surfaces keep the whole-inventory fingerprint.
  const unrelated = { ...inventoryFixture(), description: 'changed prose' };
  assert.notStrictEqual(api.resolveInventoryRevision(unrelated), api.resolveInventoryRevision(inventoryFixture()));
});

run('skill-usage');
