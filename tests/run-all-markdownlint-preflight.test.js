'use strict';

// Run-all must catch missing Markdown lint tooling before starting suites that
// invoke the validator, while leaving unrelated selections unaffected (#1802).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const REPO = path.join(__dirname, '..');
const INSTALL_COMMAND = 'npm ci --workspace=tools/typecheck --workspace=tools/markdown-lint --ignore-scripts';
const FIXTURES = [];

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-run-all-markdownlint-'));
  FIXTURES.push(root);
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(path.join(testsDir, '_lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts', 'ci'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tools', 'markdown-lint'), { recursive: true });
  fs.cpSync(path.join(REPO, 'scripts', 'lib'), path.join(root, 'scripts', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'tests', 'run-all.js'), path.join(testsDir, 'run-all.js'));
  fs.copyFileSync(path.join(REPO, 'tests', '_lib', 'tinytest.js'), path.join(testsDir, '_lib', 'tinytest.js'));
  fs.copyFileSync(
    path.join(REPO, 'scripts', 'ci', 'validate-markdown.js'),
    path.join(root, 'scripts', 'ci', 'validate-markdown.js'),
  );
  fs.copyFileSync(
    path.join(REPO, 'tools', 'markdown-lint', 'package.json'),
    path.join(root, 'tools', 'markdown-lint', 'package.json'),
  );
  return root;
}

function addTestFile(root, name) {
  const file = path.join(root, 'tests', name);
  fs.writeFileSync(file, [
    "const fs = require('node:fs');",
    "const { test, run } = require('./_lib/tinytest');",
    "test('writes the run marker', () => fs.writeFileSync(process.env.DHPK_RUN_ALL_MARKER, 'ran'));",
    "run('markdownlint-preflight-fixture');",
    '',
  ].join('\n'));
  return file;
}

function runRunner(root, file, marker) {
  return spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js'), path.relative(root, file)], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, DHPK_TEST_JOBS: '1', DHPK_RUN_ALL_MARKER: marker },
  });
}

function cleanup() {
  for (const root of FIXTURES.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}

test('fails before an affected selected suite runs when markdownlint-cli2 is missing', () => {
  const root = makeFixture();
  try {
    const marker = path.join(root, 'suite-ran');
    const file = addTestFile(root, 'validate-markdown.test.js');
    const result = runRunner(root, file, marker);

    assert.notStrictEqual(result.status, 0, `expected preflight failure, got stdout=${result.stdout}`);
    assert.ok(`${result.stdout}\n${result.stderr}`.includes(INSTALL_COMMAND));
    assert.strictEqual(fs.existsSync(marker), false, 'the selected suite must not start');
  } finally {
    cleanup();
  }
});

test('fails when the selected frontmatter suite has a mismatched markdownlint-cli2 version', () => {
  const root = makeFixture();
  try {
    const marker = path.join(root, 'suite-ran');
    const file = addTestFile(root, 'validate-frontmatter-yaml.test.js');
    const packageDir = path.join(root, 'node_modules', 'markdownlint-cli2');
    fs.mkdirSync(path.join(packageDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
      name: 'markdownlint-cli2',
      version: '0.0.0',
      bin: { 'markdownlint-cli2': './bin/cli.js' },
    }));
    fs.writeFileSync(path.join(packageDir, 'bin', 'cli.js'), '');
    const result = runRunner(root, file, marker);

    assert.notStrictEqual(result.status, 0, `expected version preflight failure, got stdout=${result.stdout}`);
    assert.ok(`${result.stdout}\n${result.stderr}`.includes(INSTALL_COMMAND));
    assert.strictEqual(fs.existsSync(marker), false, 'the selected suite must not start');
  } finally {
    cleanup();
  }
});

test('runs an unrelated selected suite when markdownlint-cli2 is missing', () => {
  const root = makeFixture();
  try {
    const marker = path.join(root, 'suite-ran');
    const file = addTestFile(root, 'unrelated.test.js');
    const result = runRunner(root, file, marker);

    assert.strictEqual(result.status, 0, `expected unrelated suite to pass, got stderr=${result.stderr}`);
    assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'ran');
  } finally {
    cleanup();
  }
});

process.once('exit', cleanup);
run('run-all-markdownlint-preflight');
