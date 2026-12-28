'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const strictAssert = require('node:assert/strict');
const { formatHeadingSpacing, findUnformattedSpecs } = require('../scripts/ci/format-openspec-specs');
const { GENERATORS } = require('../scripts/ci/gen-fixpoint');
const { compare, findUnusedExports, main } = require('../scripts/ci/validate-unused-exports');

// --- validate spec counts ---

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'validate-spec-counts.js');

function validate(root) {
  return spawnSync(process.execPath, [SCRIPT, '--repo-root', root], { encoding: 'utf8' });
}

// Runs the command on a temporary repository; without text it has no specs.
function validateSpec(text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-spec-counts-'));
  try {
    if (text !== undefined) {
      const directory = path.join(root, 'openspec', 'specs', 'sample');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'spec.md'), text);
    }
    return validate(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('reports exact inventory counts in digits and in words', () => {
  const statements = [
    'the canonical catalog SHALL contain exactly 65 skills',
    'exactly 9 live `portable-family` entries',
    'exactly 56 live entries whose public name retains the prefix',
    'each contains exactly 37 selected stable IDs',
    'retain all six protected GitNexus stable IDs',
    'resolve the fifteen public stable IDs',
    'the common 15-entry selection',
    'SHALL be the 15 public entry IDs',
    'all 16 direct roles are present',
    '12 generated roles',
    'all twenty-one catalog entries',
    'fifteen common public entries',
    'Sixty-five skills are published',
    'exactly **65** skills',
    'exactly `65` skills',
    'all 37 stable identifiers',
    'all 37 stable ids',
    '65 skill entries',
  ];
  const result = validateSpec(statements.join('\n\n'));
  assert.strictEqual(result.status, 1, result.stdout);
  const lines = [...result.stderr.matchAll(/spec\.md:(\d+):/g)].map((match) => Number(match[1]));
  assert.deepStrictEqual(lines, statements.map((_, index) => index * 2 + 1), result.stderr);
});

test('leaves limits, structural numbers, identifiers and closed historical sets alone', () => {
  const statements = [
    'exits with status 2 and the entry is kept',
    'the default is `360` for all roles',
    'at most 8 entries are read',
    'the four-role roster',
    'one skill has invalid frontmatter',
    'REQ-3: Skill directories SHALL declare mappings',
    'Next.js 16 hard-requires React 19',
    'none of the eleven retired IDs is emitted',
    'any of the 21 approved predecessor stable IDs',
    'Stale 6-skills claim is gone',
    'a `1.1.0` receipt entry',
    'the historical 21-ID ledger',
    'exit 64. Skills are kept',
    'a maximum of 8 roles',
    'a minimum of 8 skills',
    'the run exceeds 8 entries',
    'the first 10 entries',
    'keeps the last 20 entries',
    'between 2 and 5 skills',
    '1. **Given** 2 entries with the same id',
    'when 2 roles share a name',
    'Node 24 runs skill scripts',
    'Python 3 helper skills',
    'HTTP 404 role',
    'the command ends with exit status 2\nSkill loading continues',
  ];
  const result = validateSpec(statements.join('\n\n'));
  assert.strictEqual(result.status, 0, result.stderr);
});

test('names the file, the line and the remedy for a count that wraps', () => {
  const result = validateSpec('# spec\n\nThe projection has 16 direct\nroles.\n');
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /openspec\/specs\/sample\/spec\.md:3: exact inventory count '16 direct roles'; state the rule and not the number/);
});

test('fails on the former parity text and passes on the rule', () => {
  const former = validateSpec('For this inventory revision the canonical catalog SHALL contain exactly 65 skills.\n');
  assert.strictEqual(former.status, 1, former.stdout);
  const rule = validateSpec('Every surface SHALL derive membership from the same inventory revision.\n');
  assert.strictEqual(rule.status, 0, rule.stderr);
});

test('a missing specs directory fails with a clear message', () => {
  const result = validateSpec();
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /openspec\/specs is missing/);
});

test('a specs directory without a spec file fails with a clear message', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-spec-counts-'));
  try {
    fs.mkdirSync(path.join(root, 'openspec', 'specs', 'empty'), { recursive: true });
    const result = validate(root);
    assert.strictEqual(result.status, 1, result.stdout);
    assert.match(result.stderr, /openspec\/specs has no spec file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the repository specs state no inventory count', () => {
  const result = validate(ROOT);
  assert.strictEqual(result.status, 0, result.stderr);
});

// --- validate spec paths ---

const SPEC_PATHS_SCRIPT = path.join(ROOT, 'scripts', 'ci', 'validate-spec-paths.js');
const SPEC = 'openspec/specs/sample/spec.md';
const ALLOWED = 'scripts/ci/spec-paths-allowed.json';

function write(root, file, text) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

// Runs the command on a temporary repository. A null value leaves a file out.
function validateRepo({ spec = null, allowed = {}, extraFiles = {}, git = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-spec-paths-'));
  try {
    write(root, 'scripts/lib/tracked.js', '');
    if (spec !== null) write(root, SPEC, spec);
    if (allowed !== null) write(root, ALLOWED, JSON.stringify(allowed));
    for (const [file, text] of Object.entries(extraFiles)) write(root, file, text);
    if (git) {
      for (const args of [['init', '-q'], ['add', '-A']]) {
        assert.strictEqual(spawnSync('git', ['-C', root, ...args]).status, 0);
      }
    }
    return spawnSync(process.execPath, [SPEC_PATHS_SCRIPT, '--repo-root', root], {
      encoding: 'utf8',
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(root) },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a new unknown path fails and names the file, the line and the path', () => {
  const result = validateRepo({ spec: '# sample\n\nRun `node scripts/lib/gone.js:12 --check`.\n' });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /openspec\/specs\/sample\/spec\.md:3: 'scripts\/lib\/gone\.js' is not a tracked file or directory/);
});

test('a path below a removed top-level directory fails', () => {
  const result = validateRepo({ spec: 'The package `plugins/dhpk-agent/` is published.\n' });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /'plugins\/dhpk-agent'/);
});

test('tracked paths, patterns, placeholders and other texts pass', () => {
  const result = validateRepo({
    spec: [
      '`scripts/lib/tracked.js` `scripts/lib/` `./scripts/lib/tracked.js#usage` `scripts/lib/tracked.js:3-9`.',
      '`scripts/*.js` `scripts/<name>.js` `scripts/{a,b}.js` `scripts/$NAME` `scripts/...` `scripts/[id]`.',
      '`~/.gemini/config/plugins/dhpk/` `/dhpk:do` `name/description` `gone.js`.',
      '`scripts/lib/tracked.js:` `scripts/lib/tracked.js::name` `scripts/lib/tracked.js:fn`.',
    ].join('\n'),
  });
  assert.strictEqual(result.status, 0, result.stderr);
});

test('an allowed path passes, by name or below an allowed directory', () => {
  const result = validateRepo({
    spec: 'Reads `scripts/verify.env` and `scripts/artifacts/a/b.md`.\n',
    allowed: { 'scripts/verify.env': 'consumer file', 'scripts/artifacts/': 'run-time output' },
  });
  assert.strictEqual(result.status, 0, result.stderr);
});

test('an allow entry that names specs allows the path in those specs only', () => {
  const spec = 'The package `plugins/dhpk/` is retired.\n';
  const entry = (specs) => ({ 'plugins/dhpk': { reason: 'named for its retirement', specs } });
  const listed = validateRepo({ spec, allowed: entry([SPEC]) });
  assert.strictEqual(listed.status, 0, listed.stderr);
  const other = validateRepo({ spec, allowed: entry(['openspec/specs/other/spec.md']) });
  assert.strictEqual(other.status, 1, other.stdout);
  assert.match(other.stderr, /openspec\/specs\/sample\/spec\.md:1: 'plugins\/dhpk'/);
  assert.match(other.stderr, /spec-paths-allowed\.json: 'plugins\/dhpk' allows nothing/);
});

test('an allow entry that allows nothing fails', () => {
  const result = validateRepo({
    spec: '`scripts/lib/tracked.js`\n',
    allowed: { 'scripts/verify.env': 'consumer file', 'scripts/lib/tracked.js': 'tracked' },
  });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /spec-paths-allowed\.json: 'scripts\/verify\.env' allows nothing; remove the entry/);
  assert.match(result.stderr, /spec-paths-allowed\.json: 'scripts\/lib\/tracked\.js' allows nothing/);
});

test('an allow entry without a reason fails', () => {
  const result = validateRepo({ spec: '`scripts/verify.env`\n', allowed: { 'scripts/verify.env': '' } });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /spec-paths-allowed\.json: 'scripts\/verify\.env' has no reason/);
});

test('no list of known cases can hide an unknown path', () => {
  const result = validateRepo({
    spec: '`scripts/gone.js`\n',
    extraFiles: { 'scripts/ci/spec-paths-baseline.json': JSON.stringify([`${SPEC} scripts/gone.js`]) },
  });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /'scripts\/gone\.js' is not a tracked file or directory/);
});

test('tracked files that cannot be read fail the check', () => {
  const result = validateRepo({ spec: 'text\n', git: false });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /cannot list the tracked files/);
});

test('a missing specs directory or allow list fails with a clear message', () => {
  for (const [options, message] of [
    [{}, /openspec\/specs is missing or has no spec file/],
    [{ spec: 'text\n', allowed: null }, /cannot read scripts\/ci\/spec-paths-allowed\.json/],
  ]) {
    const result = validateRepo(options);
    assert.strictEqual(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
  }
});

test('the repository specs name no unknown path', () => {
  const result = spawnSync(process.execPath, [SPEC_PATHS_SCRIPT, '--repo-root', ROOT], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
});

// --- format openspec specs ---

// The shape `openspec archive` wrote before 27148a8a fixed it by hand.
const ARCHIVED = [
  '# x Specification',
  '',
  '## Purpose',
  'Defines x.',
  '',
  '#### Scenario: one',
  '- **WHEN** a',
  '- **THEN** b',
  '',
].join('\n');

test('adds the blank line markdownlint MD022 needs below each heading', () => {
  assert.strictEqual(formatHeadingSpacing(ARCHIVED), [
    '# x Specification',
    '',
    '## Purpose',
    '',
    'Defines x.',
    '',
    '#### Scenario: one',
    '',
    '- **WHEN** a',
    '- **THEN** b',
    '',
  ].join('\n'));
});

test('adds the blank line above a heading and leaves fenced code alone', () => {
  const input = 'text\n## H\n\n```md\n## not a heading\nbody\n```\n';
  assert.strictEqual(formatHeadingSpacing(input), 'text\n\n## H\n\n```md\n## not a heading\nbody\n```\n');
});

test('collapses the double blank line below Purpose (MD012) outside fences only', () => {
  assert.strictEqual(formatHeadingSpacing('## Purpose\n\n\nText\n```\na\n\n\nb\n```\n'), '## Purpose\n\nText\n```\na\n\n\nb\n```\n');
});

test('is idempotent on formatted text', () => {
  const once = formatHeadingSpacing(ARCHIVED);
  assert.strictEqual(formatHeadingSpacing(once), once);
});

test('every tracked openspec spec has blank lines around headings (fix: npm run gen:fixpoint)', () => {
  assert.deepStrictEqual(findUnformattedSpecs(ROOT), [], 'run `npm run gen:fixpoint` to format these specs');
});

test('gen:fixpoint formats openspec specs', () => {
  assert.ok(GENERATORS.some((g) => g.name === 'format-openspec-specs'));
});

// --- validate typecheck ---

test('workspace, local validation and full CI use the pinned checker', () => {
  const root = require('../package.json');
  strictAssert.ok(!root.dependencies && !root.devDependencies);
  strictAssert.ok(root.workspaces.includes('tools/typecheck'));
  const pkg = require('../tools/typecheck/package.json');
  strictAssert.equal(pkg.private, true);
  strictAssert.match(pkg.devDependencies.typescript, /^\d+\.\d+\.\d+$/);
  strictAssert.match(pkg.devDependencies['@types/node'], /^24\.\d+\.\d+$/);
  strictAssert.match(root.scripts.validate, /npm run validate:typecheck/);
  strictAssert.match(root.scripts['validate:typecheck'], /scripts\/ci\/validate-typecheck.js/);
  const read = file => fs.readFileSync(path.join(__dirname, '../.github', file), 'utf8');
  strictAssert.match(read('actions/setup-dhpk-test-env/action.yml'), /--workspace=tools\/typecheck/);
  strictAssert.match(read('workflows/ci.yml'), /preflight:[\s\S]*mode == 'full'\s+run: npm run validate:typecheck/);
});

test('isolated CLI compares injected diagnostics and fails closed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typecheck-'));
  try {
    checkDiagnostics(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function checkDiagnostics(dir) {
  fs.mkdirSync(path.join(dir, 'scripts/ci'), { recursive: true });
  const cli = 'scripts/ci/validate-typecheck.js';
  fs.copyFileSync(path.join(__dirname, '..', cli), path.join(dir, cli));
  const compiler = path.join(dir, 'node_modules/typescript/bin/tsc');
  const inject = (output, status = 2) =>
    fs.writeFileSync(compiler, `console.log(${JSON.stringify(output)}); process.exitCode = ${status};`);
  function check(status, pattern, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
    const log = result.stdout + result.stderr;
    strictAssert.equal(result.status, status, log);
    strictAssert.match(log, pattern);
  }
  check(1, /npm ci --workspace=tools\/typecheck --workspace=tools\/markdown-lint --ignore-scripts/);
  fs.mkdirSync(path.dirname(compiler), { recursive: true });
  const error = 'scripts/a.js(1,2): error TS2339: missing';
  inject(error);
  check(1, /--write/);
  check(0, /baseline/i, '--write');
  check(0, /./);
  inject(error + '\n' + error);
  check(1, /scripts\/a.js.*TS2339[\s\S]*missing[\s\S]*missing/);
  inject(error.replace('2339', '2353'));
  check(1, /TS2353/);
  inject(error.replace('a.js', 'b.js'));
  check(1, /b.js/);
  inject('', 0);
  check(0, /notice.*a.js.*TS2339/i);
  inject('unrecognized');
  check(1, /compiler/i, '--write');
  inject(error, 1);
  check(1, /compiler/i);
  fs.writeFileSync(path.join(dir, 'scripts/ci/typecheck-baseline.json'), '{');
  inject('', 0);
  check(1, /baseline/i);
}

// --- validate unused exports ---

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

run('validate-specs');
