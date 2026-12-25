'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const sp = require('../scripts/lib/simplification-pass');
const { OUTPUT: CODEX_AGENTS_PAYLOAD } = require('../scripts/ci/gen-codex-agents-payload');

const BRANCH = 'feat/2088-simplification-pass-gate';
const HEAD = 'a'.repeat(40);
const entry = (file, added = 0, deleted = 0, binary = false) => ({ path: file, added, deleted, binary });
const required = (...entries) => sp.simplificationPassRequired(entries).required;

const REPORT = [
  'Simplification pass: PASS',
  `Simplification pass · ${BRANCH} · ${HEAD}`,
  '',
  '## Refactoring Summary',
  '',
  '## Angles',
  '',
  '- Reuse: reviewed',
  '- Simplification: reviewed',
  '- Efficiency: reviewed',
  '- Altitude: reviewed',
  '',
  '### Skipped',
  '',
  '- [a.js:3] Rename the flag — Reason: behavior change',
  '- [b.js:9] Split the module — Reason: out of scope',
  '',
  '## Test Results',
  '',
  '- Baseline: PASS — `npm test`',
  '- Final: PASS — `npm test`',
  '',
].join('\n');
const PR_BODY = 'Notes\nRename the flag\n';
const verify = (report, overrides = {}) => sp.verifySimplificationPassReport(report,
  { branch: BRANCH, head: HEAD, prBody: PR_BODY, ...overrides });

test('constants and angle names are fixed in code', () => {
  assert.strictEqual(sp.SIMPLIFICATION_PASS_MIN_LINES, 50);
  assert.strictEqual(sp.SIMPLIFICATION_PASS_MIN_SOURCE_FILES, 3);
  assert.deepStrictEqual([...sp.ANGLES], ['Reuse', 'Simplification', 'Efficiency', 'Altitude']);
});

test('classify separates prose, generated, test and source paths', () => {
  const cases = {
    'docs/a.md': 'prose', 'changelog.d/x.md': 'prose', 'README.md': 'prose',
    'dist/plugin/a.js': 'generated', 'codex/skills/x/SKILL.md': 'generated',
    'codex/supporting/a.md': 'generated', 'manifests/distribution-inventory.json': 'generated',
    [CODEX_AGENTS_PAYLOAD]: 'generated',
    'tests/a.test.js': 'test', 'scripts/a.js': 'source', 'skills/x/SKILL.md': 'source', 'codex/guidance.md': 'source',
  };
  for (const [file, kind] of Object.entries(cases)) assert.strictEqual(sp.classify(file), kind, file);
});

test('line threshold: 49 does not require, 50 does', () => {
  assert.strictEqual(required(entry('scripts/a.js', 30, 19)), false);
  assert.strictEqual(required(entry('scripts/a.js', 30, 20)), true);
});

test('source file threshold: 2 files do not require, 3 do', () => {
  assert.strictEqual(required(entry('scripts/a.js', 1), entry('scripts/b.js', 1)), false);
  assert.strictEqual(required(entry('scripts/a.js', 1), entry('scripts/b.js', 1), entry('scripts/c.js', 1)), true);
});

test('test files add lines but never count as source files', () => {
  assert.strictEqual(required(entry('scripts/a.js', 10), entry('tests/a.test.js', 40)), true);
  assert.strictEqual(required(entry('scripts/a.js', 1), entry('tests/a.test.js', 1), entry('tests/b.test.js', 1), entry('tests/c.test.js', 1)), false);
});

test('test-only, prose-only and generated-only diffs never require it', () => {
  assert.strictEqual(required(entry('tests/a.test.js', 500)), false);
  assert.strictEqual(required(entry('docs/a.md', 500), entry('README.md', 500)), false);
  assert.strictEqual(required(entry('dist/plugin/a.js', 500), entry('codex/skills/a', 500)), false);
});

test('prose and generated lines are ignored beside a small source change', () => {
  assert.strictEqual(required(entry('scripts/a.js', 5), entry('docs/a.md', 500), entry('dist/x.js', 500)), false);
});

test('a rename counts as one source file with its own line counts', () => {
  const [renamed] = sp.parseNumstat('0\t0\t\0scripts/old.js\0scripts/new.js\0');
  assert.deepStrictEqual(renamed, { path: 'scripts/new.js', added: 0, deleted: 0, binary: false });
  assert.strictEqual(required(renamed), false);
  assert.strictEqual(required({ ...renamed, added: 50 }), true);
});

test('a binary source path is one source file, unmeasurable, and requires it', () => {
  const [binary] = sp.parseNumstat('-\t-\tscripts/blob.bin\0');
  assert.strictEqual(binary.binary, true);
  const decision = sp.simplificationPassRequired([binary]);
  assert.deepStrictEqual([decision.required, decision.sourceFiles, decision.unmeasurable], [true, 1, true]);
  assert.strictEqual(required(entry('dist/blob.bin', 0, 0, true)), false);
});

test('parseNumstat rejects a malformed record', () => {
  assert.throws(() => sp.parseNumstat('garbage\0'), /invalid git numstat record/);
});

test('a complete report verifies', () => assert.doesNotThrow(() => verify(REPORT)));

test('an empty skipped list marker is accepted', () => {
  assert.doesNotThrow(() => verify(REPORT.replace(/- \[a\.js:3\].*\n- \[b\.js:9\].*\n/, '- none\n')));
});

test('each invalid report is rejected with the failed check named', () => {
  const cases = [
    [REPORT.replace('Simplification pass: PASS', 'Simplification pass: FAIL'), {}, /first line/],
    [REPORT.replace(HEAD, 'b'.repeat(40)), {}, /sha .* differs from head/],
    [REPORT, { branch: 'other/branch' }, /branch .* differs/],
    [REPORT.replace(` · ${BRANCH} ·`, ' ·'), {}, /missing header/],
    [REPORT.replace('- Efficiency: reviewed\n', ''), {}, /angle Efficiency is missing/],
    [REPORT.replace('- Altitude: reviewed', '- Altitude: skipped'), {}, /angle Altitude is not reviewed/],
    [REPORT.replace('## Angles', '## Other'), {}, /missing ## Angles/],
    [REPORT.replace('### Skipped', '### Other'), {}, /missing ### Skipped/],
    [REPORT.replace('Reason: out of scope', 'Reason: lazy'), {}, /skipped bullet needs/],
    [REPORT.replace('- Final: PASS', '- Final: FAIL'), {}, /missing "Final: PASS"/],
    [REPORT, { prBody: 'unrelated' }, /behavior change finding is not in the PR body: Rename the flag/],
  ];
  for (const [report, overrides, pattern] of cases) assert.throws(() => verify(report, overrides), pattern, String(pattern));
});

test('the code-simplify output template carries every string the validator requires', () => {
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'code-simplify', 'SKILL.md'), 'utf8');
  const required = [sp.REPORT_PASS, 'Simplification pass · <branch> · <sha>', sp.ANGLES_HEADING, sp.SKIPPED_HEADING, sp.FINAL_PASS,
    ...sp.ANGLES.map((angle) => `- ${angle}: reviewed`), ...sp.SKIP_REASONS.map((reason) => reason)];
  for (const text of required) assert.ok(skill.includes(text), `code-simplify template missing ${text}`);
  const [, template] = /```markdown\n([\s\S]*?)```/.exec(skill);
  assert.ok(template.startsWith(`${sp.REPORT_PASS}\n`), 'template must start with the pass line');
});

run('simplification-pass');
