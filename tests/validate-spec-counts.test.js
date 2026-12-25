'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'validate-spec-counts.js');

function validate(root) {
  return spawnSync(process.execPath, [SCRIPT, '--repo-root', root], { encoding: 'utf8' });
}

// Runs the command on a temporary repository; without text it has no specs.
function validateSpec(text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-spec-counts-'));
  try {
    if (text !== undefined) {
      const directory = path.join(root, 'openspec', 'specs', 'sample');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'spec.md'), text);
    }
    return validate(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('reports exact inventory counts in digits and in words', () => {
  const statements = [
    'the canonical catalog SHALL contain exactly 65 skills',
    'exactly 9 live `portable-family` entries',
    'exactly 56 live entries whose public name retains the prefix',
    'each contains exactly 37 selected stable IDs',
    'retain all six protected GitNexus stable IDs',
    'resolve the fifteen public stable IDs',
    'the common 15-entry selection',
    'SHALL be the 15 public entry IDs',
    'all 16 direct roles are present',
    '12 generated roles',
    'all twenty-one catalog entries',
    'fifteen common public entries',
    'Sixty-five skills are published',
    'exactly **65** skills',
    'exactly `65` skills',
    'all 37 stable identifiers',
    'all 37 stable ids',
    '65 skill entries',
  ];
  const result = validateSpec(statements.join('\n\n'));
  assert.strictEqual(result.status, 1, result.stdout);
  const lines = [...result.stderr.matchAll(/spec\.md:(\d+):/g)].map((match) => Number(match[1]));
  assert.deepStrictEqual(lines, statements.map((_, index) => index * 2 + 1), result.stderr);
});

test('leaves limits, structural numbers, identifiers and closed historical sets alone', () => {
  const statements = [
    'exits with status 2 and the entry is kept',
    'the default is `360` for all roles',
    'at most 8 entries are read',
    'the four-role roster',
    'one skill has invalid frontmatter',
    'REQ-3: Skill directories SHALL declare mappings',
    'Next.js 16 hard-requires React 19',
    'none of the eleven retired IDs is emitted',
    'any of the 21 approved predecessor stable IDs',
    'Stale 6-skills claim is gone',
    'a `1.1.0` receipt entry',
    'the historical 21-ID ledger',
    'exit 64. Skills are kept',
    'a maximum of 8 roles',
    'a minimum of 8 skills',
    'the run exceeds 8 entries',
    'the first 10 entries',
    'keeps the last 20 entries',
    'between 2 and 5 skills',
    '1. **Given** 2 entries with the same id',
    'when 2 roles share a name',
    'Node 24 runs skill scripts',
    'Python 3 helper skills',
    'HTTP 404 role',
    'the command ends with exit status 2\nSkill loading continues',
  ];
  const result = validateSpec(statements.join('\n\n'));
  assert.strictEqual(result.status, 0, result.stderr);
});

test('names the file, the line and the remedy for a count that wraps', () => {
  const result = validateSpec('# spec\n\nThe projection has 16 direct\nroles.\n');
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /openspec\/specs\/sample\/spec\.md:3: exact inventory count '16 direct roles'; state the rule and not the number/);
});

test('fails on the former parity text and passes on the rule', () => {
  const former = validateSpec('For this inventory revision the canonical catalog SHALL contain exactly 65 skills.\n');
  assert.strictEqual(former.status, 1, former.stdout);
  const rule = validateSpec('Every surface SHALL derive membership from the same inventory revision.\n');
  assert.strictEqual(rule.status, 0, rule.stderr);
});

test('a missing specs directory fails with a clear message', () => {
  const result = validateSpec();
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /openspec\/specs is missing/);
});

test('a specs directory without a spec file fails with a clear message', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-spec-counts-'));
  try {
    fs.mkdirSync(path.join(root, 'openspec', 'specs', 'empty'), { recursive: true });
    const result = validate(root);
    assert.strictEqual(result.status, 1, result.stdout);
    assert.match(result.stderr, /openspec\/specs has no spec file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the repository specs state no inventory count', () => {
  const result = validate(ROOT);
  assert.strictEqual(result.status, 0, result.stderr);
});

run('validate-spec-counts');
