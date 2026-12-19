'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run } = require('./_lib/tinytest');
const { snapshotProject } = require('../skills/library-author/scripts/matrix-snapshot');
const { registerLocalToolFixtures } = require('./_lib/skill-local-tool-fixtures');
const { runFixture } = require('./_lib/skill-directory-fixtures');
const SCRIPT = path.join(__dirname, '..', 'skills', 'library-author', 'scripts', 'matrix-snapshot.js');

function withProject(runProject) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk matrix snapshot '));
  try {
    runProject(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function write(root, relative, contents) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

test('snapshot reports composer constraints, workflow matrix keys, and PHPUnit suites', () => withProject((root) => {
  write(root, 'composer.json', JSON.stringify({
    require: { php: '^8.1 || ^8.2', 'vendor/runtime': '^3.0' },
    'require-dev': { 'vendor/test': '^1.0 || ^2.0' },
  }));
  write(root, '.github/workflows/matrix.yml', 'jobs:\n  test:\n    strategy:\n      matrix:\n        php: [8.1, 8.2]\n');
  write(root, '.github/workflows/single.yaml', 'jobs:\n  lint:\n    runs-on: ubuntu-latest\n');
  write(root, '.gitlab-ci.yml', 'test:\n  image: node:24\n');
  write(root, 'phpunit.xml', '<phpunit><testsuites><testsuite name="unit"/></testsuites></phpunit>');
  write(root, 'phpunit.xml.dist', '<phpunit><testsuites><testsuite name="integration"/></testsuites></phpunit>');

  const result = snapshotProject(root);
  assert.strictEqual(result.status, 'OK');
  assert.deepStrictEqual(result.composer, {
    php: { constraint: '^8.1 || ^8.2', multi_version: true },
    require: {
      php: { constraint: '^8.1 || ^8.2', multi_version: true },
      'vendor/runtime': { constraint: '^3.0', multi_version: false },
    },
    'require-dev': {
      'vendor/test': { constraint: '^1.0 || ^2.0', multi_version: true },
    },
  });
  assert.deepStrictEqual(result.ci, [
    { file: '.github/workflows/matrix.yml', has_matrix: true },
    { file: '.github/workflows/single.yaml', has_matrix: false },
    { file: '.gitlab-ci.yml', has_matrix: false },
  ]);
  assert.deepStrictEqual(result.phpunit, [
    { file: 'phpunit.xml', testsuites: ['unit'] },
    { file: 'phpunit.xml.dist', testsuites: ['integration'] },
  ]);
  assert.strictEqual(result.applicable, true);
  assert.deepStrictEqual(result.skipped, []);
}));

test('single-version projects stay applicable false when optional files are absent', () => withProject((root) => {
  write(root, 'composer.json', JSON.stringify({
    require: { php: '^8.2', 'vendor/runtime': '^3.0' },
    'require-dev': {},
  }));
  const result = snapshotProject(root);
  assert.strictEqual(result.status, 'OK');
  assert.deepStrictEqual(result.ci, []);
  assert.deepStrictEqual(result.phpunit, []);
  assert.deepStrictEqual(result.skipped, []);
  assert.strictEqual(result.applicable, false);
}));

test('invalid or absent composer input is unavailable and never reports applicability', () => withProject((root) => {
  const missing = snapshotProject(root);
  assert.strictEqual(missing.status, 'UNAVAILABLE');
  assert.match(missing.diagnostic, /composer\.json/);
  assert.ok(!Object.hasOwn(missing, 'applicable'));

  write(root, 'composer.json', '{invalid json');
  const invalidJson = snapshotProject(root);
  assert.strictEqual(invalidJson.status, 'UNAVAILABLE');
  assert.match(invalidJson.diagnostic, /composer\.json/);
  assert.match(invalidJson.diagnostic, /JSON|position|property/i);
  assert.ok(!Object.hasOwn(invalidJson, 'applicable'));

  write(root, 'composer.json', JSON.stringify({ require: [] }));
  const invalidRequire = snapshotProject(root);
  assert.strictEqual(invalidRequire.status, 'UNAVAILABLE');
  assert.match(invalidRequire.diagnostic, /require/);
  assert.ok(!Object.hasOwn(invalidRequire, 'applicable'));
}));

test('CLI prints unavailable JSON and exits 2 for a missing composer manifest', () => withProject((root) => {
  const result = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.strictEqual(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.strictEqual(report.status, 'UNAVAILABLE');
  assert.match(report.diagnostic, /composer\.json/);
  assert.ok(!Object.hasOwn(report, 'applicable'));

  write(root, 'composer.json', '{invalid json');
  const invalid = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.strictEqual(invalid.status, 2, invalid.stderr);
  const invalidReport = JSON.parse(invalid.stdout);
  assert.strictEqual(invalidReport.status, 'UNAVAILABLE');
  assert.match(invalidReport.diagnostic, /invalid JSON/);
  assert.ok(!Object.hasOwn(invalidReport, 'applicable'));
}));

test('symlinked composer input is unavailable and unreadable optional files are skipped', () => withProject((root) => {
  const outside = path.join(root, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify({ require: {} }));
  fs.symlinkSync(outside, path.join(root, 'composer.json'));
  const linkedComposer = snapshotProject(root);
  assert.strictEqual(linkedComposer.status, 'UNAVAILABLE');
  assert.match(linkedComposer.diagnostic, /symlink/i);
  assert.ok(!Object.hasOwn(linkedComposer, 'applicable'));

  fs.unlinkSync(path.join(root, 'composer.json'));
  write(root, 'composer.json', JSON.stringify({ require: { php: '^8.2' }, 'require-dev': {} }));
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
  fs.symlinkSync(outside, path.join(root, '.github', 'workflows', 'linked.yml'));
  fs.symlinkSync(outside, path.join(root, 'phpunit.xml'));
  const result = snapshotProject(root);
  assert.strictEqual(result.status, 'OK');
  assert.deepStrictEqual(result.ci, []);
  assert.deepStrictEqual(result.phpunit, []);
  assert.strictEqual(result.skipped.length, 2);
  assert.ok(result.skipped.every((item) => /symlink/i.test(item.reason)));
  assert.strictEqual(result.applicable, false);
}));

test('local tool fixtures run each public script case once', () => {
  const fixtures = registerLocalToolFixtures();
  for (const id of ['library-author-matrix-snapshot-ok', 'library-author-matrix-snapshot-unavailable']) {
    assert.ok(fixtures[id], `${id} must be registered`);
    assert.strictEqual(fixtures[id].skill, 'library-author');
    assert.strictEqual(fixtures[id].entry, 'scripts/matrix-snapshot.js');
    assert.ok(Number.isInteger(fixtures[id].expected.status));
    assert.strictEqual(typeof fixtures[id].assert, 'function');
  }
  assert.strictEqual(fixtures['library-author-matrix-snapshot-ok'].expected.status, 0);
  assert.strictEqual(fixtures['library-author-matrix-snapshot-unavailable'].expected.status, 2);

  for (const id of ['library-author-matrix-snapshot-ok', 'library-author-matrix-snapshot-unavailable']) {
    withProject((projectDir) => {
      let runs = 0;
      const context = {
        projectDir,
        run(entry, args) {
          runs += 1;
          assert.strictEqual(entry, 'scripts/matrix-snapshot.js');
          return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: projectDir, encoding: 'utf8' });
        },
      };
      runFixture(id, context);
      assert.strictEqual(runs, 1, `${id} should run the public script once`);
    });
  }
});

run('library-author-matrix-snapshot');
