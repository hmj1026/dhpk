'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const {
  FLOW_DRIVE_PUBLISHED_FILES,
  projectBuiltPackage,
  flowDriveOracleMessage,
} = require('./_lib/flow-drive-published-files');
const {
  resolveSurfaceSelection,
  cleanCheckoutReport,
  verifyDirectoryPlugin,
  coreFileBudgetWarnings,
  verifyStacksCommandGatePackages,
} = require('../scripts/ci/verify-platform-packages');
const { DIRECTORY_FILE_LIMIT, FILE_BUDGET_HEADROOM_WARN_THRESHOLD } = require('../scripts/lib/directory-plugin-conformance');

const ROOT = path.join(__dirname, '..');
const VERIFIER = path.join(ROOT, 'scripts', 'ci', 'verify-platform-packages.js');
const verifier = (...args) => spawnSync(process.execPath, [VERIFIER, ...args], { encoding: 'utf8' });

function collectRelativeFilesExcluding(root, excludedPrefixes, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (excludedPrefixes.has(relative)) continue;
    if (entry.isDirectory()) files.push(...collectRelativeFilesExcluding(root, excludedPrefixes, relative));
    else files.push(relative);
  }
  return files.sort();
}

test('directory-plugin is the only selectable verifier surface', () => {
  assert.deepStrictEqual(resolveSurfaceSelection(['directory-plugin']), {
    ok: true, requested: ['directory-plugin'], resolved: ['directory-plugin'],
  });
  for (const retired of ['agent-plugin', 'cursor-plugin', 'agy-plugin', 'codex-native', 'public-plugin', 'missing-surface']) {
    assert.match(resolveSurfaceSelection([retired]).error, /unknown package surface/, retired);
  }
});

test('the verifier refuses a retired package surface as a usage error', () => {
  for (const surface of ['agent-plugin', 'cursor-plugin', 'agy-plugin']) {
    const result = verifier('--surface', surface);
    assert.strictEqual(result.status, 2, result.stdout + result.stderr);
    assert.strictEqual(result.stdout, '', surface);
    assert.match(result.stderr, new RegExp(`unknown package surface '${surface}'`));
  }
});

test('the verifier checks only the committed Directory Plugin of a copy of HEAD and writes nothing', () => {
  const parent = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-platform-verify-'));
  const checkout = path.join(parent, 'checkout');
  let worktreeAdded = false;
  try {
    const added = spawnSync('git', ['worktree', 'add', '--detach', checkout, 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
    assert.strictEqual(added.status, 0, added.stdout + added.stderr);
    worktreeAdded = true;
    const result = verifier('--repo-root', checkout);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.strictEqual(report.verdict, 'PASS');
    assert.deepStrictEqual(Object.keys(report.surfaces), ['directory-plugin']);
    assert.strictEqual(Object.hasOwn(report, 'policyParity'), false);
    const status = spawnSync('git', ['status', '--porcelain=v1', '--untracked-files=all', '--ignored'], { cwd: checkout, encoding: 'utf8' });
    assert.strictEqual(status.stdout, '', 'the verifier must not build into the checkout');
  } finally {
    if (worktreeAdded) spawnSync('git', ['worktree', 'remove', '--force', checkout], { cwd: ROOT, encoding: 'utf8' });
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('the committed Directory Plugin carries the published Flow Drive files', () => {
  const skills = path.join(ROOT, 'dist', 'claude-marketplace', 'package', 'skills');
  const flowDrive = path.join(skills, 'flow-drive');
  const selection = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifests', 'marketplace-selection.json'), 'utf8'));
  const curatedChildren = selection.skills
    .filter((entry) => entry.owner === 'flow-drive' && entry.kind !== 'entry')
    .map((entry) => entry.id)
    .filter((id) => fs.existsSync(path.join(flowDrive, 'references', id)));
  // The listing package ships no distribution.yaml.
  const files = FLOW_DRIVE_PUBLISHED_FILES.filter((file) => file !== 'distribution.yaml');
  const expected = projectBuiltPackage({ curatedChildren, files });
  assert.deepStrictEqual(
    fs.readdirSync(flowDrive).sort(),
    expected.topLevelEntries,
    flowDriveOracleMessage('built package entries'),
  );
  assert.deepStrictEqual(
    fs.readdirSync(path.join(flowDrive, 'references')).sort(),
    expected.referenceEntries,
    flowDriveOracleMessage('built package references'),
  );
  assert.deepStrictEqual(
    collectRelativeFilesExcluding(flowDrive, new Set(curatedChildren.map((name) => `references/${name}`))),
    expected.files,
    flowDriveOracleMessage('built package file tree'),
  );
});

test('a dirty source checkout yields a FAIL report instead of a thrown stack trace', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dhpk-dirty-checkout-'));
  try {
    spawnSync('git', ['init', '-q'], { cwd: root });
    fs.writeFileSync(path.join(root, 'untracked.txt'), 'dirty\n');
    const report = cleanCheckoutReport(root);
    assert.deepStrictEqual(report, {
      verdict: 'FAIL',
      surfaces: {},
      errors: ['source checkout must be clean before generating provenance-bound package'],
    });
    fs.rmSync(path.join(root, 'untracked.txt'));
    assert.strictEqual(cleanCheckoutReport(root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Directory Plugin built from the committed tree passes conformance and claude validate', () => {
  const result = verifyDirectoryPlugin({ root: ROOT });
  assert.deepStrictEqual(result.errors, []);
  assert.strictEqual(result.conformance, 'PASS');
});

test('core package file budget has no warning above the headroom threshold', () => {
  const count = DIRECTORY_FILE_LIMIT - FILE_BUDGET_HEADROOM_WARN_THRESHOLD - 1;
  assert.deepStrictEqual(coreFileBudgetWarnings(count), []);
});

test('core package file budget emits exactly one warning at or below the threshold', () => {
  for (const count of [DIRECTORY_FILE_LIMIT - FILE_BUDGET_HEADROOM_WARN_THRESHOLD, 510, DIRECTORY_FILE_LIMIT]) {
    const warnings = coreFileBudgetWarnings(count);
    assert.strictEqual(warnings.length, 1, JSON.stringify(warnings));
    assert.strictEqual(warnings[0].rule, 'file-budget-headroom');
    assert.ok(warnings[0].message.includes(String(count)), warnings[0].message);
    assert.ok(warnings[0].message.includes(String(DIRECTORY_FILE_LIMIT)), warnings[0].message);
    assert.ok(warnings[0].message.includes(String(DIRECTORY_FILE_LIMIT - count)), warnings[0].message);
  }
});

test('core package file budget emits no headroom warning over the limit', () => {
  assert.deepStrictEqual(coreFileBudgetWarnings(DIRECTORY_FILE_LIMIT + 1), []);
});

test('verifyDirectoryPlugin reports the limit and headroom warnings without failing', () => {
  const result = verifyDirectoryPlugin({ root: ROOT });
  assert.strictEqual(result.fileLimit, DIRECTORY_FILE_LIMIT);
  assert.deepStrictEqual(result.warnings, coreFileBudgetWarnings(result.fileCount));
  assert.deepStrictEqual(result.errors, []);
  assert.strictEqual(result.conformance, 'PASS');
});

test('package verifier smoke checks the isolated command gate in both Stacks packages', () => {
  assert.deepStrictEqual(verifyStacksCommandGatePackages({ root: ROOT }), []);
});

test('directory verification fails when the required dhpk-lite package is missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-missing-lite-'));
  try {
    fs.cpSync(path.join(ROOT, 'dist', 'claude-marketplace'), path.join(root, 'dist', 'claude-marketplace'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(root, 'package.json'));
    const result = verifyDirectoryPlugin({ root });
    assert.strictEqual(result.structural, 'FAIL');
    assert.strictEqual(result.conformance, 'FAIL');
    assert.ok(result.errors.some((error) => error.startsWith('dhpk-lite is missing:')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('verify-platform-packages');
