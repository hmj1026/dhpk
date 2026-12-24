'use strict';

// Task 1 contract tests. These fixtures describe the post-migration topology
// without asserting that the current 105-package tree has already migrated.
// The real-tree migration assertions belong to the later tasks.

const { test, run, assert } = require('./_lib/tinytest');
const {
  validateDistributionInventoryV2,
} = require('../scripts/lib/distribution-inventory');
const { generateClaudeSkillRoots } = require('../scripts/lib/claude-projection-adapter');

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

run('skill-platform-topology');
