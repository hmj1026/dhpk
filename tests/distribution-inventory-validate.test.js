'use strict';

// These tests pin the inventory validator and routing contract: missing lifecycle
// entries, invalid lifecycle values, duplicate surface membership, deprecated
// leakage, and malformed family routing all fail closed.

const { test, run, assert } = require('./_lib/tinytest');
const { builtPackage } = require('./_lib/on-demand-packages-fixture');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const {
  REQUIRED_SURFACES,
  validateCapabilityProfilePolicy,
  computeScopedCounts,
  validateProjectionContract,
  validateRequiredSurfacePlan,
  validateDistributionInventory,
  validateDistributionInventoryV2,
  validateExternalSkillPackages,
  normalizeExternalSkillPackages,
  externalSkillPackagesFingerprint,
  validateSupportingAssets,
  validateInstallationAdapters,
  validatePlatformCapabilityMatrix,
  validateInstallationLifecycleContract,
  validatePortableFrontmatterContract,
  preserveProjectionContract,
  LIFECYCLES,
  validateSkillRoutingFamilies,
  resolveSkillRoutingAlias,
  resolveSkillRoutingReference,
  validateSkillRetirements,
  resolveSkillIdentity,
  formatSkillIdentityDiagnostic,
  validateRenamedSkillNames,
} = require('../scripts/lib/distribution-inventory');
const { generateClaudeSkillRoots, compileClaudeProjection, verifyClaudeProjection } = require('../scripts/lib/claude-projection-adapter');
const {
  INTERNAL_RUNTIME_SURFACES,
  runtimeSupportSkillIds,
  validateInternalRuntimeSkills,
} = require('../scripts/lib/internal-runtime-skills');

const MANIFEST_PATH = path.join(ROOT, 'manifests', 'distribution-inventory.json');
const REQUIRED = ['claude-core', 'codex-native', 'cursor-plugin', 'agent-plugin', 'agy-plugin'];
const REQUIRED_RUNTIME = ['claude-core', 'codex-native', 'cursor-plugin', 'agent-plugin', 'agy-plugin'];
const SKILL_PATHS = ['skills/tdd-workflow', 'modules/vue-2/skills/vue-2-notes'];
const V2 = 'dhpk.distribution-inventory.v2';
const CAPABILITY_MATRIX_SCHEMA = 'dhpk.platform-capability-matrix.v1';
const PROJECTION_SCHEMA = 'dhpk.distribution-projection-contract.v1';

const clone = (value) => JSON.parse(JSON.stringify(value));
const checkedInInventory = () => clone(require('../manifests/distribution-inventory.json'));
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
// Asserts that some error matches every given pattern.
const errorsMatch = (result, ...patterns) => assert.ok(result.errors.some((e) => patterns.every((pattern) => pattern.test(e))), result.errors.join('\n'));
const validateBase = (inventory, extra = {}) =>
  validateDistributionInventory({ inventory, canonicalSkillPaths: SKILL_PATHS, canonicalModulePaths: ['modules/vue-2'], ...extra });

function baseInventory() {
  return {
    schema: 'dhpk.distribution-inventory.v1',
    lifecycles: ['promoted', 'optional', 'experimental', 'deprecated'],
    surfaces: ['claude-core', 'claude-module', 'codex-sync', 'codex-native'],
    skills: [
      { id: 'tdd', path: 'skills/tdd-workflow', lifecycle: 'promoted', surfaces: ['claude-core', 'codex-sync'] },
      { id: 'vue-2-notes', path: 'modules/vue-2/skills/vue-2-notes', lifecycle: 'optional', surfaces: ['claude-module'] },
    ],
    modules: [
      { id: 'vue-2', path: 'modules/vue-2', lifecycle: 'optional', surfaces: ['claude-module'] },
    ],
  };
}

// baseInventory() with the first skill patched.
function baseWith(patch) {
  const inventory = baseInventory();
  Object.assign(inventory.skills[0], patch);
  return inventory;
}

const oneSkill = () => ({ id: 'one', name: 'dhpk-one', path: 'skills/dhpk-one', capability_id: 'dhpk.skill.one', lifecycle: 'promoted', tier: 'core', profiles: ['core'], surfaces: ['claude-core'] });
const gitnexusRow = (stableIds) => ({
  id: 'gitnexus', owner: 'upstream',
  repository: 'https://github.com/abhigyanpatwari/GitNexus',
  policy: 'protect-existing', license_review: 'open',
  stable_ids: stableIds,
});
const laravelFamily = (overrides) => ({
  id: 'laravel', invocation_class: 'implicit-eligible', surfaces: ['claude-module'], ...overrides,
});

test('LIFECYCLES exports the four canonical states', () => {
  assert.deepStrictEqual([...LIFECYCLES].sort(), ['deprecated', 'experimental', 'optional', 'promoted']);
});

test('routing families preserve every Laravel and PHPUnit legacy identifier as one explicit router selector', () => {
  const families = [laravelFamily({
    router_id: 'php-runtime-router',
    selectors: { '5.4': 'skills/dhpk-laravel/references/5-4.md', mix: 'skills/dhpk-laravel/references/mix.md' },
    aliases: [
      { id: 'laravel-5.4-notes', selector: '5.4', invocation_class: 'implicit-eligible', surfaces: ['claude-module'] },
      { id: 'laravel-mix-notes', selector: 'mix', invocation_class: 'implicit-eligible', surfaces: ['claude-module'] },
    ],
  })];
  assert.deepStrictEqual(validateSkillRoutingFamilies({ families, skillIds: new Set(['php-runtime-router']) }).errors, []);
  assert.deepStrictEqual(resolveSkillRoutingAlias({ families, id: 'laravel-mix-notes' }), {
    familyId: 'laravel', routerId: 'php-runtime-router', selector: 'mix', reference: 'skills/dhpk-laravel/references/mix.md',
  });
});

test('routing families reject duplicate aliases, missing router targets, ambiguous selectors, unsupported surfaces, unsafe references, and invocation drift', () => {
  const families = [laravelFamily({
    router_id: 'missing', surfaces: ['wrong'],
    selectors: { '11': '../unsafe.md', '10': 'skills/not-canonical/SKILL.md' },
    aliases: [
      { id: 'legacy', selector: '11', invocation_class: 'explicit-only', surfaces: ['wrong'] },
      { id: 'legacy', selector: '10', invocation_class: 'implicit-eligible', surfaces: ['claude-module'] },
    ],
  })];
  const errors = validateSkillRoutingFamilies({
    families, skillIds: new Set(['php-runtime-router', 'legacy']),
  }).errors.join('\n');
  for (const pattern of [/missing router/, /unsupported surface/, /safe relative path/, /conflicting invocation/, /duplicate alias/]) assert.match(errors, pattern);
});

test('checked-in families resolve selectors directly while retired version IDs remain alias-free', () => {
  const inventory = require('../manifests/distribution-inventory.json');
  const expected = {
    'laravel-5.4-notes': '5.4', 'laravel-6-notes': '6', 'laravel-7-notes': '7', 'laravel-8-notes': '8',
    'laravel-9-notes': '9', 'laravel-10-notes': '10', 'laravel-11-notes': '11', 'laravel-mix-notes': 'mix',
    'phpunit-9-modern': '9', 'phpunit-10-notes': '10', 'phpunit-11-notes': '11',
  };
  assert.deepStrictEqual(validateSkillRoutingFamilies({
    families: inventory.skill_routing_families, skillIds: new Set(inventory.skills.map((skill) => skill.id)), skills: inventory.skills,
  }).errors, []);
  for (const [id, selector] of Object.entries(expected)) {
    assert.strictEqual(resolveSkillRoutingAlias({ families: inventory.skill_routing_families, id }), null, id);
    const familyId = id.startsWith('laravel-') ? 'laravel' : 'phpunit';
    const resolved = resolveSkillRoutingReference({ inventory, familyId, selector });
    assert.match(resolved, /^skills\/(?:laravel|phpunit)\/references\/[^/]+\.md$/);
  }
});

test('routing resolution fails closed for unsafe conditional references and reports stable diagnostics', () => {
  const families = [laravelFamily({
    router_id: 'php-pro',
    selectors: { '11': '../outside/SKILL.md', '10': 'skills/dhpk-laravel-10-notes/SKILL.md' },
    aliases: [
      { id: 'laravel-11-notes', selector: '11', invocation_class: 'implicit-eligible', surfaces: ['claude-module'] },
    ],
  })];
  const diagnostics = validateSkillRoutingFamilies({
    families,
    skillIds: new Set(['php-pro', 'laravel-11-notes']),
    skills: [{
      id: 'laravel',
      path: 'skills/dhpk-laravel',
      lifecycle: 'promoted',
      invocation_class: 'implicit-eligible',
      surfaces: ['claude-core'],
    }, {
      id: 'laravel-11-notes',
      legacy_names: ['laravel-11-notes'],
      path: 'skills/dhpk-laravel-11-notes',
      lifecycle: 'deprecated',
      discoveryVisible: false,
      invocation_class: 'implicit-eligible',
      surfaces: ['claude-module'],
      deprecation: {
        since: '2026-09-02',
        compatibilityWindowEnds: '2026-12-02',
        migrationNote: 'Use the Laravel family selector.',
      },
    }],
  }).errors;

  assert.deepStrictEqual(diagnostics, [
    "skill_routing_families[0].selectors.10 must target a reference below the canonical skill path 'skills/dhpk-laravel/references/' (not an alias canonical skill path)",
    'skill_routing_families[0].selectors.11 must be a safe relative path',
  ]);
  const inventory = {
    skill_routing_families: families,
    skills: [{
      id: 'laravel-11-notes',
      legacy_names: ['laravel-11-notes'],
      path: 'skills/dhpk-laravel-11-notes',
      surfaces: ['claude-module'],
    }],
  };
  assert.strictEqual(resolveSkillRoutingReference({ inventory, families, familyId: 'laravel', selector: '11' }), null);
  assert.strictEqual(resolveSkillRoutingReference({ inventory, families, id: 'laravel-11-notes' }), null);
});

test('Claude projection compiler freezes roots and inventory-view intent without filesystem writes', () => {
  const compiled = compileClaudeProjection({ inventory: baseInventory() });
  assert.strictEqual(compiled.ok, true, compiled.error && compiled.error.message);
  assert.ok(Object.isFrozen(compiled.plan));
  assert.strictEqual(compiled.plan.surface, 'claude-core');
  assert.ok(compiled.plan.entries.some((entry) => entry.stableId === 'claude:publication-roots'));
  assert.ok(compiled.plan.entries.some((entry) => entry.stableId === 'claude:inventory-view'));
  assert.deepStrictEqual(compiled.generated.roots, ['./skills/', './modules/vue-2/skills/']);
  assert.deepStrictEqual(compiled.generated.generatedSkillIds, ['tdd', 'vue-2-notes']);
});

test('Claude projection verification binds structural evidence to the compiled plan and reports root drift', () => {
  const inventory = baseInventory();
  const passing = verifyClaudeProjection({ inventory, pluginSkills: ['./skills/', './modules/vue-2/skills/'] });
  assert.strictEqual(passing.ok, true, passing.evidence && passing.evidence.diagnostics.join('\n'));
  assert.strictEqual(passing.evidence.verdict, 'PASS');
  assert.strictEqual(passing.evidence.planFingerprint, passing.plan.planFingerprint);

  const failing = verifyClaudeProjection({ inventory, pluginSkills: ['./skills/'] });
  assert.strictEqual(failing.ok, false);
  assert.strictEqual(failing.evidence.verdict, 'FAIL');
  assert.ok(failing.evidence.diagnostics.some((diagnostic) => /modules\/vue-2\/skills/.test(diagnostic)));
});

test('passes when every canonical skill/module has one valid entry', () => {
  assert.deepStrictEqual(validateBase(baseInventory()).errors, []);
});

test('validates receipt-managed supporting assets against safe repository paths', () => {
  const inv = baseInventory();
  inv.supporting_assets = [
    { id: 'prompt-defense', source: 'codex/supporting/prompt-defense.md', destination: 'dhpk/prompt-defense.md' },
  ];
  const result = validateSupportingAssets({
    inventory: inv,
    root: '/repo',
    exists: (candidate) => candidate === '/repo/codex/supporting/prompt-defense.md',
  });
  assert.deepStrictEqual(result.errors, []);
});

test('rejects duplicate, absolute, and traversal supporting asset mappings', () => {
  const inv = baseInventory();
  inv.supporting_assets = [
    { id: 'one', source: 'codex/a.md', destination: 'dhpk/a.md' },
    { id: 'one', source: 'codex/b.md', destination: 'dhpk/a.md' },
    { id: 'bad', source: '../outside.md', destination: '/tmp/outside.md' },
  ];
  const result = validateSupportingAssets({ inventory: inv, root: '/repo', exists: () => false });
  for (const pattern of [/duplicate .*id/i, /duplicate .*destination/i, /safe relative path|traversal|absolute/i, /does not exist/i]) errorsMatch(result, pattern);
});

test('requires canonical and projection digests for transformed supporting assets', () => {
  const inv = baseInventory();
  inv.supporting_assets = [{
    id: 'transformed',
    source: 'codex/supporting/asset.md',
    canonical_source: 'agent-traps/asset.md',
    canonical_digest: 'not-a-digest',
    projection_digest: '',
    destination: 'dhpk/asset.md',
  }];
  const result = validateSupportingAssets({
    inventory: inv,
    root: '/repo',
    exists: (candidate) => candidate === '/repo/codex/supporting/asset.md' || candidate === '/repo/agent-traps/asset.md',
  });
  assert.strictEqual(result.errors.filter((e) => /SHA-256 hex digest/.test(e)).length, 2, result.errors.join('\n'));
});

test('fails when a canonical skill has no lifecycle entry', () => {
  const result = validateBase(baseInventory(), { canonicalSkillPaths: [...SKILL_PATHS, 'skills/new-skill'] });
  errorsMatch(result, /skills\/new-skill/, /missing/i);
});

test('fails when a canonical module has no lifecycle entry', () => {
  const result = validateBase(baseInventory(), { canonicalModulePaths: ['modules/vue-2', 'modules/new-module'] });
  errorsMatch(result, /modules\/new-module/, /missing/i);
});

test('fails on an invalid lifecycle value', () => {
  errorsMatch(validateBase(baseWith({ lifecycle: 'bogus' })), /tdd/, /invalid lifecycle/i);
});

test('fails on an invalid surface value', () => {
  errorsMatch(validateBase(baseWith({ surfaces: ['claude-cor'] })), /tdd/, /invalid surface/i);
});

test('fails on duplicate surface membership within one entry', () => {
  errorsMatch(validateBase(baseWith({ surfaces: ['claude-core', 'claude-core'] })), /tdd/, /duplicate surface/i);
});

test('fails on a duplicate skill id across entries', () => {
  const inv = baseInventory();
  inv.skills.push({ id: 'tdd', path: 'skills/tdd-workflow', lifecycle: 'promoted', surfaces: ['claude-core'] });
  errorsMatch(validateBase(inv), /tdd/, /duplicate/i);
});

test('fails when a deprecated skill leaks into generated promoted output', () => {
  const result = validateBase(baseWith({ lifecycle: 'deprecated' }), { generatedPromotedSkillIds: ['tdd'] });
  errorsMatch(result, /tdd/, /deprecated/i, /promoted/i);
});

test('passes when a deprecated skill is correctly absent from generated promoted output and carries deprecation metadata', () => {
  const inv = baseWith({
    lifecycle: 'deprecated',
    deprecation: { since: '2026-07-27', compatibilityWindowEnds: '2026-10-27', migrationNote: 'Use vue-2-notes instead.' },
  });
  assert.deepStrictEqual(validateBase(inv, { generatedPromotedSkillIds: ['vue-2-notes'] }).errors, []);
});

test('fails when a deprecated skill has no deprecation metadata', () => {
  errorsMatch(validateBase(baseWith({ lifecycle: 'deprecated' })), /tdd/, /deprecation metadata/i);
});

test('fails when a deprecated skill has incomplete deprecation metadata', () => {
  const result = validateBase(baseWith({ lifecycle: 'deprecated', deprecation: { since: '2026-07-27' } }));
  errorsMatch(result, /tdd/, /compatibilityWindowEnds/);
  errorsMatch(result, /tdd/, /migrationNote/);
});

test('fails when deprecation metadata fields are whitespace-only strings, not just absent', () => {
  const result = validateBase(baseWith({
    lifecycle: 'deprecated',
    deprecation: { since: '   ', compatibilityWindowEnds: '2026-10-27', migrationNote: '' },
  }));
  errorsMatch(result, /tdd/, /deprecation\.since/);
  errorsMatch(result, /tdd/, /deprecation\.migrationNote/);
  assert.ok(!result.errors.some((e) => /deprecation\.compatibilityWindowEnds/.test(e)), result.errors.join('\n'));
});

test('accepts explicit portable and Cursor surface membership with capability evidence', () => {
  const inv = {
    schema: V2,
    skills: [oneSkill()],
    surface_membership: { 'agent-plugin': ['one'], 'cursor-plugin': ['one'], 'cursor-sync': ['one'] },
    portable_frontmatter: {
      allowlist: ['name', 'description', 'metadata'],
      client_owned: ['agents/openai.yaml', 'hooks'],
    },
    platform_matrix: {
      schema: CAPABILITY_MATRIX_SCHEMA,
      required_surfaces: REQUIRED,
      required_runtime_surfaces: REQUIRED_RUNTIME,
      entries: [{
        id: 'dhpk.platform.agent-plugin.skills',
        public_name: 'agent-plugin-portable-skills',
        surface: 'agent-plugin',
        source_paths: ['skills/'],
        destination: 'plugins/dhpk-agent/skills/',
        transform: 'agent-skills-frontmatter',
        fallback: 'codex-sync',
        evidence: 'NOT_RUN',
      }],
    },
  };
  assert.deepStrictEqual(validateDistributionInventory({ inventory: inv }).errors, []);
});

test('accepts only reviewed portable-family public names and keeps prefixed names for unmarked entries', () => {
  const portable = {
    schema: V2,
    skills: [{
      id: 'skill-scope', name: 'skill-scope', name_style: 'portable-family',
      path: 'skills/skill-scope', capability_id: 'dhpk.skill.skill-scope',
      invocation_class: 'implicit-eligible', lifecycle: 'promoted', tier: 'core',
      profiles: ['core'], surfaces: ['claude-core'],
    }],
  };
  const errorsAfter = (mutate) => {
    const variant = clone(portable);
    mutate(variant.skills[0]);
    return validateDistributionInventoryV2({ inventory: variant }).errors;
  };
  assert.deepStrictEqual(validateDistributionInventoryV2({ inventory: portable }).errors, []);
  assert.ok(errorsAfter((skill) => { delete skill.name_style; }).some((error) => /name.*dhpk-|portable-family/i.test(error)));
  assert.ok(errorsAfter((skill) => {
    skill.name = 'dhpk-skill-scope';
    skill.path = 'skills/dhpk-skill-scope';
  }).some((error) => /portable-family|unprefixed|reviewed/i.test(error)));
  assert.ok(errorsAfter((skill) => {
    skill.id = 'unreviewed-family';
    skill.name = 'unreviewed-family';
    skill.path = 'skills/unreviewed-family';
    skill.capability_id = 'dhpk.skill.unreviewed-family';
  }).some((error) => /portable-family|reviewed|family/i.test(error)));
});

test('v2 validation requires a closed usage contract for Codex-selected skills', () => {
  const usage = {
    display_name: 'Demo Skill',
    summary: 'Inspect a demo task with bounded read-only evidence',
    syntax: '$dhpk-demo <task>',
    input_kind: 'free-text',
    inputs: [{ id: 'task', syntax: '<task>', value_kind: 'string', required: true, summary: 'Task to inspect' }],
    invocation_class: 'implicit-eligible',
    effect_authority: 'read-only',
    actions: [],
    options: [],
    examples: [{ prompt: '$dhpk-demo inspect this task', summary: 'Inspect a demo task' }],
  };
  const inventory = {
    schema: V2,
    skills: [{
      id: 'demo',
      name: 'dhpk-demo',
      path: 'skills/dhpk-demo',
      capability_id: 'dhpk.skill.demo',
      invocation_class: 'implicit-eligible',
      lifecycle: 'promoted',
      tier: 'core',
      profiles: ['core'],
      surfaces: ['codex-native'],
      usage,
    }],
  };
  assert.deepStrictEqual(validateDistributionInventoryV2({ inventory }).errors, []);

  delete inventory.skills[0].usage;
  const missing = validateDistributionInventoryV2({ inventory });
  assert.ok(missing.errors.some((error) => /usage-contract\[demo\].*missing usage contract/i.test(error)), missing.errors.join('\n'));
});

test('validates and normalizes the external skill package ledger', () => {
  const row = gitnexusRow(['gitnexus-cli', 'gitnexus-refactoring']);
  const inventory = {
    schema: V2,
    skills: row.stable_ids.map((id) => ({
      id, name: `dhpk-${id}`, path: `skills/dhpk-${id}`,
      capability_id: `dhpk.skill.${id}`, lifecycle: 'promoted', tier: 'core',
      profiles: ['core'], surfaces: ['agent-plugin'],
    })),
    external_skill_packages: [row],
  };
  assert.deepStrictEqual(validateExternalSkillPackages({ inventory }).errors, []);
  assert.deepStrictEqual(normalizeExternalSkillPackages({ inventory }), [gitnexusRow(['gitnexus-cli', 'gitnexus-refactoring'])]);
  const reversed = clone(inventory);
  reversed.external_skill_packages[0].stable_ids.reverse();
  assert.strictEqual(
    externalSkillPackagesFingerprint({ inventory }),
    externalSkillPackagesFingerprint({ inventory: reversed }),
  );
});

test('rejects malformed external package rows and lifecycle overlap', () => {
  const inventory = {
    schema: V2,
    skills: [{ id: 'gitnexus-cli', name: 'dhpk-gitnexus-cli', path: 'skills/dhpk-gitnexus-cli' }],
    retired_skills: [{ id: 'gitnexus-cli' }],
    external_skill_packages: [{
      id: 'GitNexus', owner: 'vendor', repository: 'http://example.com',
      policy: 'replace', license_review: 'unknown', stable_ids: ['gitnexus-cli', 'missing', 'missing'], extra: true,
    }],
  };
  const errors = validateExternalSkillPackages({ inventory }).errors.join('\n');
  for (const pattern of [
    /id.*kebab|lowercase/i, /owner.*upstream/i, /HTTPS|https/i, /policy.*protect-existing/i, /license_review/i,
    /stable_ids/i, /not allowed|unknown field|extra/i, /missing.*live|canonical|unknown stable id/i, /retired|overlap/i,
  ]) assert.match(errors, pattern);
});

test('rejects unknown surface members, unsafe matrix paths, and non-portable frontmatter', () => {
  const inv = {
    schema: V2,
    skills: [oneSkill()],
    surface_membership: { 'agent-plugin': ['missing'], 'cursor-plugin': ['one'] },
    portable_frontmatter: { allowlist: ['name', 'x-client-only'], client_owned: [] },
    platform_matrix: {
      schema: CAPABILITY_MATRIX_SCHEMA,
      entries: [{
        id: 'dhpk.platform.agent-plugin.skills',
        public_name: 'skills',
        surface: 'agent-plugin',
        source_paths: ['../outside'],
        destination: 'plugins/dhpk-agent/skills/',
        transform: 'copy',
        fallback: 'none',
        evidence: 'UNKNOWN',
      }],
    },
  };
  const result = validateDistributionInventory({ inventory: inv });
  for (const pattern of [/unknown stable id/, /safe relative paths/, /non-portable field/, /evidence/]) errorsMatch(result, pattern);
  assert.ok(validatePlatformCapabilityMatrix(inv.platform_matrix).errors.length > 0);
  assert.ok(validatePortableFrontmatterContract(inv.portable_frontmatter).errors.length > 0);
});

test('inventory bootstrap preserves projection contracts on regeneration', () => {
  const generated = { schema: V2, skills: [], modules: [], surfaces: ['codex-native'] };
  const existing = {
    surfaces: ['codex-native', 'agent-plugin', 'cursor-plugin'],
    surface_membership: { 'agent-plugin': ['stable'], 'cursor-plugin': ['stable'] },
    platform_matrix: { schema: CAPABILITY_MATRIX_SCHEMA, entries: [] },
    portable_frontmatter: { allowlist: ['name'], client_owned: ['agents/openai.yaml'] },
    projection_contract: { schema: PROJECTION_SCHEMA },
    installation_contract: {
      schema: 'dhpk.installation-lifecycle.v1',
      operations: ['plan', 'install', 'verify', 'update', 'uninstall', 'status'],
      surfaces: { 'codex-sync': { adapter: 'scripts/hooks/install-codex-skills.sh', support_tier: 'supported', operations: { plan: 'READ_ONLY', install: 'ADAPTER', verify: 'READ_ONLY', update: 'ADAPTER', uninstall: 'ADAPTER', status: 'READ_ONLY' } } },
    },
  };
  const merged = preserveProjectionContract(generated, existing);
  for (const key of ['surfaces', 'surface_membership', 'platform_matrix', 'portable_frontmatter', 'projection_contract', 'installation_contract']) {
    assert.deepStrictEqual(merged[key], existing[key]);
  }
});

test('inventory regeneration preserves the external package ledger', () => {
  const generated = { schema: V2, skills: [], modules: [] };
  const existing = { external_skill_packages: [gitnexusRow(['gitnexus-cli'])] };
  const merged = preserveProjectionContract(generated, existing);
  assert.deepStrictEqual(merged.external_skill_packages, existing.external_skill_packages);
});

test('installation lifecycle contract requires the exact surface and operation matrix', () => {
  const contract = checkedInInventory().installation_contract;
  assert.deepStrictEqual(validateInstallationLifecycleContract(contract).errors, []);

  const missing = clone(contract);
  delete missing.surfaces.cursor;
  assert.ok(validateInstallationLifecycleContract(missing).errors.some((error) => /missing 'cursor'/i));

  const extra = clone(contract);
  extra.surfaces.claude.operations.typo = 'BLOCKED';
  assert.ok(validateInstallationLifecycleContract(extra).errors.some((error) => /unsupported operation 'typo'/i));
});

test('installation adapters must exist in the checkout', () => {
  const inventory = checkedInInventory();
  assert.deepStrictEqual(validateInstallationAdapters({ inventory, root: ROOT }).errors, []);
  inventory.installation_contract.surfaces.cursor.adapter = 'scripts/missing-installation-adapter.js';
  const { errors } = validateInstallationAdapters({ inventory, root: ROOT });
  assert.match(errors.join('\n'), /cursor\.adapter.*missing-installation-adapter\.js.*does not exist/);
});

// Merged from tests/distribution-scoped-counts.test.js. The fixture and
// literal outcomes keep each published count tied to its intended scope.
function fixtureInventory() {
  return {
    skills: [
      { id: 'a', path: 'skills/a', lifecycle: 'promoted', surfaces: ['claude-core'] },
      { id: 'b', path: 'skills/b', lifecycle: 'promoted', surfaces: ['claude-core', 'codex-sync'] },
      { id: 'c', path: 'modules/x/skills/c', lifecycle: 'optional', surfaces: ['claude-module'] },
      { id: 'd', path: 'modules/x/skills/d', lifecycle: 'experimental', surfaces: ['claude-module'] },
      { id: 'e', path: 'skills/e', lifecycle: 'deprecated', surfaces: ['claude-core'] },
    ],
    modules: [{ id: 'x', path: 'modules/x', lifecycle: 'optional', surfaces: ['claude-module'] }],
  };
}

test('computes independent canonical/promoted-core/optional/experimental/deprecated counts', () => {
  const counts = computeScopedCounts(fixtureInventory());
  for (const [key, expected] of Object.entries({ canonical: 5, promotedCore: 2, optional: 1, experimental: 1, deprecated: 1 })) {
    assert.strictEqual(counts[key], expected);
  }
});

test('Claude-published count excludes deprecated (host still lists the root, but the count is the inventory-derived intent)', () => {
  assert.strictEqual(computeScopedCounts(fixtureInventory()).claudePublished, 4);
});

test('Claude-published count is the same inventory-derived set used by structural verification', () => {
  const inventory = fixtureInventory();
  const counts = computeScopedCounts(inventory);
  const generated = verifyClaudeProjection({ inventory, pluginSkills: ['./skills/', './modules/x/skills/'] });
  assert.strictEqual(generated.ok, true, generated.evidence && generated.evidence.diagnostics.join('\n'));
  assert.deepStrictEqual(generated.generated.generatedSkillIds, ['a', 'b', 'c', 'd']);
  assert.strictEqual(counts.claudePublished, 4);
  assert.strictEqual(generated.generated.generatedSkillIds.length, counts.claudePublished);
});

test('Codex-published count is the codex-sync/codex-native surface count, distinct from promoted-core', () => {
  assert.strictEqual(computeScopedCounts(fixtureInventory()).codexPublished, 1);
});

test('module lifecycle counts are computed with the same rigor as skill lifecycle counts', () => {
  const inv = fixtureInventory();
  inv.modules.push(
    { id: 'y', path: 'modules/y', lifecycle: 'experimental', surfaces: ['claude-module'] },
    {
      id: 'z',
      path: 'modules/z',
      lifecycle: 'deprecated',
      surfaces: ['claude-module'],
      deprecation: { since: '2026-01-01', compatibilityWindowEnds: '2026-04-01', migrationNote: 'retired' },
    }
  );
  const counts = computeScopedCounts(inv);
  assert.strictEqual(counts.optionalModules, 1);
  assert.strictEqual(counts.experimentalModules, 1);
  assert.strictEqual(counts.deprecatedModules, 1);
});

test('against the real checked-in inventory, canonical and scoped counts remain independently derived', () => {
  const inventory = readJson(MANIFEST_PATH);
  const counts = computeScopedCounts(inventory);
  assert.strictEqual(counts.canonical, inventory.skills.length);
  assert.strictEqual(counts.promotedCore + counts.optional + counts.experimental + counts.deprecated, counts.canonical);
});

test('checked-in inventory declares a complete projection contract', () => {
  const inventory = readJson(MANIFEST_PATH);
  const result = validateDistributionInventory({ inventory });
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
  assert.strictEqual(inventory.projection_contract.schema, PROJECTION_SCHEMA);
  for (const surface of ['agent-plugin', 'cursor-plugin', 'codex-native']) {
    const policy = inventory.projection_contract.surfaces[surface].selection_policy;
    assert.ok(policy && typeof policy === 'object', `${surface} selection policy is required`);
    assert.ok(typeof policy.source === 'string' && policy.source.length > 0);
    assert.ok(Array.isArray(policy.precedence) && policy.precedence.length > 0);
  }
});

test('projection contract rejects missing surfaces, unsupported links, and invalid stages', () => {
  const result = validateProjectionContract({
    schema: PROJECTION_SCHEMA,
    compiler: { id: 'distribution-compiler', version: '1' },
    symlink_policies: ['absolute'],
    surfaces: {
      'agent-plugin': { adapter: 'agent-plugin', owner: 'agent-plugin', symlink_policy: 'absolute', verification_stages: ['runtime'] },
    },
  });
  assert.ok(result.errors.some((error) => /unsupported policy/.test(error)));
  assert.ok(result.errors.some((error) => /missing.*codex-sync/.test(error)));
  assert.ok(result.errors.some((error) => /unsupported stage/.test(error)));
});

test('projection contract rejects missing, unknown, conflicting, and broadened selection policies', () => {
  const base = {
    schema: PROJECTION_SCHEMA,
    compiler: { id: 'distribution-compiler', version: '1' },
    symlink_policies: ['forbid'],
    surfaces: {},
  };
  for (const surface of ['claude-core', 'claude-module', 'codex-sync', 'codex-native', 'agent-plugin', 'cursor-plugin', 'cursor-sync', 'agy-plugin']) {
    base.surfaces[surface] = {
      adapter: surface,
      owner: surface,
      symlink_policy: 'forbid',
      verification_stages: ['structural'],
    };
  }
  const withPolicy = (surface, selectionPolicy) => {
    const variant = clone(base);
    variant.surfaces[surface].selection_policy = selectionPolicy;
    return validateProjectionContract(variant);
  };
  assert.ok(validateProjectionContract(base).errors.some((error) => /selection_policy/.test(error)));

  const unknownResult = withPolicy('agent-plugin', { source: 'ambient-directory', precedence: ['ambient-directory'] });
  assert.ok(unknownResult.errors.some((error) => /unsupported selection policy source/.test(error)));

  const conflictingResult = withPolicy('agent-plugin', { source: 'surface_membership', precedence: ['surface_membership', 'surface_membership'] });
  assert.ok(conflictingResult.errors.some((error) => /duplicate|conflicting.*precedence/.test(error)));

  const broadenedResult = withPolicy('codex-native', { source: 'entry_surfaces', precedence: ['surface_membership', 'entry_surfaces'] });
  assert.ok(broadenedResult.errors.some((error) => /entry_surfaces.*precedence|broaden/.test(error)));
});

// Shared CLI support is distributed as supporting assets for native roles;
// Flow Drive is not a runtime owner or internal runtime Skill.
test('Flow Drive remains a native entry without owning a shared runtime closure', () => {
  const inventory = checkedInInventory();
  const retiredIds = ['agy-fast-worker', 'cli-dispatch-context', 'cli-transport', 'codex-bridge'];
  for (const id of retiredIds) assert.ok(!inventory.skills.some((skill) => skill.id === id), id);
  const entry = inventory.skills.find((skill) => skill.id === 'flow-drive');
  assert.ok(entry);
  const source = path.join(ROOT, entry.path);
  assert.deepStrictEqual(fs.readdirSync(source).sort(), ['SKILL.md', 'agents', 'distribution.yaml', 'references', 'scripts']);
  assert.deepStrictEqual(fs.readdirSync(path.join(source, 'scripts')), ['plan-tickets.js']);
  assert.deepStrictEqual(readJson(source, 'distribution.yaml').resource_copies, []);
  const validation = validateDistributionInventory({ inventory });
  assert.deepStrictEqual(validation.errors, [], validation.errors.join('\n'));
  const generated = generateClaudeSkillRoots(inventory);
  assert.ok(generated.generatedSkillIds.includes('flow-drive'));
  for (const id of retiredIds) assert.ok(!generated.registeredSkillIds.includes(id), id);

  for (const surface of ['agent-plugin', 'cursor-plugin', 'codex-native']) {
    assert.deepStrictEqual(
      inventory.internal_runtime_skills[surface],
      [],
      `${surface} must use generated shared supporting assets rather than a runtime Skill`,
    );
  }
  assert.deepStrictEqual(inventory.internal_runtime_skills['agy-plugin'], ['flow-guide'],
    'AGY must explicitly carry the flow-guide runtime closure');

  const unknownSupport = clone(inventory);
  unknownSupport.internal_runtime_skills['agent-plugin'] = ['missing-runtime'];
  const invalid = validateDistributionInventory({ inventory: unknownSupport });
  assert.ok(invalid.errors.some((error) => error.includes("internal_runtime_skills.agent-plugin references unknown stable id 'missing-runtime'")));
});

// Merged from tests/internal-runtime-skills.test.js.

test('resolves declared runtime support without making it an invokable selection', () => {
  const source = checkedInInventory();
  assert.deepStrictEqual(INTERNAL_RUNTIME_SURFACES, ['agent-plugin', 'cursor-plugin', 'agy-plugin', 'codex-native']);
  assert.deepStrictEqual(runtimeSupportSkillIds(source, 'agent-plugin'), []);
  assert.deepStrictEqual(runtimeSupportSkillIds(source, 'cursor-plugin'), []);
  assert.deepStrictEqual(runtimeSupportSkillIds(source, 'agy-plugin'), ['flow-guide']);
  assert.deepStrictEqual(runtimeSupportSkillIds(source, 'codex-native'), []);
});

test('rejects malformed and unsupported runtime-support declarations', () => {
  const duplicate = checkedInInventory();
  duplicate.internal_runtime_skills['agent-plugin'] = ['flow-guide', 'flow-guide'];
  assert.throws(() => runtimeSupportSkillIds(duplicate, 'agent-plugin'), /duplicate stable id/);

  const unsupported = checkedInInventory();
  unsupported.internal_runtime_skills['unsupported-surface'] = ['flow-guide'];
  const validation = validateInternalRuntimeSkills({ inventory: unsupported });
  assert.ok(validation.errors.some((error) => error.includes("unsupported surface 'unsupported-surface'")));
});

// Merged from tests/harness-platform-matrix.test.js.
// RED-first contract tests for harness-facade-receipt-contract task 3.3.
// The inventory platform matrix is the required-surface SSOT; projection
// contracts and consumer evidence remain separate boundaries.

function matrix(overrides = {}) {
  return {
    schema: CAPABILITY_MATRIX_SCHEMA,
    required_surfaces: [...REQUIRED],
    required_runtime_surfaces: [...REQUIRED_RUNTIME],
    entries: [],
    ...overrides,
  };
}

function projectionContract() {
  const surfaces = Object.fromEntries(REQUIRED.map((surface) => [surface, {
    adapter: surface,
    owner: surface,
    symlink_policy: 'forbid',
    verification_stages: ['structural', 'package', 'consumer-runtime'],
  }]));
  return {
    schema: PROJECTION_SCHEMA,
    compiler: { id: 'distribution-compiler', version: '1' },
    symlink_policies: ['forbid'],
    surfaces,
  };
}

test('checked-in installation contract has no project sync surface and names no retired installer', () => {
  const { surfaces } = checkedInInventory().installation_contract;
  assert.strictEqual(surfaces['codex-sync'], undefined);
  assert.strictEqual(surfaces.cursor.adapter, 'scripts/build/build.js');
  assert.ok(!Object.values(surfaces.cursor.operations).includes('ADAPTER'), JSON.stringify(surfaces.cursor.operations));
  assert.strictEqual(surfaces['agy-plugin'].adapter, 'scripts/lib/agy-plugin-install.js');
});

test('checked-in inventory owns the five canonical required surfaces and projection contracts', () => {
  assert.deepStrictEqual(REQUIRED_SURFACES, REQUIRED);
  const inventory = readJson(MANIFEST_PATH);
  assert.deepStrictEqual(inventory.surfaces.slice(-4), ['agent-plugin', 'cursor-plugin', 'cursor-sync', 'agy-plugin']);
  for (const surface of ['agent-plugin', 'cursor-plugin', 'cursor-sync', 'agy-plugin']) {
    assert.ok(Array.isArray(inventory.surface_membership[surface]));
  }
  const platform = (id) => inventory.platform_matrix.entries.find((entry) => entry.id === id);
  const agentSkills = platform('dhpk.platform.agent-plugin.skills');
  const cursorSkills = platform('dhpk.platform.cursor-plugin.skills');
  const agy = platform('dhpk.platform.agy-plugin.native');
  assert.strictEqual(inventory.platform_matrix.schema, CAPABILITY_MATRIX_SCHEMA);
  assert.ok(inventory.platform_matrix.entries.length >= 5);
  assert.strictEqual(agentSkills.projection_mode, 'owner');
  assert.strictEqual(cursorSkills.projection_mode, 'shared');
  assert.strictEqual(cursorSkills.shared_surface, 'agent-plugin');
  assert.strictEqual(cursorSkills.destination, 'plugins/dhpk-agent/skills/');
  assert.strictEqual(agy.surface, 'agy-plugin');
  assert.strictEqual(agy.destination, 'plugins/dhpk-agy/');
  assert.ok(inventory.portable_frontmatter.allowlist.includes('metadata'));
  assert.ok(inventory.portable_frontmatter.client_owned.includes('agents/openai.yaml'));
  assert.deepStrictEqual(inventory.platform_matrix.required_surfaces, REQUIRED);
  assert.deepStrictEqual(inventory.platform_matrix.required_runtime_surfaces, REQUIRED_RUNTIME);
  const result = validateRequiredSurfacePlan({ inventory, fullRelease: true });
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
  assert.deepStrictEqual(result.requiredRuntimeSurfaces, REQUIRED_RUNTIME);
});

test('generated Agent and Cursor manifests and provenance match inventory selections', () => {
  const agentRoot = builtPackage('agent-plugin');
  const cursorRoot = builtPackage('cursor-plugin');
  const agent = readJson(agentRoot, 'plugin.json');
  const cursor = readJson(cursorRoot, '.cursor-plugin/plugin.json');
  const marketplace = readJson(cursorRoot, '.cursor-plugin/marketplace.json');
  assert.strictEqual(agent.name, 'dhpk');
  assert.strictEqual(cursor.name, 'dhpk-cursor');
  assert.strictEqual(cursor.hooks, './hooks/hooks.json');
  const cursorProvenance = readJson(cursorRoot, 'provenance.json');
  assert.strictEqual(cursorProvenance.skillProjectionMode, 'shared');
  assert.deepStrictEqual(cursorProvenance.selectedSkillIds, []);
  assert.strictEqual(cursor.skills, undefined);
  assert.ok(!fs.existsSync(path.join(cursorRoot, 'skills')));
  assert.strictEqual(cursorProvenance.sharedSkillSurface, 'agent-plugin');
  assert.strictEqual(cursorProvenance.sharedSkillSource, 'plugins/dhpk-agent/skills/');
  const agentProvenance = readJson(agentRoot, 'provenance.json');
  assert.deepStrictEqual(cursorProvenance.sharedSkillIds, agentProvenance.marketplacePublication.publicEntryIds);
  for (const name of cursorProvenance.sharedSkillNames) {
    assert.ok(fs.existsSync(path.join(agentRoot, 'skills', name, 'SKILL.md')), name);
  }
  assert.strictEqual(marketplace.plugins.length, 1);
  assert.strictEqual(marketplace.plugins[0].source, '.');
});

test('generated Agent, Cursor, and AGY package Markdown links resolve within their packages', () => {
  for (const packageRoot of [builtPackage('agent-plugin'), builtPackage('cursor-plugin'), builtPackage('agy-plugin')]) {
    const broken = [];
    const walk = (directory) => {
      for (const entry of fs.readdirSync(path.resolve(ROOT, directory), { withFileTypes: true })) {
        const relative = path.join(directory, entry.name);
        const absolute = path.resolve(ROOT, relative);
        if (entry.isDirectory()) walk(relative);
        else if (/\.md$/i.test(entry.name)) {
          const content = fs.readFileSync(absolute, 'utf8');
          for (const match of content.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
            const target = match[1].trim();
            if (!target || target.startsWith('#') || /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/)/.test(target)) continue;
            const pathPart = target.split('#', 1)[0].trim();
            if (pathPart && !fs.existsSync(path.resolve(path.dirname(absolute), pathPart))) {
              broken.push(relative + ' -> ' + target);
            }
          }
        }
      }
    };
    walk(packageRoot);
    assert.deepStrictEqual(broken, [], packageRoot + ' has broken links: ' + broken.join(', '));
  }
});

test('platform matrix rejects missing, duplicate, unknown, and reordered required lists', () => {
  for (const required_surfaces of [
    undefined,
    [...REQUIRED.slice(0, -1), 'agy-plugin', 'agy-plugin'],
    [...REQUIRED.slice(0, -1), 'unknown-surface'],
    [...REQUIRED].reverse(),
  ]) {
    const result = validatePlatformCapabilityMatrix(matrix({ required_surfaces }), { requireRequiredSurfaces: true });
    assert.ok(result.errors.length > 0, JSON.stringify(required_surfaces));
    assert.match(result.errors.join('\n'), /required_surfaces|duplicate|unknown|canonical|order/i);
  }
});

test('required surface plan rejects incomplete or foreign full-release lists and allows declared subsets only as scoped', () => {
  const inventory = { platform_matrix: matrix(), projection_contract: projectionContract() };
  const plan = (requiredSurfaces, fullRelease) => validateRequiredSurfacePlan({ inventory, requiredSurfaces, fullRelease });
  assert.ok(plan(REQUIRED.slice(0, -1), true).errors.length > 0);

  const foreign = plan([...REQUIRED.slice(0, -1), 'foreign-surface'], true);
  assert.ok(foreign.errors.length > 0);
  assert.match(foreign.errors.join('\n'), /unknown|canonical|required/i);

  assert.deepStrictEqual(plan(['agent-plugin', 'cursor-plugin'], false).errors, []);
});

test('required surfaces must have matching projection contracts', () => {
  const contract = projectionContract();
  delete contract.surfaces['agy-plugin'];
  const result = validateRequiredSurfacePlan({
    inventory: { platform_matrix: matrix(), projection_contract: contract },
    fullRelease: true,
  });
  assert.ok(result.errors.some((error) => /agy-plugin.*projection|projection.*agy-plugin/i.test(error)), result.errors.join('\n'));
});

test('required runtime surfaces are an ordered subset and exclude cursor-sync', () => {
  for (const required_runtime_surfaces of [
    undefined,
    [...REQUIRED_RUNTIME.slice(0, -1), 'agy-plugin', 'agy-plugin'],
    ['cursor-sync', ...REQUIRED_RUNTIME.slice(1)],
    ['agent-plugin', 'codex-native', 'claude-core', 'cursor-plugin', 'agy-plugin'],
    [...REQUIRED_RUNTIME.slice(0, -1)],
  ]) {
    const result = validatePlatformCapabilityMatrix(matrix({ required_runtime_surfaces }), { requireRequiredSurfaces: true });
    assert.ok(result.errors.length > 0, JSON.stringify(required_runtime_surfaces));
    assert.match(result.errors.join('\n'), /required_runtime_surfaces|duplicate|cursor-sync|canonical|order|include/i);
  }
});

function retirementRow(id, replacements) {
  return {
    id, name: `dhpk-${id}`, canonicalPath: `skills/dhpk-${id}`,
    priorSurfaces: ['claude-core'], retiredIn: '0.65.0', reasonCode: 'scope-retirement',
    replacements, rollback: { release: '0.64.4' },
  };
}

test('historical retirement replacements may lead through a later retirement without changing ledger evidence', () => {
  const inventory = {
    skills: [],
    retired_skills: [
      retirementRow('old-audit', [{ kind: 'skill', id: 'audit', mode: 'health' }]),
      retirementRow('audit', [{ kind: 'model-default' }]),
    ],
  };
  const before = JSON.stringify(inventory);
  assert.deepStrictEqual(validateSkillRetirements({ inventory }).errors, []);
  const resolution = resolveSkillIdentity({ inventory, identifier: 'old-audit' });
  assert.strictEqual(resolution.state, 'retired');
  assert.deepStrictEqual(resolution.replacements, [{ kind: 'skill', id: 'audit', mode: 'health' }]);
  const diagnostic = formatSkillIdentityDiagnostic({ inventory, resolution });
  assert.match(diagnostic, /use model-default guidance/);
  assert.doesNotMatch(diagnostic, /skill dhpk-audit|\(health\)/);
  assert.strictEqual(JSON.stringify(inventory), before);
});

test('retirement diagnostics resolve branches to active skills and external terminal guidance', () => {
  const inventory = {
    skills: [{ id: 'retained', name: 'retained' }],
    retired_skills: [
      retirementRow('old', [{ kind: 'skill', id: 'middle' }]),
      retirementRow('middle', [
        { kind: 'skill', id: 'retained', mode: 'check' },
        { kind: 'external-skill', id: 'upstream' },
      ]),
    ],
  };
  assert.deepStrictEqual(validateSkillRetirements({ inventory }).errors, []);
  const diagnostic = formatSkillIdentityDiagnostic({ inventory, resolution: resolveSkillIdentity({ inventory, identifier: 'old' }) });
  assert.match(diagnostic, /use skill retained \(check\), external-skill upstream/);
  assert.doesNotMatch(diagnostic, /skill dhpk-middle/);
});

test('retirement chains reject dangling successors and cycles before supplying guidance', () => {
  for (const [rows, expected] of [
    [[retirementRow('old', [{ kind: 'skill', id: 'missing' }])], /active or retired skill|dangling/i],
    [[retirementRow('old', [{ kind: 'skill', id: 'old' }])], /cycle/i],
    [[retirementRow('old', [{ kind: 'skill', id: 'middle' }]), retirementRow('middle', [{ kind: 'skill', id: 'old' }])], /cycle/i],
  ]) {
    const inventory = { skills: [], retired_skills: rows };
    assert.match(validateSkillRetirements({ inventory }).errors.join('\n'), expected);
    assert.deepStrictEqual(resolveSkillIdentity({ inventory, identifier: 'old' }), { state: 'unknown', identifier: 'old' });
  }
});

test('retirement chains reject excessive depth instead of recursing without a bound', () => {
  const inventory = {
    skills: [],
    retired_skills: Array.from({ length: 66 }, (_, index) => retirementRow(`old-${index}`,
      index === 65 ? [{ kind: 'model-default' }] : [{ kind: 'skill', id: `old-${index + 1}` }])),
  };
  assert.match(validateSkillRetirements({ inventory }).errors.join('\n'), /depth|too long|limit/i);
});

test('collection policy accepts a single declared common collection while historical policies remain readable', () => {
  const inventory = {
    skills: [{ id: 'flow-guide', tier: 'core' }],
    profile_policy: {
      version: 'dhpk.capability-bundle-selection.v1', required_core_ids: ['flow-guide'],
      profiles: { common: { selection: 'declared-common' } },
    },
  };
  assert.deepStrictEqual(validateCapabilityProfilePolicy({ inventory }).errors, []);
  inventory.profile_policy.profiles = {
    minimal: { selection: 'required-core' }, full: { selection: 'module-closure' },
    'compat-v1': { selection: 'predecessor-compatible-stable-ids' },
  };
  assert.deepStrictEqual(validateCapabilityProfilePolicy({ inventory }).errors, []);
});

test('collection policy rejects an empty or malformed declared collection', () => {
  const inventory = {
    skills: [{ id: 'flow-guide', tier: 'core' }],
    profile_policy: {
      version: 'dhpk.capability-bundle-selection.v1', required_core_ids: ['flow-guide'], profiles: {},
    },
  };
  assert.match(validateCapabilityProfilePolicy({ inventory }).errors.join('\n'), /profiles.*non-empty/);
  inventory.profile_policy.profiles = { common: { selection: '' } };
  assert.match(validateCapabilityProfilePolicy({ inventory }).errors.join('\n'), /common.*selection.*non-empty/);
});

test('final eight public names preserve identity and require the protected rename ledger', () => {
  const inventory = require('../manifests/distribution-inventory.json');
  const names = {
    'deploy-list': 'deploy-list',
    'feature-verify': 'feature-verify',
    'issue-analyze': 'issue-analyze',
    'project-audit': 'project-audit',
    'repo-intake': 'repo-intake',
    'openspec-artifact-guard': 'openspec-artifact-guard',
    'legacy-code-characterization': 'legacy-characterization-tests',
    'vue-2-notes': 'vue-2-notes',
  };
  for (const [id, name] of Object.entries(names)) {
    const skill = inventory.skills.find(entry => entry.id === id);
    assert.strictEqual(skill.name, name);
    assert.strictEqual(skill.path, `skills/${name}`);
    assert.match(fs.readFileSync(path.join(ROOT, skill.path, 'SKILL.md'), 'utf8'), /dhpk-name-style: portable-skill/);
    assert.deepStrictEqual(inventory.renamed_skill_names.find(entry => entry.id === id), {
      id, oldName: `dhpk-${name}`, oldPath: `skills/dhpk-${name}`,
      newName: name, newPath: `skills/${name}`, // dhpk:historical-version-fixture
      rollback: { release: '0.67.0' }, // dhpk:historical-version-fixture
    });
    const missing = structuredClone(inventory);
    missing.renamed_skill_names = missing.renamed_skill_names.filter(entry => entry.id !== id);
    assert.ok(validateRenamedSkillNames({ inventory: missing }).errors.some(error => error.includes(id)));
    const wrong = structuredClone(inventory);
    wrong.renamed_skill_names.find(entry => entry.id === id).rollback.release = '0.66.0';
    assert.ok(validateRenamedSkillNames({ inventory: wrong }).errors.some(error => error.includes(id)));
  }
});

run('distribution-inventory-validate');
