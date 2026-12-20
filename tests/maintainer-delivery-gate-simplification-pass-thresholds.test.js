'use strict';

const { test, run } = require('./_lib/tinytest');
const { passes } = require('./_lib/simplification-pass-gate');

test('prose-only, generated-only and test-only diffs pass without it', () => {
  passes({ numstat: [['900', '0', 'docs/a.md']] });
  passes({ numstat: [['900', '0', 'dist/plugin/a.js']] });
  passes({ numstat: [['900', '0', 'tests/a.test.js']] });
});

run('maintainer-delivery-gate-simplification-pass-thresholds');
