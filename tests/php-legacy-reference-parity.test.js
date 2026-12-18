'use strict';

// Token parity for PHP 5.6 and PHPUnit 5.7 legacy rules shared between skills/php and skills/yii1 (#2182).

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');

const ROOT = path.join(__dirname, '..');

const PHP56_TOKENS = Object.freeze([
  'mysql_*',
  'create_function()',
  'pdo',
  'phpdoc',
  '??',
  'anonymous classes',
  'scalar',
  'return type',
  'constructor',
]);

const PHPUNIT57_TOKENS = Object.freeze([
  'setExpectedException()',
  '@expectedException',
  'assertInternalType(',
  'assertSame()',
  'strcasecmp()',
  'ascii identifier',
  'strcmp()',
  'expectException()',
  'failing regression',
  'value objects',
]);

const PAIRS = Object.freeze([
  {
    label: 'PHP 5.6 legacy subset',
    paths: [
      'skills/php/references/php56-legacy.md',
      'skills/yii1/references/php56-php7-safe-subset.md',
    ],
    tokens: PHP56_TOKENS,
  },
  {
    label: 'PHPUnit 5.7 legacy test traps',
    paths: [
      'skills/php/references/phpunit57-php56-legacy.md',
      'skills/yii1/references/phpunit57-legacy-test-traps.md',
    ],
    tokens: PHPUNIT57_TOKENS,
  },
]);

/** @returns {{ token: string, lackingLabel: 'A' | 'B' | 'both', presentLabel: 'A' | 'B' | null }[]} */
function compareLegacyReferenceTokens(textA, textB, tokens) {
  const gaps = [];
  for (const token of tokens) {
    if (token === '') {
      throw new Error('token list entry must not be an empty string');
    }
    const needle = token.toLowerCase();
    const inA = textA.toLowerCase().includes(needle);
    const inB = textB.toLowerCase().includes(needle);
    if (inA && inB) continue;
    gaps.push({
      token,
      lackingLabel: !inA && !inB ? 'both' : inA ? 'B' : 'A',
      presentLabel: inA && inB ? null : inA ? 'A' : inB ? 'B' : null,
    });
  }
  return gaps;
}

function assertReferenceText(text, relPath) {
  if (text.length === 0) {
    throw new Error(`reference file is empty: ${relPath}`);
  }
}

function readReference(relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) {
    throw new Error(`missing reference file: ${relPath}`);
  }
  const text = fs.readFileSync(full, 'utf8');
  assertReferenceText(text, relPath);
  return text;
}

function gapMessage(relA, relB, gap) {
  if (gap.lackingLabel === 'both') {
    return `token "${gap.token}" missing from both ${relA} and ${relB}`;
  }
  const lacking = gap.lackingLabel === 'A' ? relA : relB;
  const present = gap.presentLabel === 'A' ? relA : relB;
  return `token "${gap.token}" missing from ${lacking}; present in ${present}`;
}

function assertTokenParity(relA, relB, tokens) {
  const textA = readReference(relA);
  const textB = readReference(relB);
  const gaps = compareLegacyReferenceTokens(textA, textB, tokens);
  assert.deepStrictEqual(gaps, [], gaps.map((gap) => gapMessage(relA, relB, gap)).join('\n'));
}

test('compareLegacyReferenceTokens reports a token missing from one side', () => {
  const withAll =
    'setExpectedException() @expectedException assertInternalType( assertSame() strcasecmp() ascii identifier strcmp() expectException() failing regression value objects';
  const without = withAll.replace('strcasecmp()', '');
  const gaps = compareLegacyReferenceTokens(withAll, without, ['strcasecmp()']);
  assert.deepStrictEqual(gaps, [{
    token: 'strcasecmp()',
    lackingLabel: 'B',
    presentLabel: 'A',
  }]);
});

test('rejects an empty token because it would match every file', () => {
  assert.throws(
    () => compareLegacyReferenceTokens('x', 'x', ['']),
    /empty string/,
  );
});

test('fails when a reference file is absent', () => {
  assert.throws(
    () => readReference('skills/php/references/no-such-legacy-reference-2182.md'),
    /missing reference file: skills\/php\/references\/no-such-legacy-reference-2182\.md/,
  );
});

test('never passes on an empty reference read', () => {
  assert.throws(
    () => assertReferenceText('', 'skills/php/references/php56-legacy.md'),
    /reference file is empty: skills\/php\/references\/php56-legacy\.md/,
  );
});

test('PHP 5.6 and PHPUnit 5.7 reference pairs share every pinned legacy token', () => {
  for (const pair of PAIRS) {
    const [relA, relB] = pair.paths;
    assertTokenParity(relA, relB, pair.tokens);
  }
});

module.exports = { compareLegacyReferenceTokens };

run('php-legacy-reference-parity');