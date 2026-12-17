'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test, run, assert } = require('./_lib/tinytest');
const oracle = require('./_lib/flow-drive-published-files');

const ROOT = path.join(__dirname, '..');
const ORACLE_FILE = path.join(ROOT, oracle.FLOW_DRIVE_ORACLE_PATH);
const STAGE_TESTS = [
  'tests/flow-drive-relocation.test.js',
  'tests/workflow-package-closure.test.js',
  'tests/verify-platform-packages.test.js',
  'tests/install-codex-skills.test.js',
];

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

test('the shared oracle loads and runs with zero require, filesystem, manifest, or generator access', () => {
  assert.strictEqual(oracle.FLOW_DRIVE_ORACLE_PATH, 'tests/_lib/flow-drive-published-files.js');
  assert.ok(fs.statSync(ORACLE_FILE).isFile(), 'FLOW_DRIVE_ORACLE_PATH must exist on disk');

  const source = fs.readFileSync(ORACLE_FILE, 'utf8');
  const codeOnly = stripComments(source);
  assert.doesNotMatch(codeOnly, /\brequire\s*\(/, 'oracle must not require any module');
  assert.doesNotMatch(codeOnly, /\bimport\b/, 'oracle must not use imports');
  assert.doesNotMatch(codeOnly, /\b(?:readFile|readdir|spawn|exec|distribution-inventory)\b/);

  const sandboxModule = { exports: {} };
  vm.runInNewContext(source, { module: sandboxModule, exports: sandboxModule.exports }, {
    filename: oracle.FLOW_DRIVE_ORACLE_PATH,
  });
  const isolated = sandboxModule.exports;
  const clone = (value) => JSON.parse(JSON.stringify(value));
  assert.deepStrictEqual(clone(isolated.FLOW_DRIVE_PUBLISHED_FILES), [...oracle.FLOW_DRIVE_PUBLISHED_FILES]);
  assert.deepStrictEqual(clone(isolated.projectSourceTree()), oracle.projectSourceTree());
  assert.deepStrictEqual(clone(isolated.projectPhysicalSkillTree()), oracle.projectPhysicalSkillTree());
  assert.deepStrictEqual(
    clone(isolated.projectBuiltPackage({ curatedChildren: ['php', 'swift'] })),
    oracle.projectBuiltPackage({ curatedChildren: ['php', 'swift'] }),
  );
  assert.deepStrictEqual(clone(isolated.projectCodexInstall()), oracle.projectCodexInstall());
});

test('FLOW_DRIVE_PUBLISHED_FILES is frozen, sorted, unique, and contains relative POSIX paths', () => {
  assert.strictEqual(Object.isFrozen(oracle.FLOW_DRIVE_PUBLISHED_FILES), true);
  assert.ok(oracle.FLOW_DRIVE_PUBLISHED_FILES.length > 0);
  const sortedUnique = [...new Set(oracle.FLOW_DRIVE_PUBLISHED_FILES)].sort();
  assert.deepStrictEqual([...oracle.FLOW_DRIVE_PUBLISHED_FILES], sortedUnique);
  for (const relative of oracle.FLOW_DRIVE_PUBLISHED_FILES) {
    assert.strictEqual(typeof relative, 'string');
    assert.ok(relative.length > 0);
    assert.ok(!relative.startsWith('/'), `must be relative: ${relative}`);
    assert.ok(!relative.includes('\\'), `must use POSIX separators: ${relative}`);
    assert.ok(!relative.split('/').includes('..'), `must not escape root: ${relative}`);
  }
});

test('stage projections exclude agents/ in built packages, merge curated children, and preserve Codex layout', () => {
  const expectedAll = [...oracle.FLOW_DRIVE_PUBLISHED_FILES].sort();
  assert.deepStrictEqual(oracle.projectSourceTree(), expectedAll);
  assert.deepStrictEqual(oracle.projectPhysicalSkillTree(), expectedAll);

  const built = oracle.projectBuiltPackage({ curatedChildren: ['swift', 'php'] });
  assert.deepStrictEqual(built.files, [
    'SKILL.md',
    'distribution.yaml',
    'references/migration.md',
    'references/production-diagnosability.md',
    'references/spec-delivery.md',
    'scripts/plan-tickets.js',
  ]);
  assert.deepStrictEqual(built.topLevelEntries, ['SKILL.md', 'distribution.yaml', 'references', 'scripts']);
  assert.deepStrictEqual(built.referenceEntries, [
    'migration.md',
    'php',
    'production-diagnosability.md',
    'spec-delivery.md',
    'swift',
  ]);

  const curatedOnlyRefs = oracle.projectBuiltPackage({
    curatedChildren: ['php'],
    files: ['SKILL.md', 'agents/openai.yaml'],
  });
  assert.deepStrictEqual(curatedOnlyRefs.topLevelEntries, ['SKILL.md', 'references']);
  assert.deepStrictEqual(curatedOnlyRefs.referenceEntries, ['php']);

  const noRefs = oracle.projectBuiltPackage({
    curatedChildren: [],
    files: ['SKILL.md', 'agents/openai.yaml'],
  });
  assert.deepStrictEqual(noRefs.topLevelEntries, ['SKILL.md']);
  assert.deepStrictEqual(noRefs.referenceEntries, []);

  const codex = oracle.projectCodexInstall();
  assert.deepStrictEqual(codex.files, expectedAll);
  assert.deepStrictEqual(codex.topLevelEntries, ['SKILL.md', 'agents', 'distribution.yaml', 'references', 'scripts']);
  assert.deepStrictEqual(codex.agentEntries, ['openai.yaml']);
  assert.deepStrictEqual(codex.referenceEntries, ['migration.md', 'production-diagnosability.md', 'spec-delivery.md']);
});

test('adding a reference diverges all four stage projections and assertion messages point to the shared oracle', () => {
  const withAddedRef = [...oracle.FLOW_DRIVE_PUBLISHED_FILES, 'references/new-guide.md'];
  assert.notDeepStrictEqual(oracle.projectSourceTree(withAddedRef), oracle.projectSourceTree());
  assert.notDeepStrictEqual(oracle.projectPhysicalSkillTree(withAddedRef), oracle.projectPhysicalSkillTree());
  assert.notDeepStrictEqual(
    oracle.projectBuiltPackage({ curatedChildren: ['php'], files: withAddedRef }).referenceEntries,
    oracle.projectBuiltPackage({ curatedChildren: ['php'] }).referenceEntries,
  );
  assert.notDeepStrictEqual(
    oracle.projectCodexInstall(withAddedRef).referenceEntries,
    oracle.projectCodexInstall().referenceEntries,
  );
  assert.match(oracle.flowDriveOracleMessage('built package references'), /tests\/_lib\/flow-drive-published-files\.js/);
});

test('all four stage tests consume the shared oracle without hard-coding the file list', () => {
  for (const relativePath of STAGE_TESTS) {
    const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
    assert.match(source, /require\(['"]\.\/_lib\/flow-drive-published-files['"]\)/, `${relativePath} must import the shared oracle`);
    assert.match(source, /\bflowDriveOracleMessage\b/, `${relativePath} must point failures at the shared oracle`);
    assert.doesNotMatch(source, /production-diagnosability\.md/, `${relativePath} must not hard-code Flow Drive published files`);
  }
});

run('flow-drive-published-files');
