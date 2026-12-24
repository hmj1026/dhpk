'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { compare, findUnusedExports, main } = require('../scripts/ci/validate-unused-exports');

const LIB = 'scripts/lib/release-evidence.js';
const lib = (exportLine = '  matchConsumerCheckEvidence,') => `'use strict';
// matchConsumerCheckEvidence is named in a comment only.
function matchConsumerCheckEvidence(check) { return check; }
function normalizeConsumerEvidence(value) { return value; }
module.exports = {
${exportLine}
  normalizeConsumerEvidence,
};
`;
const user = (name) => `const { ${name} } = require('../lib/release-evidence');\n${name}({});\n`;

test('exportWhoseLastCallerWasDeleted_isReported', () => {
  const before = new Map([[LIB, lib()], ['scripts/release/consumer-gate.js',
    user('matchConsumerCheckEvidence') + user('normalizeConsumerEvidence')]]);
  assert.deepStrictEqual(findUnusedExports(before), []);
  const after = new Map([[LIB, lib()], ['scripts/release/consumer-gate.js', user('normalizeConsumerEvidence')]]);
  assert.deepStrictEqual(findUnusedExports(after), [`${LIB} matchConsumerCheckEvidence`]);
});

test('exportUsedOnlyInItsOwnFile_isNotReported', () => {
  const source = 'function a() {}\nfunction b() { a(); }\nb();\nmodule.exports = { a, b };\n';
  assert.deepStrictEqual(findUnusedExports(new Map([['scripts/x.js', source]])), []);
});

test('exportThatIsOnlyPassedOn_isReportedInBothFiles', () => {
  const passedOn = "const { a } = require('./x');\nmodule.exports = { a };\n";
  const sources = new Map([['scripts/x.js', 'function a() {}\nmodule.exports = { a };\n'], ['scripts/y.js', passedOn]]);
  assert.deepStrictEqual(findUnusedExports(sources), ['scripts/x.js a', 'scripts/y.js a']);
});

test('approvedException_hidesTheExportUntilItExpires', () => {
  const line = '  matchConsumerCheckEvidence, // dhpk:unused-export-ok next release calls it (approved by maintainer, expires 2027-01-31)';
  const sources = new Map([[LIB, lib(line)], ['scripts/a.js', user('normalizeConsumerEvidence')]]);
  assert.deepStrictEqual(findUnusedExports(sources, '2027-01-31'), []);
  assert.deepStrictEqual(findUnusedExports(sources, '2027-02-01'), [`${LIB} matchConsumerCheckEvidence`]);
  const unapproved = new Map([[LIB, lib('  matchConsumerCheckEvidence, // dhpk:unused-export-ok later')]]);
  assert.ok(findUnusedExports(unapproved, '2027-01-31').includes(`${LIB} matchConsumerCheckEvidence`));
});

test('baseline_allowsKnownEntriesAndRejectsNewAndFixedOnes', () => {
  assert.deepStrictEqual(compare(['a.js x'], ['a.js x']), []);
  assert.match(compare(['a.js x'], [])[0], /a\.js: export 'x' has no production user; delete it/);
  assert.match(compare([], ['a.js x'])[0], /'a\.js x' is fixed; run .*--prune/);
});

test('repository_hasNoNewUnusedExport', () => {
  assert.deepStrictEqual(main([]), []);
});

run('validate-unused-exports');
