'use strict';

// RED contracts for scope-default-workflow-capability-bundles.  The fixture is
// intentionally small but keeps the inventory/profile/retirement boundaries
// used by the production manifests.

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const selection = require('../scripts/lib/capability-bundle-selection');
const { computeProfileProjectionSets } = require('../scripts/lib/profile-projection-sets');

const CORE_IDS = Object.freeze([
  'core-01', 'core-02', 'core-03', 'core-04', 'core-05',
  'core-06', 'core-07', 'core-08', 'core-09',
]);

function fixture() {
  const skills = CORE_IDS.map((id) => ({
    id,
    name: `dhpk-${id}`,
    path: `skills/dhpk-${id}`,
    lifecycle: 'promoted',
    tier: 'core',
    profiles: ['core'],
    surfaces: ['claude-profile', 'agent-plugin', 'cursor-plugin', 'agy-plugin', 'codex-native'],
  }));
  skills.push(
    {
      id: 'module-a-skill', name: 'dhpk-module-a', path: 'skills/dhpk-module-a', lifecycle: 'optional', tier: 'optional',
      profiles: ['module-a'], surfaces: ['claude-profile', 'agent-plugin', 'cursor-plugin', 'agy-plugin', 'codex-native'],
    },
    {
      id: 'module-b-skill', name: 'dhpk-module-b', path: 'skills/dhpk-module-b', lifecycle: 'optional', tier: 'optional',
      profiles: ['module-b'], surfaces: ['claude-profile', 'cursor-plugin'],
    },
    {
      id: 'unavailable-skill', name: 'dhpk-unavailable', path: 'skills/dhpk-unavailable', lifecycle: 'optional', tier: 'optional',
      profiles: ['module-a'], surfaces: ['claude-profile'],
    },
    {
      id: 'runtime-support', name: 'dhpk-runtime-support', path: 'skills/dhpk-runtime-support', lifecycle: 'optional', tier: 'optional',
      profiles: ['core'], surfaces: ['claude-profile', 'agent-plugin'], invokable: false,
    },
  );
  return {
    inventory: {
      schema: 'dhpk.distribution-inventory.v2',
      skills,
      modules: [],
      required_core_ids: CORE_IDS.slice(),
      surface_membership: {
        'claude-profile': skills.map((entry) => entry.id),
        'agent-plugin': skills.filter((entry) => entry.surfaces.includes('agent-plugin')).map((entry) => entry.id),
        'cursor-plugin': skills.filter((entry) => entry.surfaces.includes('cursor-plugin')).map((entry) => entry.id),
        'agy-plugin': skills.filter((entry) => entry.surfaces.includes('agy-plugin')).map((entry) => entry.id),
        'codex-native': CORE_IDS.slice(0, 3).concat('module-a-skill'),
      },
      retired_skills: [{
        id: 'retired-id', name: 'dhpk-retired', canonicalPath: 'skills/dhpk-retired',
        priorSurfaces: ['claude-profile'], retiredIn: '0.46.1', reasonCode: 'retired', replacements: [], rollback: { release: '0.46.1' },
      }],
    },
    profiles: {
      version: 1,
      profiles: {
        common: { modules: ['module-a'], skillIds: CORE_IDS.concat(['module-a-skill']) },
        minimal: { modules: [], skillIds: CORE_IDS.slice() },
        full: { modules: ['module-a'], skillIds: CORE_IDS.concat(['module-a-skill']), excludes: { 'module-b': 'conflict' } },
        'compat-v1': { modules: [], skillIds: skills.filter((entry) => entry.invokable !== false).map((entry) => entry.id) },
      },
    },
    moduleCatalog: { modules: [{ id: 'module-a', requires: [] }, { id: 'module-b', requires: [] }] },
  };
}

function resolve(input = {}) {
  const source = fixture();
  return selection.resolveCapabilitySelection({
    inventory: source.inventory,
    profiles: source.profiles,
    moduleCatalog: source.moduleCatalog,
    surface: 'claude-profile',
    ...input,
  });
}

test('fixture declares nine minimal IDs, conflict-aware full inputs, and compat-v1 invokable live IDs', () => {
  const source = fixture();
  assert.strictEqual(source.profiles.profiles.minimal.skillIds.length, 9);
  assert.deepStrictEqual(source.profiles.profiles.minimal.skillIds, CORE_IDS);
  assert.deepStrictEqual(source.profiles.profiles.full.excludes, { 'module-b': 'conflict' });
  assert.strictEqual(source.profiles.profiles['compat-v1'].skillIds.length, source.inventory.skills.filter((entry) => entry.invokable !== false).length);
});

test('omitted profile selects the common collection', () => {
  const result = resolve();
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  assert.strictEqual(result.value.profileId, 'common');
  assert.deepStrictEqual(result.value.selectedStableIds, CORE_IDS.concat(['module-a-skill']).sort());
});

test('general selection cannot expose profiles stored only for historical receipts', () => {
  const source = fixture();
  const profiles = {
    profiles: { common: { modules: [], skillIds: CORE_IDS.slice() } },
    legacy_profiles: { minimal: { modules: [], skillIds: CORE_IDS.slice() } },
  };
  const result = selection.resolveCapabilitySelection({
    inventory: source.inventory,
    profiles,
    moduleCatalog: source.moduleCatalog,
    profileId: 'minimal',
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'UNKNOWN_PROFILE');
});

test('host projection sets include common and omit historical profiles', () => {
  const root = path.join(__dirname, '..');
  const inventory = JSON.parse(fs.readFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const profiles = JSON.parse(fs.readFileSync(path.join(root, 'manifests', 'install-profiles.json'), 'utf8'));
  const moduleCatalog = JSON.parse(fs.readFileSync(path.join(root, 'manifests', 'module-catalog.json'), 'utf8'));
  const projection = computeProfileProjectionSets({ inventory, profiles, moduleCatalog });
  assert.ok(Object.hasOwn(projection.profiles, 'common'));
  assert.ok(Object.hasOwn(projection.profiles, 'legacy-php-yii'));
  for (const id of ['minimal', 'full', 'compat-v1', 'codex-native']) {
    assert.ok(!Object.hasOwn(projection.profiles, id), `${id} must not be an active projection profile`);
  }
});

test('minimal resolves exactly nine required core IDs', () => {
  const result = resolve({ profileId: 'minimal' });
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  assert.deepStrictEqual(result.value.selectedStableIds, CORE_IDS);
  assert.strictEqual(result.value.selectionMode, 'profile');
});

test('full preserves conflict-aware module semantics and is not the complete catalog', () => {
  const result = resolve({ profileId: 'full' });
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  assert.ok(result.value.selectedStableIds.includes('module-a-skill'));
  assert.ok(!result.value.selectedStableIds.includes('module-b-skill'));
  assert.ok(result.value.selectedStableIds.length < fixture().inventory.skills.length);
});

test('compat-v1 resolves every non-retired invokable stable ID in deterministic order', () => {
  const result = resolve({ profileId: 'compat-v1' });
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  assert.deepStrictEqual(result.value.selectedStableIds, fixture().inventory.skills
    .filter((entry) => entry.invokable !== false).map((entry) => entry.id).sort());
  assert.ok(!result.value.selectedStableIds.includes('runtime-support'));
  assert.strictEqual(result.value.compatibilityMode, 'compat-v1');
});

test('valid repeated skill overlay is additive and does not mutate profile definitions', () => {
  const source = fixture();
  const before = JSON.stringify(source.profiles);
  const result = selection.resolveCapabilitySelection({
    inventory: source.inventory, profiles: source.profiles, moduleCatalog: source.moduleCatalog,
    profileId: 'minimal', surface: 'agent-plugin', skillIds: ['module-a-skill', 'module-a-skill'],
  });
  assert.strictEqual(result.ok, false, 'duplicate overlay must fail closed');
  assert.strictEqual(JSON.stringify(source.profiles), before);

  const valid = selection.resolveCapabilitySelection({
    inventory: source.inventory, profiles: source.profiles, moduleCatalog: source.moduleCatalog,
    profileId: 'minimal', surface: 'agent-plugin', skillIds: ['module-a-skill'],
  });
  assert.strictEqual(valid.ok, true, valid.error && valid.error.message);
  assert.deepStrictEqual(valid.value.selectedStableIds, CORE_IDS.concat('module-a-skill').sort());
  assert.strictEqual(valid.value.selectionMode, 'explicit-overlay');
  assert.strictEqual(JSON.stringify(source.profiles), before);
});

test('resolver rejects unknown, retired, missing, incompatible, and conflict-excluded IDs', () => {
  for (const [id, code] of [
    ['unknown-id', 'UNKNOWN_STABLE_ID'],
    ['retired-id', 'RETIRED_STABLE_ID'],
    ['', 'MISSING_STABLE_ID'],
    ['module-b-skill', 'SURFACE_INCOMPATIBLE'],
    ['runtime-support', 'NON_INVOKABLE_STABLE_ID'],
  ]) {
    const result = resolve({ profileId: 'minimal', surface: 'agent-plugin', skillIds: [id] });
    assert.strictEqual(result.ok, false, `${id} must fail closed`);
    assert.strictEqual(result.error.code, code, `${id} should report ${code}`);
  }
  const conflict = resolve({ profileId: 'full', surface: 'claude-profile', skillIds: ['module-b-skill'] });
  assert.strictEqual(conflict.ok, false);
  assert.strictEqual(conflict.error.code, 'CONFLICT_EXCLUDED');
});

test('equivalent normalized inputs serialize identically and reordered IDs fingerprint differently', () => {
  const source = fixture();
  const first = resolve({ profileId: 'minimal' });
  const second = selection.resolveCapabilitySelection({
    inventory: source.inventory, profiles: source.profiles, moduleCatalog: source.moduleCatalog,
    profileId: 'minimal', surface: 'claude-profile',
  });
  assert.strictEqual(first.value.selectionFingerprint, second.value.selectionFingerprint);
  const reordered = selection.resolveCapabilitySelection({
    inventory: source.inventory, profiles: { ...source.profiles, profiles: { ...source.profiles.profiles, minimal: { modules: [], skillIds: CORE_IDS.slice().reverse() } } },
    moduleCatalog: source.moduleCatalog, profileId: 'minimal', surface: 'claude-profile',
  });
  assert.strictEqual(reordered.ok, true, reordered.error && reordered.error.message);
  assert.notStrictEqual(first.value.selectionFingerprint, reordered.value.selectionFingerprint);
  assert.ok(Object.isFrozen(first.value));
});

test('surface identity shares canonical selection and Codex emits only supported intersection', () => {
  const canonical = resolve({ profileId: 'compat-v1' });
  assert.strictEqual(canonical.ok, true, canonical.error && canonical.error.message);
  const codex = selection.bindSurfaceSelection({
    selection: canonical.value, surface: 'codex-native', supportedStableIds: ['core-01', 'core-02', 'module-a-skill'],
  });
  assert.strictEqual(codex.ok, true, codex.error && codex.error.message);
  assert.deepStrictEqual(codex.value.emittedStableIds, ['core-01', 'core-02', 'module-a-skill']);
  assert.strictEqual(codex.value.selectionFingerprint, canonical.value.selectionFingerprint);
  assert.ok(codex.value.surfaceSelectionFingerprint);
  const drift = selection.bindSurfaceSelection({ selection: canonical.value, surface: 'agent-plugin', emittedStableIds: ['not-selected'] });
  assert.strictEqual(drift.ok, false);
});

test('standalone selection is explicit, deduplicated, and does not inject required core IDs', () => {
  const source = fixture();
  source.inventory.standalone_dependencies = {
    'module-a-skill': { requires: ['core-01'], runtime_support: ['runtime-support'] },
  };
  const result = selection.resolveCapabilitySelection({
    inventory: source.inventory,
    profiles: source.profiles,
    moduleCatalog: source.moduleCatalog,
    surface: 'claude-profile',
    standaloneSkillIds: ['dhpk-module-a', 'module-a-skill', 'module-a-skill'],
  });
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  assert.strictEqual(result.value.selectionMode, 'standalone');
  assert.strictEqual(result.value.profileId, null);
  assert.deepStrictEqual(result.value.requestedStableIds, ['module-a-skill']);
  assert.deepStrictEqual(result.value.selectedStableIds, ['core-01', 'module-a-skill']);
  assert.deepStrictEqual(result.value.emittedPublicNames, ['dhpk-core-01', 'dhpk-module-a']);
  assert.deepStrictEqual(result.value.dependencyClosure.runtimeSupportIds, ['runtime-support']);
  assert.strictEqual(result.value.selectedStableIds.length < CORE_IDS.length, true);
});

test('standalone missing auth or permission is explicit unavailable evidence, never privilege expansion', () => {
  const source = fixture();
  source.inventory.standalone_dependencies = {
    'module-a-skill': {
      capabilities: [{ id: 'provider-auth', available: false, reason: 'test auth is not configured' }],
    },
  };
  const result = selection.resolveCapabilitySelection({
    inventory: source.inventory,
    profiles: source.profiles,
    moduleCatalog: source.moduleCatalog,
    surface: 'claude-profile',
    standaloneSkillIds: ['module-a-skill'],
  });
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  assert.deepStrictEqual(result.value.selectedStableIds, ['module-a-skill']);
  assert.deepStrictEqual(result.value.unavailableCapabilities, [{
    id: 'provider-auth', reason: 'test auth is not configured', required: true,
  }]);
});

test('standalone dependency errors fail closed without changing profile overlay semantics', () => {
  const source = fixture();
  const dependencyCases = [
    { catalog: { 'module-a-skill': { requires: ['missing'] } }, code: 'UNKNOWN_STABLE_ID' },
    { catalog: { 'module-a-skill': { requires: ['retired-id'] } }, code: 'RETIRED_STABLE_ID' },
    { catalog: { 'module-a-skill': { requires: ['runtime-support'] } }, code: 'NON_INVOKABLE_STABLE_ID' },
    { catalog: { 'module-a-skill': { requires: ['module-b-skill'] }, 'module-b-skill': { requires: ['module-a-skill'] } }, code: 'STANDALONE_DEPENDENCY_CYCLE' },
  ];
  for (const current of dependencyCases) {
    const result = selection.resolveCapabilitySelection({
      inventory: { ...source.inventory, standalone_dependencies: current.catalog },
      profiles: source.profiles,
      moduleCatalog: source.moduleCatalog,
      surface: 'claude-profile',
      standaloneSkillIds: ['module-a-skill'],
    });
    assert.strictEqual(result.ok, false, `${current.code} must fail closed`);
    assert.strictEqual(result.error.code, current.code, `${current.code} diagnostic`);
  }
  const mixed = selection.resolveCapabilitySelection({
    inventory: source.inventory,
    profiles: source.profiles,
    moduleCatalog: source.moduleCatalog,
    profileId: 'minimal',
    surface: 'agent-plugin',
    skillIds: ['module-a-skill'],
    standaloneSkillIds: ['module-a-skill'],
  });
  assert.strictEqual(mixed.ok, false);
  assert.strictEqual(mixed.error.code, 'MIXED_SELECTION_MODES');
});

test('checked-in profiles and inventory satisfy the normalized selection contract', () => {
  const root = path.join(__dirname, '..');
  const inventory = JSON.parse(fs.readFileSync(path.join(root, 'manifests', 'distribution-inventory.json'), 'utf8'));
  const profiles = JSON.parse(fs.readFileSync(path.join(root, 'manifests', 'install-profiles.json'), 'utf8'));
  const moduleCatalog = JSON.parse(fs.readFileSync(path.join(root, 'manifests', 'module-catalog.json'), 'utf8'));
  const checked = selection.validateProfileDefinitions({ inventory, profiles, moduleCatalog });
  assert.strictEqual(checked.ok, true, checked.errors.join('; '));
  assert.deepStrictEqual(Object.keys(profiles.legacy_profiles).sort(), ['compat-v1', 'full', 'minimal']);
  const common = selection.resolveCapabilitySelection({ inventory, profiles, moduleCatalog });
  assert.strictEqual(common.ok, true, common.error && common.error.message);
  assert.strictEqual(common.value.profileId, 'common');
  assert.deepStrictEqual(common.value.selectedStableIds, profiles.profiles.common.skillIds);
  for (const id of ['minimal', 'full', 'compat-v1', 'codex-native']) {
    const result = selection.resolveCapabilitySelection({ inventory, profiles, moduleCatalog, profileId: id });
    assert.strictEqual(result.ok, false, `${id} must not be an active selection profile`);
    assert.strictEqual(result.error.code, 'UNKNOWN_PROFILE');
  }
});

test('checked-in common collection is the curated seventeen-entry default', () => {
  const root = path.join(__dirname, '..');
  const inventory = JSON.parse(fs.readFileSync(path.join(root, 'manifests/distribution-inventory.json'), 'utf8'));
  const profiles = JSON.parse(fs.readFileSync(path.join(root, 'manifests/install-profiles.json'), 'utf8'));
  const moduleCatalog = JSON.parse(fs.readFileSync(path.join(root, 'manifests/module-catalog.json'), 'utf8'));
  const expected = [
    'flow-guide', 'code-trace', 'failure-diagnose', 'change-verdict', 'diff-review', 'flow-drive', 'git-smart-commit',
    'release-creator', 'tdd', 'create-pr', 'git-worktree', 'lesson-learn', 'proposal-analyze',
    'doc-maintain', 'precommit', 'repo-verify', 'ui-ux-verify',
  ];
  const result = selection.resolveCapabilitySelection({ inventory, profiles, moduleCatalog });
  assert.strictEqual(result.ok, true, result.error && result.error.message);
  assert.strictEqual(result.value.profileId, 'common');
  assert.deepStrictEqual(result.value.selectedStableIds, expected);
  assert.strictEqual(result.value.selectedStableIds.length, 17);
  assert.deepStrictEqual(result.value.supportClosure.skillStableIds, []);
  assert.ok(result.value.supportClosure.files.every((file) => expected.includes(file.requiredBy)));
});

test('common collection cannot drop a required core skill', () => {
  const root = path.join(__dirname, '..');
  const inventory = JSON.parse(fs.readFileSync(path.join(root, 'manifests/distribution-inventory.json'), 'utf8'));
  const profiles = JSON.parse(fs.readFileSync(path.join(root, 'manifests/install-profiles.json'), 'utf8'));
  const moduleCatalog = JSON.parse(fs.readFileSync(path.join(root, 'manifests/module-catalog.json'), 'utf8'));
  profiles.profiles.common.skillIds = profiles.profiles.common.skillIds.filter((id) => id !== 'flow-drive');
  const result = selection.resolveCapabilitySelection({ inventory, profiles, moduleCatalog });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error.code, 'PROFILE_CORE_MISMATCH');
  assert.ok(result.error.message.includes('required_core_ids'));
});

// RED contract for issue #534 P2.  A renamed public name may improve the
// rejection diagnostic, but it must never become a selection alias or invoke
// the replacement family automatically; stable-ID selection remains intact.
test('renamed public names fail with diagnostics while canonical stable IDs still select', () => {
  const root = path.join(__dirname, '..');
  const inventory = JSON.parse(fs.readFileSync(path.join(root, 'manifests/distribution-inventory.json'), 'utf8'));
  const profiles = JSON.parse(fs.readFileSync(path.join(root, 'manifests/install-profiles.json'), 'utf8'));
  const moduleCatalog = JSON.parse(fs.readFileSync(path.join(root, 'manifests/module-catalog.json'), 'utf8'));

  const renamed = selection.resolveCapabilitySelection({
    inventory,
    profiles,
    moduleCatalog,
    surface: 'claude-profile',
    standaloneSkillIds: ['dhpk-laravel'],
  });
  assert.strictEqual(renamed.ok, false);
  assert.strictEqual(renamed.error.code, 'RENAMED_STABLE_ID');
  assert.deepStrictEqual(renamed.error.stableIds, ['dhpk-laravel']);
  assert.strictEqual(renamed.value, undefined);

  const canonical = selection.resolveCapabilitySelection({
    inventory,
    profiles,
    moduleCatalog,
    surface: 'claude-profile',
    standaloneSkillIds: ['laravel'],
  });
  assert.strictEqual(canonical.ok, true, canonical.error && canonical.error.message);
  assert.deepStrictEqual(canonical.value.selectedStableIds, ['laravel']);
});

run('capability-bundle-selection');

module.exports = { CORE_IDS, fixture };
