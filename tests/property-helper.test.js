'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { check } = require('./_lib/property');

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

run('property-helper');
