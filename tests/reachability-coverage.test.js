'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { test, run, assert } = require('./_lib/tinytest');
const { loadCoverage, validateCoverage, coveringTasksForSection } = require('../benchmarks/reachability/lib/section-coverage');
const fx = require('./_lib/reachability-fixture');

const section = { fileKey: 'implementation-dispatch', file: fx.IMPLEMENTATION_DISPATCH_PATH, id: 'implementation-dispatch-2', heading: 'Heading [literal] (v1)' };

test('section lookup returns declared tasks and the negative control only when coverage survives filters', () => {
  assert.deepStrictEqual(coveringTasksForSection(section, fx.SECTION_COVERAGE, { host: 'claude', tasks: ['D1', 'N1'] }), ['D1', 'N1']);
  assert.deepStrictEqual(coveringTasksForSection(section, fx.SECTION_COVERAGE, { host: 'claude', tasks: ['D1'] }), ['D1']);
  assert.deepStrictEqual(coveringTasksForSection(section, fx.SECTION_COVERAGE, { host: 'claude', tasks: ['N1'] }), []);
  assert.deepStrictEqual(coveringTasksForSection({ ...section, heading: 'Final behavior' }, fx.SECTION_COVERAGE), []);
  assert.deepStrictEqual(coveringTasksForSection({ ...section, heading: 'Undeclared heading' }, fx.SECTION_COVERAGE), []);
});

test('validateCoverage reports unregistered paths, absent headings, unsupported keys and unknown tasks', () => {
  const root = fx.makeRepo();
  try {
    const base = fx.SECTION_COVERAGE;
    assert.ok(validateCoverage({ files: { 'unknown/file.md': { sections: {} } } }, root).some((m) => m.includes('not registered')));
    assert.ok(validateCoverage({ files: { [fx.IMPLEMENTATION_DISPATCH_PATH]: { sections: { 'Missing heading': { tasks: ['M7'] } } } } }, root)
      .some((m) => m.includes('heading') && m.includes('Missing heading')));
    assert.ok(validateCoverage({ files: { [fx.IMPLEMENTATION_DISPATCH_PATH]: { sections: { 'Orchestrator posture': { tasks: ['M7'], unsafe: true } } } } }, root)
      .some((m) => m.includes('unsafe')));
    assert.ok(validateCoverage({ files: { [fx.IMPLEMENTATION_DISPATCH_PATH]: { sections: { 'Orchestrator posture': { tasks: ['M7'], untested: 'reason' } } } } }, root)
      .some((m) => m.includes('both tasks and untested')));
    assert.ok(validateCoverage({ files: { [fx.IMPLEMENTATION_DISPATCH_PATH]: { sections: { 'Orchestrator posture': { tasks: ['Z9'] } } } } }, root)
      .some((m) => m.includes('Z9')));
    assert.deepStrictEqual(validateCoverage(base, root), []);
  } finally { fx.rmrf(root); }
});

test('loadCoverage reads the JSON declaration without interpreting its keys', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-coverage-'));
  const file = path.join(dir, 'coverage.json');
  try {
    fs.writeFileSync(file, JSON.stringify(fx.SECTION_COVERAGE));
    assert.deepStrictEqual(loadCoverage(file), fx.SECTION_COVERAGE);
  } finally { fx.rmrf(dir); }
});

run('reachability-coverage');
