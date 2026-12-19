'use strict';

const { assert } = require('./tinytest');
const { HEAD, BODY, runGate, withFixture, blockedOutput } = require('./delivery-gate-fixture');

const BRANCH = 'feature/501-test';
const REPORT = [
  'Simplification pass: PASS',
  `Simplification pass · ${BRANCH} · ${HEAD}`,
  '',
  '## Angles',
  '- Reuse: reviewed',
  '- Simplification: reviewed',
  '- Efficiency: reviewed',
  '- Altitude: reviewed',
  '',
  '### Skipped',
  '- [a.js:3] Rename the flag — Reason: behavior change',
  '',
  '## Test Results',
  '- Final: PASS — `npm test`',
  '',
].join('\n');
const BIG = [['30', '30', 'scripts/lib/example.js']];
const THREE_FILES = ['a', 'b', 'c'].map((name) => ['1', '0', `scripts/lib/${name}.js`]);
const PR_BODY = `${BODY}\nRename the flag\n`;
const pass = (overrides = {}) => ({ report: REPORT, ...overrides });

const blocks = (options, pattern, label) => withFixture({ branch: BRANCH, pullBody: PR_BODY, ...options }, (fixture) =>
  assert.match(blockedOutput(runGate(fixture)), pattern, label));
const passes = (options) => withFixture({ branch: BRANCH, pullBody: PR_BODY, ...options }, (fixture) => {
  const result = runGate(fixture);
  assert.strictEqual(result.status, 0, result.stderr + result.stdout);
});

module.exports = { BRANCH, REPORT, BIG, THREE_FILES, PR_BODY, BODY, pass, blocks, passes };
