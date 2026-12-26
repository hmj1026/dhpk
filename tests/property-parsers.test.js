'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { check } = require('./_lib/property');
const { extract } = require('../scripts/ci/_lib/frontmatter');
const { createAttempt } = require('../scripts/lib/harness-receipt');

// Runs fn(persist), where persist(value) stores value in current consumer
// evidence and returns the stored copy.
function withEvidenceStore(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-property-receipt-'));
  let count = 0;
  const persist = (payload) => {
    count += 1;
    const attempt = createAttempt({
      root,
      command: 'harness verify',
      taskId: 'task-property',
      attemptId: `attempt-${count}`,
      sourceCommit: 'a'.repeat(40),
      sourceTree: 'b'.repeat(40),
      consumerEvidence: {
        schemaVersion: 2,
        stage: 'CONSUMER',
        verdict: 'PASS',
        acceptance: {
          verdict: 'PASS',
          requiredChecks: [{
            id: 'install.codex-sync',
            surface: 'codex-sync',
            kind: 'installation',
            reason: 'The selected installation contract passed.',
            status: 'PASS',
            evidenceRef: 'surfaceResults.codex-sync.installationEvidence',
          }],
          excludedChecks: [],
        },
        surfaceResults: [{ surface: 'codex-sync', status: 'PASS', installationEvidence: { status: 'PASS' }, payload }],
      },
    });
    return JSON.parse(fs.readFileSync(attempt.envelopePath, 'utf8')).consumerEvidence.surfaceResults[0].payload;
  };
  try {
    fn(persist);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function generatedJson(int, depth = 0) {
  const kind = depth >= 3 ? int(4) : int(6);
  if (kind === 0) return null;
  if (kind === 1) return int(2) === 0;
  if (kind === 2) return int(2001) - 1000;
  if (kind === 3) return `text-${int(1000)}`;
  if (kind === 4) return Array.from({ length: int(4) }, () => generatedJson(int, depth + 1));
  const value = {};
  for (let index = 0; index < int(4); index += 1) value[`key-${index}`] = generatedJson(int, depth + 1);
  return value;
}

function smallerJson(value) {
  if (Array.isArray(value)) return value.length === 0 ? [] : [value.slice(0, -1), []];
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    return entries.length === 0 ? [] : [Object.fromEntries(entries.slice(0, -1)), {}];
  }
  if (typeof value === 'string') return value.length === 0 ? [] : ['', value.slice(0, -1)];
  if (typeof value === 'number') return value === 0 ? [] : [0];
  if (typeof value === 'boolean') return value ? [false] : [];
  return [];
}

test('frontmatter extract never throws for generated strings, including empty input', () => {
  check('frontmatter arbitrary strings', 120, (int, index) => {
    if (index === 0) return '';
    const fragments = ['', '\uFEFF', '---\n', '---\r\n', ':', ' key: value', '\n', '\r\n', '\t', String.fromCharCode(int(65536))];
    return Array.from({ length: int(18) }, () => fragments[int(fragments.length)]).join('');
  }, (input) => {
    const result = extract(input);
    assert.strictEqual(typeof result.present, 'boolean');
    assert.ok(result.values && typeof result.values === 'object');
    assert.ok(Array.isArray(result.duplicates));
    assert.ok(result.descriptionIndicator === null || typeof result.descriptionIndicator === 'string');
  }, (input) => input.length === 0 ? [] : input.length === 1 ? [''] : ['', input.slice(0, -1)]);
});

test('frontmatter extract returns written top-level values for generated valid blocks', () => {
  check('frontmatter valid top-level values', 100, (int, index) => {
    return Array.from({ length: index === 0 ? 0 : int(6) }, (_, pairIndex) => [
      `key_${pairIndex}`,
      `value-${int(10000)}`,
    ]);
  }, (pairs) => {
    const source = `---\n${pairs.map(([key, value]) => `${key}: ${value}`).join('\n')}\n---\n`;
    const result = extract(source);
    assert.strictEqual(result.present, true);
    assert.deepStrictEqual({ ...result.values }, Object.fromEntries(pairs));
    assert.deepStrictEqual(result.duplicates, []);
  }, pairs => pairs.length ? [pairs.slice(0, -1)] : []);
});

test('current consumer evidence preserves generated valid JSON values', () => {
  withEvidenceStore((persist) => {
    check('bounded JSON valid values', 100, (int) => generatedJson(int), (value) => {
      assert.deepStrictEqual(persist(value), value);
    }, smallerJson);
  });
});

test('current consumer evidence rejects generated invalid values as unsafe JSON', () => {
  const invalidFactories = [
    () => NaN,
    () => Infinity,
    () => 1n,
    () => () => 'synthetic',
    () => Symbol('synthetic'),
    () => new Date(0),
  ];
  withEvidenceStore((persist) => {
    check('bounded JSON invalid values', 100, (int) => ({
      kind: int(invalidFactories.length),
      depth: int(4),
    }), ({ kind, depth }) => {
      let value = invalidFactories[kind]();
      for (let level = 0; level < depth; level += 1) value = { nested: value };
      assert.throws(() => persist(value), /CURRENT_EVIDENCE_UNSAFE_JSON/);
    }, ({ kind, depth }) => depth === 0 ? [] : [{ kind, depth: depth - 1 }]);
  });
});

run('property-parsers');
