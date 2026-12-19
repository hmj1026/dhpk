'use strict';

const { test, run } = require('./_lib/tinytest');
const { REPORT, BIG, pass, blocks } = require('./_lib/simplification-pass-gate');

test('invalid: an unreviewed angle, a failed final test and a bad skip reason each block', () => {
  const cases = [
    [REPORT.replace('- Altitude: reviewed', '- Altitude: pending'), /angle Altitude is not reviewed/],
    [REPORT.replace('- Final: PASS', '- Final: FAIL'), /missing "Final: PASS"/],
    [REPORT.replace('Reason: behavior change', 'Reason: nope'), /skipped bullet needs/],
  ];
  for (const [report, pattern] of cases) blocks({ numstat: BIG, simplificationPass: pass({ report }) }, pattern, String(pattern));
});

run('maintainer-delivery-gate-simplification-pass-defects');
