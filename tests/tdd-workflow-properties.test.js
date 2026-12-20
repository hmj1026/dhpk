'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const read = file => readFileSync(join(__dirname, '../skills/tdd-workflow', file), 'utf8');
const section = read('references/tests.md').split(/^## Property tests$/m)[1]?.split(/^## /m)[0] ?? '';
const procedure = section.replace(/\s+/g, ' ');

test('route rules across many inputs to the procedure', () => {
  assert.match(read('SKILL.md'), /references\/tests\.md#property-tests/);
  assert.match(procedure, /rule.*many inputs/i);
});

test('generate, minimize and replay a failure through TDD', () => {
  assert.match(procedure, /state the property.*generate.*shrinker.*minimal counterexample/i);
  assert.match(procedure, /record the seed or.*counterexample.*replay/i);
  assert.match(procedure, /RED.*GREEN/);
});

test('reject circular and trivial oracles and retain named examples', () => {
  assert.match(procedure, /reject.*production algorithm/i);
  assert.match(procedure, /paired property.*identity.*constant.*empty/i);
  assert.match(procedure, /nondecreasing.*multiplicity/i);
  assert.match(procedure, /hand-written examples.*named acceptance values.*\[2, 1, 2\].*\[1, 2, 2\]/i);
});

test('fallback stays reproducible without changing dependencies', () => {
  assert.match(procedure, /existing property-testing library.*shrinker/i);
  assert.match(procedure, /seeded loop.*existing test framework.*manually.*no dependency/i);
});

test('respect isolation and unavailable runner status', () => {
  assert.match(procedure, /generated inputs.*isolated test/i);
  assert.match(procedure, /runner.*BLOCKED.*NOT_RUN/);
});

run('tdd-workflow-properties');
