'use strict';

const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { formatHeadingSpacing, findUnformattedSpecs } = require('../scripts/ci/format-openspec-specs');
const { GENERATORS } = require('../scripts/ci/gen-fixpoint');

const ROOT = path.join(__dirname, '..');

// The shape `openspec archive` wrote before 27148a8a fixed it by hand.
const ARCHIVED = [
  '# x Specification',
  '',
  '## Purpose',
  'Defines x.',
  '',
  '#### Scenario: one',
  '- **WHEN** a',
  '- **THEN** b',
  '',
].join('\n');

test('adds the blank line markdownlint MD022 needs below each heading', () => {
  assert.strictEqual(formatHeadingSpacing(ARCHIVED), [
    '# x Specification',
    '',
    '## Purpose',
    '',
    'Defines x.',
    '',
    '#### Scenario: one',
    '',
    '- **WHEN** a',
    '- **THEN** b',
    '',
  ].join('\n'));
});

test('adds the blank line above a heading and leaves fenced code alone', () => {
  const input = 'text\n## H\n\n```md\n## not a heading\nbody\n```\n';
  assert.strictEqual(formatHeadingSpacing(input), 'text\n\n## H\n\n```md\n## not a heading\nbody\n```\n');
});

test('collapses the double blank line below Purpose (MD012) outside fences only', () => {
  assert.strictEqual(formatHeadingSpacing('## Purpose\n\n\nText\n```\na\n\n\nb\n```\n'), '## Purpose\n\nText\n```\na\n\n\nb\n```\n');
});

test('is idempotent on formatted text', () => {
  const once = formatHeadingSpacing(ARCHIVED);
  assert.strictEqual(formatHeadingSpacing(once), once);
});

test('every tracked openspec spec has blank lines around headings (fix: npm run gen:fixpoint)', () => {
  assert.deepStrictEqual(findUnformattedSpecs(ROOT), [], 'run `npm run gen:fixpoint` to format these specs');
});

test('gen:fixpoint formats openspec specs', () => {
  assert.ok(GENERATORS.some((g) => g.name === 'format-openspec-specs'));
});

run('format-openspec-specs');
