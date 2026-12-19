'use strict';

const { test, run } = require('./_lib/tinytest');
const { BIG, THREE_FILES, pass, blocks, passes } = require('./_lib/simplification-pass-gate');

test('a valid record bound to the head passes at and above the threshold', () => {
  passes({ numstat: BIG, simplificationPass: pass() });
  passes({ numstat: THREE_FILES, simplificationPass: pass() });
});

test('invalid: a record headSha that differs from --head blocks', () =>
  blocks({ numstat: BIG, simplificationPass: pass({ evidence: { headSha: 'b'.repeat(40) } }) }, /simplificationPass: headSha differs from head/));

test('invalid: a missing or outside report pointer blocks', () => {
  blocks({ numstat: BIG, simplificationPass: { report: undefined } }, /simplificationPass: missing reportPath/);
  blocks({ numstat: BIG, simplificationPass: pass({ evidence: { reportPath: '/etc/hostname' } }) }, /simplificationPass: reportPath outside evidence directory/);
});

run('maintainer-delivery-gate-simplification-pass-record');
