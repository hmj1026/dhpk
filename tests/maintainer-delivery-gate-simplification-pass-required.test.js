'use strict';

const { test, run } = require('./_lib/tinytest');
const { BIG, THREE_FILES, blocks } = require('./_lib/simplification-pass-gate');

test('absent: 50 changed lines block and the message names counts and both constants', () => {
  blocks({ numstat: BIG }, /Simplification Pass required: 60 changed line\(s\) and 1 changed source file\(s\) \(SIMPLIFICATION_PASS_MIN_LINES = 50, SIMPLIFICATION_PASS_MIN_SOURCE_FILES = 3\)/);
});

test('absent: 3 source files block even with few lines', () => blocks({ numstat: THREE_FILES }, /3 changed source file\(s\)/));

test('absent: a binary source path blocks as unmeasurable', () =>
  blocks({ numstat: [['-', '-', 'scripts/blob.bin']] }, /unmeasurable number of changed line\(s\) and 1 changed source file\(s\)/));

test('unavailable: commits missing from the object store block with the fetch instruction', () =>
  blocks({ realGit: true, numstat: [] }, /git fetch origin pull\/41\/head/));

run('maintainer-delivery-gate-simplification-pass-required');
