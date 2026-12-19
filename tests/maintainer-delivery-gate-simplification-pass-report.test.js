'use strict';

const { test, run } = require('./_lib/tinytest');
const { HEAD } = require('./_lib/delivery-gate-fixture');
const { BRANCH, REPORT, BIG, BODY, pass, blocks } = require('./_lib/simplification-pass-gate');

test('invalid: each report defect blocks and names the failed check', () => {
  const cases = [
    [REPORT.replace(HEAD, 'b'.repeat(40)), /sha .* differs from head/],
    [REPORT.replace(`· ${BRANCH} ·`, '· other/branch ·'), /branch other\/branch differs/],
    [REPORT.replace('- Reuse: reviewed\n', ''), /angle Reuse is missing/],
  ];
  for (const [report, pattern] of cases) blocks({ numstat: BIG, simplificationPass: pass({ report }) }, pattern, String(pattern));
});

test('invalid: a behavior change finding missing from the PR body blocks', () =>
  blocks({ numstat: BIG, pullBody: BODY, simplificationPass: pass() }, /behavior change finding is not in the PR body: Rename the flag/));

run('maintainer-delivery-gate-simplification-pass-report');
