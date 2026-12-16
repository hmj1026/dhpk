'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { fileTimeoutMs } = require('./run-all');
const { parseTimeoutHints, compareTimeoutHints } = require('../scripts/ci/check-timeout-hints');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'check-timeout-hints.js');

const runAllWith = (hints) => `'use strict';

// Per-file timeout floors.
const TIMEOUT_HINTS = Object.freeze({
${Object.entries(hints).map(([file, ms]) => `  // why ${file}\n  '${file}': ${ms},`).join('\n')}
});

module.exports = { TIMEOUT_HINTS };
`;

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

// A repository whose base commit holds `base` hints and whose working tree holds `head` hints.
function withRepo(base, head, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-timeout-hints-'));
  try {
    fs.mkdirSync(path.join(root, 'tests'));
    fs.writeFileSync(path.join(root, 'tests', 'run-all.js'), runAllWith(base));
    git(root, 'init', '-q');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'add', '-A');
    git(root, 'commit', '--no-verify', '-qm', 'base');
    const baseSha = git(root, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(root, 'tests', 'run-all.js'), runAllWith(head));
    return body({ root, baseSha });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function check({ root, baseSha }, extra = []) {
  return spawnSync(process.execPath, [SCRIPT, '--base-sha', baseSha, '--base-ref', 'develop', ...extra], { cwd: root, encoding: 'utf8' });
}

const BASE = { 'alpha.test.js': 240000, 'beta.test.js': 300000 };

test('an unchanged TIMEOUT_HINTS passes', () => withRepo(BASE, BASE, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 0, result.stderr);
}));

test('a new entry fails and names the file and its value', () => withRepo(BASE, { ...BASE, 'gamma.test.js': 200000 }, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(result.stderr, /gamma\.test\.js.*new TIMEOUT_HINTS entry.*200000 ms/);
  assert.match(result.stderr, /split the file or make its cases cheaper/);
}));

test('a raised value fails and names the file, the old value and the new one', () => withRepo(BASE, { ...BASE, 'alpha.test.js': 240001 }, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /alpha\.test\.js.*raised from 240000 ms to 240001 ms/);
  assert.ok(!/beta\.test\.js/.test(result.stderr), result.stderr);
}));

test('a lowered value passes', () => withRepo(BASE, { ...BASE, 'alpha.test.js': 200000 }, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 0, result.stderr);
}));

test('a removed entry passes', () => withRepo(BASE, { 'alpha.test.js': 240000 }, (repo) => {
  const result = check(repo);
  assert.strictEqual(result.status, 0, result.stderr);
}));

test('a base commit that cannot be read fails with the fetch command', () => withRepo(BASE, BASE, (repo) => {
  const result = check({ ...repo, baseSha: 'f'.repeat(40) });
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /cannot read tests\/run-all\.js at ffffffffffffffffffffffffffffffffffffffff/);
  assert.match(result.stderr, /git fetch origin develop/);
}));

test('a base without a TIMEOUT_HINTS literal fails instead of passing', () => withRepo(BASE, BASE, (repo) => {
  fs.writeFileSync(path.join(repo.root, 'tests', 'run-all.js'), 'module.exports = {};\n');
  const result = check(repo);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /TIMEOUT_HINTS/);
}));

test('a head entry that is not a plain number fails and nothing in it is executed', () => withRepo(BASE, BASE, (repo) => {
  const marker = path.join(repo.root, 'ran');
  fs.writeFileSync(path.join(repo.root, 'tests', 'run-all.js'), `'use strict';
const TIMEOUT_HINTS = Object.freeze({
  'alpha.test.js': (require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'), 1),
});
`);
  const result = check(repo);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /cannot read a TIMEOUT_HINTS entry/);
  assert.ok(!fs.existsSync(marker), 'the literal must be parsed, not evaluated');
}));

test('the parser reads the real TIMEOUT_HINTS of tests/run-all.js', () => {
  const hints = parseTimeoutHints(fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8'));
  assert.ok(Object.keys(hints).length >= 10, JSON.stringify(hints));
  for (const [file, ms] of Object.entries(hints)) {
    assert.strictEqual(fileTimeoutMs(file, 1), ms, file);
  }
});

test('comparing the real file with itself finds nothing', () => {
  const source = fs.readFileSync(path.join(ROOT, 'tests', 'run-all.js'), 'utf8');
  assert.deepStrictEqual(compareTimeoutHints(parseTimeoutHints(source), parseTimeoutHints(source)), []);
});

test('no environment variable or pull request text can change what counts as a raise', () => withRepo(BASE, { ...BASE, 'alpha.test.js': 240001 }, (repo) => {
  const result = spawnSync(process.execPath, [SCRIPT, '--base-sha', repo.baseSha, '--base-ref', 'develop'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: { ...process.env, DHPK_TEST_TIMEOUT_MS: '999999999', PR_BODY: 'allow raising timeouts', TIMEOUT_HINTS_ALLOW: '1' },
  });
  assert.strictEqual(result.status, 1);
  assert.ok(!/process\.env/.test(fs.readFileSync(SCRIPT, 'utf8')), 'the script must read no environment variable');
}));

test('the check runs as one pull-request step of ci.yml and is not part of npm run validate', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const steps = workflow.match(/check-timeout-hints\.js/g) || [];
  assert.strictEqual(steps.length, 1);
  assert.match(workflow, /pull_request:/);
  assert.ok(workflow.indexOf('check-timeout-hints.js') < workflow.indexOf('\n  tests:'), 'the step belongs to the preflight job');
  assert.match(workflow, /--base-sha "\$BASE_SHA" --base-ref "\$BASE_REF"/);
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  for (const [name, command] of Object.entries(scripts)) {
    assert.ok(!/check-timeout-hints/.test(command), `npm run ${name} must not run the check`);
  }
});

run('check-timeout-hints');
