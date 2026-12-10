'use strict';

// Issue #1841: a test file that leaves a temporary directory must fail when it
// is run directly, not only under tests/run-all.js. Each case writes a small
// fixture test file that loads the real harness and runs it as a child process.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');

const TINYTEST = path.join(__dirname, '_lib', 'tinytest.js');
const RUN_ALL = path.join(__dirname, 'run-all.js');

function fixtureSource(body) {
  return `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require(${JSON.stringify(TINYTEST)});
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
const { test, run } = require(${JSON.stringify(TINYTEST)});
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
const { test, run } = require(${JSON.stringify(TINYTEST)});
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
require(${JSON.stringify(TINYTEST)});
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

run('tinytest-tmpdir-leak');
