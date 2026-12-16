'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'maintainer', 'test-value.js');
const TINYTEST_SRC = fs.readFileSync(path.join(__dirname, '_lib', 'tinytest.js'), 'utf8');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeRepoFile(root, relPath, content) {
  const fullPath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function createRepoFixture(files = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-test-value-fixture-'));
  git(tmp, ['init', '-b', 'main']);
  git(tmp, ['config', 'user.name', 'Test User']);
  git(tmp, ['config', 'user.email', 'test@example.com']);
  writeRepoFile(tmp, 'tests/_lib/tinytest.js', TINYTEST_SRC);
  for (const [relPath, content] of Object.entries(files)) {
    writeRepoFile(tmp, relPath, content);
  }
  git(tmp, ['add', '.']);
  git(tmp, ['commit', '-m', 'base commit']);
  return tmp;
}

function runCli(root, args) {
  return spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

function worktreeCount(root) {
  const out = git(root, ['worktree', 'list', '--porcelain']);
  return out.split('\n').filter((line) => line.startsWith('worktree ')).length;
}

test('prints usage on --help and exits 0', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('--base'), `expected --base in help: ${result.stdout}`);
  assert.ok(result.stdout.includes('--head'), `expected --head in help: ${result.stdout}`);
});

test('exits non-zero on missing --base or invalid refs without modifying worktrees', () => {
  const repo = createRepoFixture({ 'src/val.js': 'module.exports = 1;\n' });
  try {
    const missingBase = runCli(repo, []);
    assert.notStrictEqual(missingBase.status, 0);
    assert.strictEqual(missingBase.stdout, '');

    const badBase = runCli(repo, ['--base', 'no-such-ref']);
    assert.notStrictEqual(badBase.status, 0);
    assert.ok(badBase.stderr.includes('no-such-ref'), badBase.stderr);
    assert.strictEqual(badBase.stdout, '');

    const badHead = runCli(repo, ['--base', 'main', '--head', 'no-such-head']);
    assert.notStrictEqual(badHead.status, 0);
    assert.ok(badHead.stderr.includes('no-such-head'), badHead.stderr);
    assert.strictEqual(badHead.stdout, '');

    const flagRef = runCli(repo, ['--base', '--upload-pack=evil']);
    assert.notStrictEqual(flagRef.status, 0);
    assert.strictEqual(flagRef.stdout, '');
    assert.strictEqual(worktreeCount(repo), 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('returns empty output and exits 0 when diff has no test changes', () => {
  const repo = createRepoFixture({
    'src/val.js': 'module.exports = 1;\n',
    'tests/val.test.js': [
      "const { test, run, assert } = require('./_lib/tinytest');",
      "const val = require('../src/val');",
      "test('existing case', () => assert.strictEqual(val, 1));",
      "run('val');",
    ].join('\n'),
  });
  try {
    git(repo, ['checkout', '-b', 'feature']);
    writeRepoFile(repo, 'src/val.js', 'module.exports = 2;\n');
    git(repo, ['add', 'src/val.js']);
    git(repo, ['commit', '-m', 'change src only']);

    const result = runCli(repo, ['--base', 'main', '--head', 'feature']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '');
    assert.strictEqual(worktreeCount(repo), 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('reports fails on base, passes on base, no information on load failure, copies support files, and removes worktree', () => {
  const repo = createRepoFixture({
    'src/calc.js': 'module.exports = (x) => x + 1;\n',
    'tests/fixtures/expected.json': '{"old": 2}\n',
    'tests/existing.test.js': [
      "const { test, run, assert } = require('./_lib/tinytest');",
      "const calc = require('../src/calc');",
      "test('base case stays excluded', () => assert.strictEqual(calc(1), 2));",
      "run('existing');",
    ].join('\n'),
  });
  try {
    git(repo, ['checkout', '-b', 'feature']);
    writeRepoFile(repo, 'src/calc.js', 'module.exports = (x) => x * 10;\n');
    writeRepoFile(repo, 'tests/_lib/helper.js', 'module.exports = (n) => n + 1;\n');
    writeRepoFile(repo, 'tests/fixtures/expected.json', '{"old": 2, "next": 10}\n');
    writeRepoFile(repo, 'tests/existing.test.js', [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const { test, run, assert } = require('./_lib/tinytest');",
      "const calc = require('../src/calc');",
      "const helper = require('./_lib/helper');",
      "const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'expected.json'), 'utf8'));",
      "test('base case stays excluded', () => assert.strictEqual(calc(1), 10));",
      "test('added case passes on base via copied helper', () => assert.strictEqual(calc(1), helper(1)));",
      "test('added case fails on base against new behavior', () => assert.strictEqual(calc(1), fx.next));",
      "run('existing');",
    ].join('\n'));
    writeRepoFile(repo, 'tests/broken.test.js', [
      "const { test, run } = require('./_lib/tinytest');",
      "require('./_lib/missing-module');",
      "test('never reached', () => {});",
      "run('broken');",
    ].join('\n'));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add and modify tests']);

    const result = runCli(repo, ['--base', 'main', '--head', 'feature']);
    assert.strictEqual(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split('\n');
    assert.ok(!lines.some((l) => l.includes('base case stays excluded')), `unexpected base case in output:\n${result.stdout}`);
    assert.ok(
      lines.some((l) => l === 'passes on base\ttests/existing.test.js\tadded case passes on base via copied helper'),
      `missing passes on base line:\n${result.stdout}`,
    );
    assert.ok(
      lines.some((l) => l === 'fails on base\ttests/existing.test.js\tadded case fails on base against new behavior'),
      `missing fails on base line:\n${result.stdout}`,
    );
    assert.ok(
      lines.some((l) => l.startsWith('no information\ttests/broken.test.js\t')),
      `missing no information line:\n${result.stdout}`,
    );
    assert.strictEqual(worktreeCount(repo), 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('reports no information when a test file times out and leaves no worktree behind', () => {
  const { analyzeTestValue } = require(SCRIPT);
  const repo = createRepoFixture({ 'src/a.js': 'module.exports = 1;\n' });
  try {
    git(repo, ['checkout', '-b', 'feature']);
    writeRepoFile(repo, 'tests/hang.test.js', [
      "const { test, run } = require('./_lib/tinytest');",
      "test('hangs', () => new Promise(() => {}));",
      "run('hang');",
    ].join('\n'));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add hanging test']);

    const report = analyzeTestValue({ root: repo, baseRef: 'main', headRef: 'feature', timeoutMs: 250 });
    assert.strictEqual(report.entries.length, 1);
    assert.strictEqual(report.entries[0].status, 'no information');
    assert.strictEqual(report.entries[0].file, 'tests/hang.test.js');
    assert.strictEqual(worktreeCount(repo), 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('parseTinytestOutput parses ok, FAIL, and missing summary cleanly', () => {
  const { parseTinytestOutput } = require(SCRIPT);
  const complete = parseTinytestOutput({
    stdout: '  ok   - first case\n  ok   - second case\nsuite: 2/3 passed\n',
    stderr: '  FAIL - third case\n    expected 1 to equal 2\n',
    timedOut: false,
  });
  assert.strictEqual(complete.ok, true);
  assert.deepStrictEqual(complete.cases, [
    { name: 'first case', passed: true },
    { name: 'second case', passed: true },
    { name: 'third case', passed: false },
  ]);

  const incomplete = parseTinytestOutput({
    stdout: '  ok   - partial\n',
    stderr: 'Error: Cannot find module\n',
    timedOut: false,
  });
  assert.strictEqual(incomplete.ok, false);
});

run('test-value');
