'use strict';

// CI installs the Claude CLI only on a shard that runs a suite which starts it.
// Run-all names those suites, and it must stop such a shard when the CLI is missing.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { makeTempDir } = require('./_lib/temp-dir');
const { FULL_SHARD_COUNT } = require('../scripts/lib/ci-plan');

const REPO = path.join(__dirname, '..');
const MARKER = 'the suite ran';

function fixture() {
  const root = fs.realpathSync(makeTempDir('dhpk-run-all-claude-cli-'));
  fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'));
  fs.cpSync(path.join(REPO, 'scripts', 'lib'), path.join(root, 'scripts', 'lib'), { recursive: true });
  for (const file of ['tests/run-all.js', 'tests/_lib/tinytest.js']) fs.copyFileSync(path.join(REPO, file), path.join(root, file));
  for (const name of ['frontmatter', 'unrelated']) {
    fs.writeFileSync(path.join(root, 'tests', `${name}.test.js`), [
      "const { test, run } = require('./_lib/tinytest');",
      `test('case', () => console.log(${JSON.stringify(MARKER)}));`,
      `run('${name}');`,
      '',
    ].join('\n'));
  }
  return root;
}

// `claude` is the exit status of a fake CLI, which comes first on PATH.
function runSuite(root, name, { claude, required = '1' }) {
  fs.writeFileSync(path.join(root, 'bin', 'claude'), `#!/bin/sh\nexit ${claude}\n`, { mode: 0o755 });
  return spawnSync(process.execPath, [path.join(root, 'tests', 'run-all.js'), path.join('tests', `${name}.test.js`)], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`, DHPK_TEST_JOBS: '1', DHPK_REQUIRE_CLAUDE_CLI: required },
  });
}

test('a required CLI that does not work stops the run before a suite that starts it', () => {
  const result = runSuite(fixture(), 'frontmatter', { claude: 127 });
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /run-all Claude CLI preflight: .*claude-code-cli-version\.txt/);
  assert.ok(!result.stdout.includes(MARKER), result.stdout);
});

test('the run goes on when the CLI works, when it is not required, and for other suites', () => {
  const root = fixture();
  for (const [name, options] of [
    ['frontmatter', { claude: 0 }],
    ['frontmatter', { claude: 127, required: '' }],
    ['unrelated', { claude: 127 }],
  ]) {
    const result = runSuite(root, name, options);
    assert.strictEqual(result.status, 0, `${name} ${JSON.stringify(options)}: ${result.stderr}`);
    assert.ok(result.stdout.includes(MARKER), result.stdout);
  }
});

// The preflight passes for this CLI, so only the guard of the suite itself can stop a silent skip.
test('frontmatter fails when a required CLI answers --version and then cannot run', () => {
  const bin = fs.realpathSync(makeTempDir('dhpk-frontmatter-claude-cli-'));
  for (const [required, status] of [['1', 1], ['', 0]]) {
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n[ "$1" = --version ] && /bin/rm "$0"\n', { mode: 0o755 });
    const result = spawnSync(process.execPath, [path.join(__dirname, 'frontmatter.test.js')], {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...process.env, PATH: bin, DHPK_REQUIRE_CLAUDE_CLI: required },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.strictEqual(result.status, status, output);
    assert.match(output, required ? /'claude plugin validate --strict' is required here/ : /skipping official strict validation: 'claude plugin validate --strict'/);
  }
});

test('--needs-claude-cli prints one output line for a shard, and some CI shards need the CLI', () => {
  const answers = Array.from({ length: FULL_SHARD_COUNT }, (_, index) => {
    const result = spawnSync(process.execPath, [
      path.join(__dirname, 'run-all.js'), '--needs-claude-cli', '--shard-index', String(index), '--shard-count', String(FULL_SHARD_COUNT),
    ], { cwd: REPO, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /^needed=(true|false)\n$/);
    return result.stdout.trim();
  });
  const needed = answers.filter((answer) => answer === 'needed=true').length;
  assert.ok(needed === 1 || needed === 2, `two suites start the CLI, but ${needed} shards need it`);
});

run('run-all-claude-cli-preflight');
