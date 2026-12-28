'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { check } = require('./_lib/property');
const { python } = require('./_lib/property-python');
const { pythonCases } = require('./_lib/python-cases');
const { extract } = require('../scripts/ci/_lib/frontmatter');
const { createAttempt } = require('../scripts/lib/harness-receipt');

// --- property helper ---

function sample(seed) {
  const values = [];
  check('sample', 12, int => int(10000), value => values.push(value), undefined, seed);
  return values;
}

test('replays exactly the requested count, including the default seed', () => {
  assert.strictEqual(sample('42').length, 12);
  assert.deepStrictEqual(sample('42'), sample('42'));
  assert.deepStrictEqual(sample(), sample());
  assert.notDeepStrictEqual(sample('42'), sample('43'));
});

test('every integer below 100 shrinks to the first counterexample', () => {
  assert.throws(() => check('below', 20, int => int(500),
    n => assert.ok(n < 100, 'expected below 100'), n => [n - 1], '42'),
  /expected below 100.*DHPK_PROPERTY_SEED=42 case=100$/);
});

test('invalid seed names the override', () => {
  assert.throws(() => sample('12x'), /DHPK_PROPERTY_SEED/);
});

// --- property parsers ---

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

// --- property path ---

const BASENAMES = ['.env', 'my.cnf', 'debian.cnf', 'private.pem', 'id_rsa', 'credentials.json'];
const PREFIXES = ['./', '//', 'dir/../'];

function pathCase(int) {
  const basename = BASENAMES[int(BASENAMES.length)];
  const prefixCount = int(7);
  const prefixes = Array.from({ length: prefixCount }, () => PREFIXES[int(PREFIXES.length)]);
  return { basename, prefixes };
}

function smallerPaths(value) {
  return value.prefixes.length === 0 ? [] : [{ ...value, prefixes: value.prefixes.slice(0, -1) }];
}

test('protected basenames stay matched after pinned path normalization segments', () => {
  check('protected-path-normalization', 16, pathCase, (value) => {
    const candidate = `${value.prefixes.join('')}${value.basename}`;
    python(`
from credential_policy import DEFAULTS, match_path, protected
import os, tempfile
candidate = ${JSON.stringify(candidate)}
basename = ${JSON.stringify(value.basename)}
assert match_path(candidate, basename), (candidate, basename)
with tempfile.TemporaryDirectory() as root:
    assert protected(candidate, DEFAULTS, os.path.realpath(root)), candidate
`);
  }, smallerPaths);
});

// --- property verdict ---

const SHAPES = [
  (name) => `cat ${name}`,
  (name) => `cat < ${name}`,
  (name) => `grep -f ${name} needle ordinary`,
  (name) => `ssh example cat ${name}`,
];

function commandCase(int) {
  const shapeIndices = Array.from({ length: 1 + int(3) }, () => int(SHAPES.length));
  return { shapeIndices };
}

function smallerCommands(value) {
  return value.shapeIndices.length < 2 ? [] : [{ shapeIndices: value.shapeIndices.slice(0, -1) }];
}

function assertVerdicts(shapeIndices) {
  const protectedCommand = shapeIndices.map((shapeIndex) => SHAPES[shapeIndex]('.env')).join('; ');
  const ordinaryCommand = shapeIndices.map((shapeIndex) => SHAPES[shapeIndex]('ordinary')).join('; ');
  python(`
import os, tempfile
from credential_policy import analyze
protected_command = ${JSON.stringify(protectedCommand)}
ordinary_command = ${JSON.stringify(ordinaryCommand)}
with tempfile.TemporaryDirectory() as root:
    root = os.path.realpath(root)
    for filename in ('.env', 'ordinary'):
        with open(os.path.join(root, filename), 'w', encoding='utf-8') as handle:
            handle.write('synthetic')
    os.chdir(root)
    protected_result = analyze(protected_command, [], root)
    ordinary_result = analyze(ordinary_command, [], root)
    assert protected_result.kind != 'allow', (protected_command, protected_result.kind)
    assert ordinary_result.kind == 'allow', (ordinary_command, ordinary_result.kind)
`);
}

test('pinned credential command compositions reject protected paths and allow ordinary paths', () => {
  check('credential-verdict-shapes', 16, commandCase, (value) => {
    assertVerdicts(value.shapeIndices);
  }, smallerCommands);
});

// --- python cases ---

// The shared Python process of tests/_lib/python-cases.js must report what a
// new interpreter for each snippet would report.

const runCase = pythonCases(os.tmpdir(), 'import sys\nseen = []');

test('a snippet gets its input unchanged and returns its stdout', () => {
  const input = 'a\r\n\u00e9\u0000 "quoted"\n';
  assert.strictEqual(runCase('sys.stdout.write(sys.stdin.read())', input), input);
});

test('a reply longer than one pipe buffer arrives whole', () => {
  assert.strictEqual(runCase('sys.stdout.write(sys.stdin.read() * 2)', 'x'.repeat(200000)).length, 400000);
});

test('a snippet does not see the state that an earlier one left', () => {
  assert.strictEqual(runCase('seen.append(1); print(len(seen))'), '1\n');
  assert.strictEqual(runCase('seen.append(1); print(len(seen))'), '1\n');
});

test('a failed, exiting or killed snippet throws and the next one still runs', () => {
  assert.throws(() => runCase('raise ValueError("planted")'), /ValueError: planted/);
  assert.throws(() => runCase('sys.exit(0)'), /SystemExit/);
  assert.throws(() => runCase('import os; sys.stdout.write("1"); os.close(1)'), /status 256/);
  assert.throws(() => runCase('import os, signal; os.kill(os.getpid(), signal.SIGKILL)'), /status 9/);
  assert.strictEqual(runCase('print("ok")'), 'ok\n');
});

test('a prelude that fails throws instead of waiting', () => {
  const broken = pythonCases(os.tmpdir(), 'raise SystemExit(3)');
  assert.throws(() => broken('print(1)'), /ended without a reply|EPIPE/);
});

run('property-checks');
