'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

const OWN_USE = 'function a() {}\nfunction b() { a(); }\nb();\nmodule.exports = { a, b };\n';

test('exportUsedOnlyInItsOwnFileAndNeverImported_isReported', () => {
  const sources = new Map([['scripts/x.js', OWN_USE]]);
  assert.deepStrictEqual(findUnusedExports(sources), ['scripts/x.js a', 'scripts/x.js b']);
  sources.set('scripts/y.js', "const { a, b } = require('./x');\nb(a);\n");
  assert.deepStrictEqual(findUnusedExports(sources), []);
});

test('generatedCopyOfAModule_isNotAnotherUser', () => {
  const sources = new Map([['scripts/x.js', OWN_USE], ['skills/s/scripts/x.js', OWN_USE]]);
  assert.deepStrictEqual(findUnusedExports(sources),
    ['scripts/x.js a', 'scripts/x.js b', 'skills/s/scripts/x.js a', 'skills/s/scripts/x.js b']);
});

test('namespaceAccess_countsAsUse', () => {
  const sources = new Map([['scripts/x.js', OWN_USE], ['scripts/y.js', "const x = require('./x');\nx.a(x.b);\n"]]);
  assert.deepStrictEqual(findUnusedExports(sources), []);
});

test('nameInTheScriptStringOfAShellFile_countsAsUse', () => {
  const sources = new Map([['scripts/x.js', OWN_USE], ['scripts/y.sh', "node -e \"const x = require('./x'); x.a(); x.b();\"\n"]]);
  assert.deepStrictEqual(findUnusedExports(sources), []);
});

test('exportThatIsOnlyPassedOn_isReportedInBothFiles', () => {
  const passedOn = "const { a } = require('./x');\nmodule.exports = { a };\n";
  const sources = new Map([['scripts/x.js', 'function a() {}\nmodule.exports = { a };\n'], ['scripts/y.js', passedOn]]);
  assert.deepStrictEqual(findUnusedExports(sources), ['scripts/x.js a', 'scripts/y.js a']);
});

test('assignedAndRenamedExports_areReported', () => {
  const sources = new Map([['scripts/x.js',
    'function a() {}\nfunction b() {}\nmodule.exports = { publicA: a };\nmodule.exports.b = b;\n']]);
  assert.deepStrictEqual(findUnusedExports(sources), ['scripts/x.js b', 'scripts/x.js publicA']);
  sources.set('scripts/y.js', "const { publicA, b } = require('./x');\npublicA(b);\n");
  assert.deepStrictEqual(findUnusedExports(sources), []);
});

test('exceptionInOneFile_doesNotHideTheSameNameInAnother', () => {
  const excepted = 'function a() {}\nmodule.exports = {\n  a, // dhpk:unused-export-ok reason (approved by maintainer, expires 2027-01-31)\n};\n';
  const sources = new Map([['scripts/x.js', excepted], ['scripts/y.js', 'function a() {}\nmodule.exports = { a };\n']]);
  assert.deepStrictEqual(findUnusedExports(sources, '2027-01-01'), ['scripts/y.js a']);
  sources.set('scripts/x.js', excepted.replace('2027-01-31', '2099-99-99'));
  assert.deepStrictEqual(findUnusedExports(sources, '2027-01-01'), ['scripts/x.js a', 'scripts/y.js a']);
});

// #2581: only a test called the resolver, so the documented setting had no effect.
test('shellFunctionThatOnlyItsDefinitionAndACommentName_isReported', () => {
  const file = 'scripts/hooks/_lib/runtime-config.sh';
  const source = '# dhpk_codex_timeout_export <role>\ndhpk_codex_timeout_export() {\n  _dhpk_read "$1"\n}\n_dhpk_read() { echo "$1"; }\n';
  const sources = new Map([[file, source]]);
  assert.deepStrictEqual(findUnusedExports(sources), [`${file} dhpk_codex_timeout_export`]);
  assert.match(compare(findUnusedExports(sources), [])[0], /shell function 'dhpk_codex_timeout_export' has no production caller/);
  sources.set('scripts/hooks/run.sh', '. _lib/runtime-config.sh\ndhpk_codex_timeout_export worker\n');
  assert.deepStrictEqual(findUnusedExports(sources), []);
});

test('shellFunctionDefinedTwice_isNotItsOwnCaller', () => {
  const sources = new Map([['scripts/a.sh', 'log() { :; }\n'], ['scripts/b.sh', 'function log() { :; }\n']]);
  assert.deepStrictEqual(findUnusedExports(sources), ['scripts/a.sh log', 'scripts/b.sh log']);
});

test('shellFunctionNamedInAJavaScriptCommand_countsAsCalled', () => {
  const sources = new Map([['scripts/a.sh', 'state() { :; }\n'], ['scripts/b.js', "run('bash', ['-c', '. a.sh && state']);\n"]]);
  assert.deepStrictEqual(findUnusedExports(sources), []);
});

test('approvedShellException_hidesTheFunctionUntilItExpires', () => {
  const line = 'later() { # dhpk:unused-export-ok next stage (approved by Ann, expires 2026-12-31)\n:; }\n';
  const sources = new Map([['scripts/a.sh', line]]);
  assert.deepStrictEqual(findUnusedExports(sources, '2026-12-31'), []);
  assert.deepStrictEqual(findUnusedExports(sources, '2027-01-01'), ['scripts/a.sh later']);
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
  assert.match(compare(['a.js x'], [])[0], /a\.js: export 'x' has no production user; .*remove it from the export list and keep the code; otherwise delete it/);
  assert.match(compare([], ['a.js x'])[0], /'a\.js x' is fixed; run .*--prune/);
});

test('prune_dropsFixedEntriesAndNeverAddsOne', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unused-exports-'));
  const baseline = path.join(root, 'scripts/ci/unused-exports-baseline.json');
  fs.mkdirSync(path.dirname(baseline), { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(root, 'scripts/x.js'), 'function a() {}\nfunction b() {}\nmodule.exports = { a, b };\n');
  assert.throws(() => main([], root), /ENOENT/);
  fs.writeFileSync(baseline, 'not json');
  assert.throws(() => main([], root), SyntaxError);
  fs.writeFileSync(baseline, JSON.stringify(['scripts/x.js a', 'scripts/x.js gone']));
  assert.match(main(['--prune'], root).join('\n'), /^scripts\/x\.js: export 'b' has no production user/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(baseline, 'utf8')), ['scripts/x.js a']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('repository_hasNoNewUnusedExport', () => {
  assert.deepStrictEqual(main([]), []);
});

run('validate-unused-exports');
