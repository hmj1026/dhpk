'use strict';

// The Host package pipeline (#1242) with a minimal fake Host: adapter assembly,
// staged validation, and skill entry fields.

const { test, run, assert } = require('./_lib/tinytest');
const pipeline = require('../scripts/lib/host-package-pipeline');

test('a Host adapter runs its validator only against a staged tree', () => {
  const staged = [];
  const adapter = pipeline.hostPackageAdapter({
    surface: 'agent-plugin',
    version: '1.0.0',
    renderOutputs: () => [],
    validateStage: (stageRoot) => {
      staged.push(stageRoot);
      throw new Error('fake validator refused');
    },
  });
  const rendered = adapter.render();
  assert.strictEqual(adapter.validate(rendered, {}), rendered);
  assert.deepStrictEqual(staged, []);
  assert.throws(() => adapter.validate(rendered, { session: { stageRoot: '/stage' } }), /fake validator refused/);
  assert.deepStrictEqual(staged, ['/stage']);
});

test('an unknown surface is refused', () => {
  assert.throws(() => pipeline.hostPackageAdapter({ surface: 'nope', version: '1', renderOutputs: () => [] }), /unknown Host package surface: nope/);
});

test('skill entry fields keep their order and are omitted for non-skill files', () => {
  assert.deepStrictEqual(pipeline.skillEntryFields({ destination: 'x' }), {});
  const fields = pipeline.skillEntryFields({ skillId: 's', publicName: 'p', invocationClass: 'i', lifecycle: 'l', usageSchema: 'u', usage: {}, usageFingerprint: 'f', provenance: {}, other: 1 });
  assert.deepStrictEqual(Object.keys(fields), ['skillId', 'publicName', 'invocationClass', 'lifecycle', 'usageSchema', 'usage', 'usageFingerprint', 'provenance']);
});

run('host-package-pipeline');
