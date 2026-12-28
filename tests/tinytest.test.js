'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const { makeTempDir } = require('./_lib/temp-dir');
const { buildToolsOnlyDir } = require('./_lib/restricted-path');

// --- tinytest names ---

const ROOT = path.join(__dirname, '..');
const TINYTEST = path.join(ROOT, 'tests', '_lib', 'tinytest.js');

function runTinytestSnippet(call) {
  const source = [
    `const { test, run } = require(${JSON.stringify(TINYTEST)});`,
    "test('sentinel', () => console.log('SENTINEL_RAN'));",
    call,
  ].join('\n');
  return spawnSync(process.execPath, ['-e', source], { cwd: ROOT, encoding: 'utf8' });
}

for (const [label, call] of [
  ['missing', 'run()'],
  ['null', 'run(null)'],
  ['number', 'run(7)'],
  ['empty', "run('')"],
  ['whitespace-only', "run('   ')"],
]) {
  test(`tinytest.run rejects ${label} suite names before executing tests`, () => {
    const result = runTinytestSnippet(call);
    assert.doesNotMatch(result.stdout, /SENTINEL_RAN/, result.stdout || result.stderr);
    assert.notStrictEqual(result.status, 0, `invalid suite name unexpectedly succeeded:\n${result.stdout}${result.stderr}`);
  });
}

test('tinytest.run retains a named suite summary', () => {
  const result = runTinytestSnippet("run('named-suite')");
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /named-suite: 1\/1 passed/);
  assert.doesNotMatch(result.stdout, /undefined: 1\/1 passed/);
});

// --- tinytest git maintenance ---

// Issue #2435: a fixture commit must not leave background Git maintenance,
// which can write into the repository while the test removes it.

const GIT_MAINTENANCE_TINYTEST = path.join(__dirname, '_lib', 'tinytest.js');
const GIT_CONFIG_ENTRY = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/;

function withTempDir(check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-git-maintenance-'));
  try {
    check(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The Git configuration a test process has after it loaded the harness in the given environment.
function configUnderHarness(dir, extraEnv, ...gitArgs) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !GIT_CONFIG_ENTRY.test(key)));
  const script = `require(${JSON.stringify(GIT_MAINTENANCE_TINYTEST)});
const { spawnSync } = require('node:child_process');
const result = spawnSync('git', ${JSON.stringify(gitArgs)}, { encoding: 'utf8' });
process.stdout.write(JSON.stringify({ status: result.status, stdout: result.stdout.trim(), count: process.env.GIT_CONFIG_COUNT }));`;
  return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8' }));
}

test('a fixture commit starts no Git maintenance', () => withTempDir((dir) => {
  const root = path.join(dir, 'repo');
  const trace = path.join(dir, 'trace.jsonl');
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    env: { ...process.env, GIT_TRACE2_EVENT: trace },
  });
  fs.mkdirSync(root);
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'file'), 'x');
  git('add', 'file');
  git('commit', '-q', '--no-verify', '--no-gpg-sign', '-m', 'fixture');
  const children = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.event === 'child_start')
    .map((event) => event.argv.join(' '));
  assert.deepStrictEqual(children.filter((command) => /\b(maintenance|gc)\b/.test(command)), []);
}));

test('the harness keeps the Git configuration entries that the environment already has', () => withTempDir((dir) => {
  const existing = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'kept' };
  assert.strictEqual(configUnderHarness(dir, existing, 'config', 'user.name').stdout, 'kept');
  assert.strictEqual(configUnderHarness(dir, existing, 'config', 'maintenance.auto').stdout, 'false');
  assert.strictEqual(configUnderHarness(dir, {}, 'config', 'gc.auto').stdout, '0');
}));

test('the harness leaves an invalid count for Git to report', () => withTempDir((dir) => {
  const result = configUnderHarness(dir, { GIT_CONFIG_COUNT: 'many' }, 'config', 'maintenance.auto');
  assert.strictEqual(result.count, 'many');
  assert.notStrictEqual(result.status, 0);
}));

// --- tinytest tmpdir leak ---

// Issue #1841: a test file that leaves a temporary directory must fail when it
// is run directly, not only under tests/run-all.js. Each case writes a small
// fixture test file that loads the real harness and runs it as a child process.

const TMPDIR_LEAK_TINYTEST = path.join(__dirname, '_lib', 'tinytest.js');
const RUN_ALL = path.join(__dirname, 'run-all.js');

function fixtureSource(body) {
  return `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require(${JSON.stringify(TMPDIR_LEAK_TINYTEST)});
${body}
run('fixture');
`;
}

const LEAKING = fixtureSource(`
test('leaks a directory', () => {
  fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-fixture-'));
});`);

const FINALLY_CLEANUP = fixtureSource(`
test('cleans in finally', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-fixture-'));
  try {
    fs.writeFileSync(path.join(dir, 'f'), 'x');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});`);

const EXIT_CLEANUP = fixtureSource(`
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-fixture-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
test('cleans on exit', () => {
  fs.writeFileSync(path.join(dir, 'f'), 'x');
});`);

const FAILING_WITH_LEAK = fixtureSource(`
test('leaks then fails', () => {
  fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-fixture-'));
  assert.fail('boom');
});`);

const FAILING_CLEAN = fixtureSource(`
test('fails without leaking', () => {
  assert.fail('boom');
});`);

const CHILD_LEAK = fixtureSource(`
test('a child process inherits the private temp directory', () => {
  const { spawnSync } = require('node:child_process');
  const code = "require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'dhpk-child-'))";
  const result = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
});`);

function withScratch(fn) {
  const base = fs.realpathSync(os.tmpdir());
  const scratch = fs.mkdtempSync(path.join(base, 'dhpk-tinyleak-'));
  const ambient = path.join(scratch, 'ambient');
  fs.mkdirSync(ambient);
  try {
    return fn(scratch, ambient);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function baseEnv(ambient) {
  const env = { ...process.env, TMPDIR: ambient };
  delete env.DHPK_TEST_TMP_ROOT;
  return env;
}

function runDirect(source) {
  return withScratch((scratch, ambient) => {
    const file = path.join(scratch, 'fixture.test.js');
    fs.writeFileSync(file, source);
    const result = spawnSync(process.execPath, [file], { env: baseEnv(ambient), encoding: 'utf8' });
    return { ...result, left: fs.readdirSync(ambient), file };
  });
}

test('a direct run that leaves a directory exits non-zero with the leak line', () => {
  const result = runDirect(LEAKING);
  assert.notStrictEqual(result.status, 0);
  assert.ok(result.stderr.includes(`TMPDIR LEAK in ${result.file}: dhpk-fixture- x1`), result.stderr);
  assert.deepStrictEqual(result.left, [], 'the private directory is removed');
});

test('a direct run that cleans in finally exits 0 with no leak line', () => {
  const result = runDirect(FINALLY_CLEANUP);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(!result.stderr.includes('TMPDIR LEAK'), result.stderr);
  assert.deepStrictEqual(result.left, []);
});

test('a direct run that cleans in a process exit handler exits 0 with no leak line', () => {
  const result = runDirect(EXIT_CLEANUP);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(!result.stderr.includes('TMPDIR LEAK'), result.stderr);
  assert.deepStrictEqual(result.left, []);
});

test('a failing direct run still removes the private directory and keeps a failing status', () => {
  const clean = runDirect(FAILING_CLEAN);
  assert.notStrictEqual(clean.status, 0);
  assert.ok(!clean.stderr.includes('TMPDIR LEAK'), clean.stderr);
  assert.deepStrictEqual(clean.left, []);
  const leaky = runDirect(FAILING_WITH_LEAK);
  assert.notStrictEqual(leaky.status, 0);
  assert.ok(leaky.stderr.includes('TMPDIR LEAK in'), leaky.stderr);
  assert.deepStrictEqual(leaky.left, []);
});

test('a directory made by a child process of a direct run is reported', () => {
  const result = runDirect(CHILD_LEAK);
  assert.notStrictEqual(result.status, 0);
  assert.ok(result.stderr.includes('dhpk-child- x1'), result.stderr);
  assert.deepStrictEqual(result.left, []);
});

test('under tests/run-all.js the runner alone reports the leak, once', () => {
  withScratch((scratch, ambient) => {
    const file = path.join(scratch, 'fixture.test.js');
    fs.writeFileSync(file, LEAKING);
    const result = spawnSync(process.execPath, [RUN_ALL, file], { env: baseEnv(ambient), encoding: 'utf8' });
    assert.notStrictEqual(result.status, 0);
    const lines = result.stderr.split('\n').filter((line) => line.startsWith('TMPDIR LEAK in'));
    assert.strictEqual(lines.length, 1, result.stderr);
    assert.ok(lines[0].includes('dhpk-fixture- x1'), lines[0]);
  });
});

const LEAK_LINE = 'dhpk-fixture- x1';
const LEAK_CALL = "fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-fixture-'));";

function assertLeakReported(result) {
  assert.notStrictEqual(result.status, 0, result.stderr);
  assert.ok(result.stderr.includes('TMPDIR LEAK in'), result.stderr);
  assert.ok(result.stderr.includes(LEAK_LINE), result.stderr);
  assert.deepStrictEqual(result.left, [], 'the private directory is removed');
}

test('a leak followed by process.exit(0) inside a test is reported', () => {
  assertLeakReported(runDirect(fixtureSource(`
test('leaks then exits', () => { ${LEAK_CALL} process.exit(0); });`)));
});

test('a leak followed by process.exit(0) right after run() is reported', () => {
  const source = `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run } = require(${JSON.stringify(TMPDIR_LEAK_TINYTEST)});
test('leaks', () => { ${LEAK_CALL} });
run('fixture');
process.exit(0);
`;
  assertLeakReported(runDirect(source));
});

test('a clean file that calls process.exit(0) exits 0 with no leak line', () => {
  const result = runDirect(fixtureSource(`
test('clean', () => { process.exit(0); });`));
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(!result.stderr.includes('TMPDIR LEAK'), result.stderr);
  assert.deepStrictEqual(result.left, []);
});

test('an exit listener registered in run().then that cleans up passes', () => {
  const source = `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run } = require(${JSON.stringify(TMPDIR_LEAK_TINYTEST)});
let dir;
test('makes a dir', () => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-fixture-')); });
run('fixture').then(() => {
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
});
`;
  const result = runDirect(source);
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(!result.stderr.includes('TMPDIR LEAK'), result.stderr);
  assert.deepStrictEqual(result.left, []);
});

test('a leak followed by process.exit(3) keeps exit code 3 and prints the leak line', () => {
  const result = runDirect(fixtureSource(`
test('leaks then exits 3', () => { ${LEAK_CALL} process.exit(3); });`));
  assert.strictEqual(result.status, 3, result.stderr);
  assertLeakReported(result);
});

test('a file that never calls run() and leaks is reported', () => {
  const source = `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require(${JSON.stringify(TMPDIR_LEAK_TINYTEST)});
${LEAK_CALL}
`;
  assertLeakReported(runDirect(source));
});

test('an uncaught exception after a leak is reported with a non-zero exit', () => {
  assertLeakReported(runDirect(fixtureSource(`
test('leaks', () => { ${LEAK_CALL} });
setTimeout(() => { throw new Error('late'); }, 0);`)));
});

test('SIGTERM to a sleeping direct run leaves no private directory behind', () => {
  withScratch((scratch, ambient) => {
    const file = path.join(scratch, 'fixture.test.js');
    fs.writeFileSync(file, fixtureSource(`
test('sleeps', () => new Promise((resolve) => setTimeout(resolve, 30000)));`));
    const result = spawnSync(process.execPath, [file], {
      env: baseEnv(ambient), encoding: 'utf8', timeout: 2000, killSignal: 'SIGTERM',
    });
    assert.strictEqual(result.signal, 'SIGTERM', `status=${result.status} stderr=${result.stderr}`);
    assert.deepStrictEqual(fs.readdirSync(ambient), []);
  });
});

test('the harness leak rule agrees with the runner rule', () => {
  const runner = require('./run-all');
  const harness = require('./_lib/tinytest');
  for (const name of ['dhpk-ldb-aB3xYz', '.dhpk-lock-Q1w2E3', 'dhpk-fixed', 'plain']) {
    assert.strictEqual(harness.leakPrefix(name), runner.leakPrefix(name), name);
  }
  withScratch((scratch) => {
    for (const name of ['dhpk-a-111111', 'dhpk-a-222222', 'node-compile-cache', `claude-${process.getuid()}`, 'x']) {
      fs.mkdirSync(path.join(scratch, name));
    }
    assert.deepStrictEqual(harness.scanLeaks(scratch), runner.scanLeaks(scratch));
    assert.strictEqual(harness.formatLeakReport('f', { 'a-': 2 }), runner.formatLeakReport('f', { 'a-': 2 }));
  });
});

// --- repo scan ---

// The observer that keeps test-scan-roots.json complete, in a copy of the tree.

const LIB = path.join(__dirname, '_lib');

function observe(source, table = {}) {
  const root = fs.realpathSync(makeTempDir('dhpk-repo-scan-'));
  for (const dir of ['tests/_lib', 'docs/a', 'docs/b', 'scripts/hooks']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.copyFileSync(path.join(LIB, 'repo-scan.js'), path.join(root, 'tests/_lib/repo-scan.js'));
  fs.writeFileSync(path.join(root, 'tests/_lib/test-scan-roots.json'), JSON.stringify(table));
  fs.writeFileSync(path.join(root, 'tests/x.test.js'), `const fs = require('node:fs'); const { execFileSync, spawnSync } = require('node:child_process');\n${source}`);
  return spawnSync(process.execPath, ['--require', './tests/_lib/repo-scan.js', 'tests/x.test.js'], { cwd: root, encoding: 'utf8' });
}

test('a test that lists an undeclared directory fails and gets the entry to add', () => {
  const done = observe("fs.readdirSync('docs/a');");
  assert.strictEqual(done.status, 1);
  assert.match(done.stderr, /REPO SCAN in x\.test\.js: it lists docs\/a .*set "x\.test\.js": \["docs\/a"\] in tests\/_lib\/test-scan-roots\.json/);
  assert.match(observe("fs.readdirSync('docs/a'); fs.readdirSync('docs/b'); process.exit(0);").stderr, /set "x\.test\.js": \["docs"\]/);
});

test('a git listing counts by its paths, and one without paths is the whole repository', () => {
  assert.match(observe("spawnSync('git', ['ls-files', '-z', '--', 'docs']);").stderr, /\["docs"\]/);
  for (const args of ["['ls-files', '-z']", "['-C', process.cwd(), 'ls-files', '*.md']"]) {
    assert.match(observe(`spawnSync('git', ${args});`).stderr, /\["\."\]/, args);
  }
});

test('a declared directory, a temporary one and the names at the top are accepted', () => {
  for (const [source, table] of [
    ["fs.readdirSync('docs/a');", { 'x.test.js': ['docs'] }],
    ["fs.readdirSync('docs/a', { recursive: true });", { 'x.test.js': ['.'] }],
    ["fs.readdirSync(require('node:os').tmpdir()); fs.readdirSync('.');", {}],
  ]) {
    const done = observe(source, table);
    assert.strictEqual(done.status, 0, done.stderr);
  }
});

// --- restricted path ---

test('restricted-path rejects shell syntax and removes a partial tools directory after lookup failure', () => {
  const sentinel = path.join(os.tmpdir(), 'restricted-path-injection-' + process.pid);
  let toolsDir;
  const originalMkdtempSync = fs.mkdtempSync;
  fs.mkdtempSync = (...args) => {
    toolsDir = originalMkdtempSync(...args);
    return toolsDir;
  };
  try {
    assert.throws(
      () => buildToolsOnlyDir(['missing; touch ' + sentinel + ' #']),
      /invalid tool name/i,
    );
    assert.ok(!fs.existsSync(sentinel), 'tool name must not execute shell syntax');
    const injectionToolsDir = toolsDir;
    if (injectionToolsDir) {
      assert.ok(!fs.existsSync(injectionToolsDir), 'invalid tool names must not leave a partial directory');
    }
    toolsDir = undefined;
    assert.throws(
      () => buildToolsOnlyDir(['node', 'missing-' + process.pid + '-restricted-path']),
      /could not resolve required tool/i,
    );
    assert.ok(toolsDir, 'the helper should create a private tools directory before resolving names');
    assert.ok(!fs.existsSync(toolsDir), 'failed helper setup must remove its partial directory');
  } finally {
    fs.mkdtempSync = originalMkdtempSync;
    fs.rmSync(sentinel, { force: true });
    if (toolsDir) fs.rmSync(toolsDir, { recursive: true, force: true });
  }
});

run('tinytest');
