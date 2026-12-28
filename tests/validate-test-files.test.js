'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { validateTestPatterns } = require('../scripts/ci/validate-test-patterns');
const { validateTestDurations } = require('../scripts/ci/validate-test-durations');
const { regenerate, assertCiRun } = require('../scripts/ci/regenerate-test-durations');

// --- validate test patterns ---

// Every fixture line is built from joined parts so this file has no hit of its own.
const ASSERT = ['as', 'sert'].join('');
const WAIT_ATOMICS = ['Atomics', '.wait(0)'].join('');
const WAIT_PY = ['time', '.sleep(1)'].join('');
const WAIT_SH = ['sl', 'eep 5'].join('');
const WAIT_TIMER = ['set', 'Timeout(fn, 5)'].join('');
const WAIT_SPAWN_SLEEP = ['spawn', "Sync('sleep', ['1'])"].join('');
const WAIT_SPAWN_SLEEP_WS = ['spawn', 'Sync(  "/bin/sleep", ["2"])'].join('');
const WAIT_EXEC_SLEEP = ['execFile', "Sync('sleep', ['1'])"].join('');
const WAIT_EXEC_BIN_SLEEP = ['execFile', "Sync('/bin/sleep', ['2'])"].join('');
const WAIT_TIMER_VARIABLE = ['set', 'Timeout(fn, delay)'].join('');
const WAIT_SPAWN_NODE = ['spawn', "Sync('node', ['-e', 'sleep'])"].join('');
const WAIT_SPAWN_ASYNC = ['spawn', "('sleep', ['1'])"].join('');
const BOUND_CLOCK = `${ASSERT}(${['Date', '.now() - started'].join('')} < 5)`;
const BOUND_ELAPSED = `${ASSERT}(elapsed < 5)`;
const BOUND_LOWER = `${ASSERT}(elapsed >= 4000)`;
const BOUND_RUN_ID = `${ASSERT}.match(out, /regenerate-test-durations.js --run <run-id>/)`;
const READ_LIVE = ['read', 'FileSync(path.join(ROOT, "skills", "a.md"), "utf8")'].join('');
const READ_JSON = ['read', 'FileSync(path.join(ROOT, "a.json"), "utf8")'].join('');
const READ_TEMP = ['read', 'FileSync(path.join(dir, "a.md"), "utf8")'].join('');
const READ_FIXTURE = ['read', 'FileSync(path.join(ROOT, "tests", "fixtures", "a.md"), "utf8")'].join('');

// The lines that failed before: #344, #1135, #1820 and #2535.
const PAST_344 = ['timeout', 'Ms: 80,'].join('');
const PAST_1135 = ['DHPK_TEST_TIME', "OUT_MS: '100' }),"].join('');
const PAST_1820 = ['DHPK_CODEX_PROBE_TIME', "OUT_SECONDS: '1',"].join('');
const PAST_2535 = ['DHPK_CODEX_PROBE_TIME', "OUT_MS: '150',"].join('');

// The waits that read a file before its content was written: #2601.
const PAST_2601_NODE = ['while (!fs.exists', 'Sync(readyFile) && Date.now() < deadline) {'].join('');
const PAST_2601_SH = ["'while [ ! ", '-f "$5" ]; do pause; done\','].join('');
const POLL_EXISTS = ['poll', 'Until(() => fs.existsSync(marker))'].join('');
const UNTIL_EXISTS = ['until [ ', '-e "$1" ]; do pause; done'].join('');
// Ordinary forms that the first version of the check missed.
const OTHER_EXISTENCE_WAITS = [
  ["while (!require('node:fs').exists", 'Sync(ready)) {}'],
  ['while (!require(\\"node:fs\\").exists', 'Sync(ready)) {}'],
  ['poll', "Until(() => require('node:fs').existsSync(ready))"],
  ['for (let i = 0; i < 9 && !fs.exists', 'Sync(file); i += 1) {}'],
  ['while test ! ', '-f "$1"; do pause; done'],
  ['while ! test ', '-f "$1"; do pause; done'],
  ['while ! [ ', '-f "$1" ]; do pause; done'],
  ['until test ', '-f "$1"; do pause; done'],
  ['until [[ ', '-e "$1" ]]; do pause; done'],
  // A wait that names path.dirname( but does not walk up (#2610).
  ['poll', "Until(() => fs.existsSync(path.join(path.dirname(out), 'ready')))"],
  ['while (!fs.exists', "Sync(path.join(path.dirname(out), 'ready'))) {}"],
  ['for (let i = first(); (tries(i) < 9 && !fs.exists', 'Sync(file)); i += 1) {}'],
].map((parts) => parts.join(''));

const entry = (kind, count, reason = 'specific reason, #2107') => ({ [kind]: { count, reason } });

// files: { "<path relative to tests/>": content }; allowlist: undefined (absent file), a raw string, or an object.
function withRoot(files, allowlist, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-patterns-'));
  try {
    fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(root, 'tests', rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    if (allowlist !== undefined) {
      const text = typeof allowlist === 'string' ? allowlist : JSON.stringify(allowlist);
      fs.writeFileSync(path.join(root, 'tests', '_lib', 'test-pattern-allowlist.json'), text);
    }
    return body(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Without an allowlist, each error states the count of one kind in one file.
const found = (root) => validateTestPatterns(root).map((error) => error.split(',')[0]);

test('each kind is detected once and counted per file', () => {
  const content = [WAIT_ATOMICS, BOUND_ELAPSED, READ_LIVE].join('\n');
  withRoot({ 'a.test.js': content }, undefined, (root) => {
    assert.deepStrictEqual(found(root), ['fixed-wait', 'wall-clock-bound', 'live-markdown-read']
      .map((kind) => `new ${kind} in a.test.js: 1 found`));
  });
});

test('every fixed-wait form counts, and a line matching two forms counts once', () => {
  const content = [
    WAIT_ATOMICS,
    WAIT_PY,
    WAIT_SH,
    WAIT_TIMER,
    WAIT_SPAWN_SLEEP,
    WAIT_SPAWN_SLEEP_WS,
    WAIT_EXEC_SLEEP,
    WAIT_EXEC_BIN_SLEEP,
    `${WAIT_ATOMICS}; ${WAIT_TIMER}`,
  ].join('\n');
  withRoot({ 'a.test.js': content }, undefined, (root) => {
    assert.deepStrictEqual(found(root), ['new fixed-wait in a.test.js: 9 found']);
  });
});

test('both wall-clock clock forms count', () => {
  withRoot({ 'a.test.js': [BOUND_CLOCK, BOUND_ELAPSED].join('\n') }, undefined, (root) => {
    assert.deepStrictEqual(found(root), ['new wall-clock-bound in a.test.js: 2 found']);
  });
});

test('near-miss lines do not count', () => {
  const content = [
    WAIT_TIMER_VARIABLE,
    WAIT_SPAWN_NODE,
    WAIT_SPAWN_ASYNC,
    BOUND_LOWER,
    BOUND_RUN_ID,
    READ_JSON,
    READ_TEMP,
    READ_FIXTURE,
    'elapsed < 5',
  ].join('\n');
  withRoot({ 'a.test.js': content }, undefined, (root) => {
    assert.deepStrictEqual(found(root), []);
  });
});

test('a clean tree and an empty tests directory pass', () => {
  withRoot({ 'a.test.js': '// nothing\n' }, {}, (root) => assert.deepStrictEqual(validateTestPatterns(root), []));
  withRoot({}, undefined, (root) => assert.deepStrictEqual(validateTestPatterns(root), []));
});

test('a count equal to the allowlist passes, including a nested test file', () => {
  const files = { 'a.test.js': WAIT_ATOMICS, 'sub/b.test.js': READ_LIVE };
  const allowlist = { 'a.test.js': entry('fixed-wait', 1), 'sub/b.test.js': entry('live-markdown-read', 1) };
  withRoot(files, allowlist, (root) => assert.deepStrictEqual(validateTestPatterns(root), []));
});

test('files under fixtures are not scanned, and _lib is not scanned for waits', () => {
  const files = { 'fixtures/a.test.js': [WAIT_ATOMICS, PAST_344].join('\n'), '_lib/b.test.js': WAIT_ATOMICS, 'c.test.js': '// clean\n' };
  withRoot(files, {}, (root) => assert.deepStrictEqual(validateTestPatterns(root), []));
});

test('a wait that only checks existence is rejected and names the helper', () => {
  for (const line of [PAST_2601_NODE, PAST_2601_SH, POLL_EXISTS, UNTIL_EXISTS, ...OTHER_EXISTENCE_WAITS]) {
    withRoot({ 'a.test.js': line }, {}, (root) => {
      const errors = validateTestPatterns(root);
      assert.strictEqual(errors.length, 1, line);
      assert.ok(errors[0].startsWith('new existence-wait in a.test.js: 1 found, 0 allowed'), errors[0]);
      assert.match(errors[0], /hasContent/);
    });
  }
});

test('a wait for content or for removal, and a single existence check, are allowed', () => {
  const content = [
    'while (!hasContent(ready) && Date.now() < deadline) {',
    'while [ ! -s "$5" ]; do pause; done',
    ['poll', 'Until(() => !fs.existsSync(lock))'].join(''),
    'while (fs.existsSync(lock)) {',
    'reached: () => fs.existsSync(started),',
    'while (!fs.existsSync(current)) current = path.dirname(current);',
    "for (const name of names) if (!fs.existsSync(name)) missing.push(name);",
    // An absence check in the body of a loop is not a wait (#2610).
    'for (let i = 0; i < 3; i += 1) assert.ok(!fs.existsSync(files[i]));',
    'for (const name of names) { drop(name); assert.ok(!fs.existsSync(name)); }',
    'while (files.length) assert.ok(!fs.existsSync(files.pop()));',
    'while [ -f "$lock" ]; do pause; done',
    'until [ ! -f "$lock" ]; do pause; done',
    ['poll', "Until(() => !require('node:fs').existsSync(lock))"].join(''),
  ].join('\n');
  withRoot({ 'a.test.js': content }, {}, (root) => assert.deepStrictEqual(validateTestPatterns(root), []));
});

test('each past short time limit is rejected, in a test file and in _lib', () => {
  for (const [file, line] of [['a.test.js', PAST_344], ['a.test.js', PAST_1135], ['a.test.js', PAST_1820], ['_lib/stub.js', PAST_2535]]) {
    withRoot({ [file]: line }, {}, (root) => {
      const errors = validateTestPatterns(root);
      assert.strictEqual(errors.length, 1, line);
      assert.ok(errors[0].startsWith(`new short-time-limit in ${file}: 1 found, 0 allowed`), errors[0]);
      assert.match(errors[0], /runUntilKilled/);
      assert.match(errors[0], /ANSWER_LIMIT_MS/);
    });
  }
});

test('every form of a short time limit counts', () => {
  const content = [
    ['timeout', 'Ms: 500,'],
    ['const PROBE_TIME', 'OUT_MS = 9_999;'],
    ['const limit = options.time', 'out ?? 500;'],
    ['const ms = options.timeout', 'Ms || 40;'],
    ['time', 'out_secs=2'],
    ['{ time', "out: '5s' }"],
    ['{ time', 'out: 5000 }'],
    ["['--time", "out', '2s']"],
    ["'--time", "out-ms', '1000',"],
    ['run_with_', 'timeout 5 sleeper'],
    ['const deadline = Date', '.now() + 2000;'],
  ].map((parts) => parts.join(''));
  withRoot({ 'a.test.js': content.join('\n') }, {}, (root) => {
    assert.deepStrictEqual(found(root), [`new short-time-limit in a.test.js: ${content.length} found`]);
  });
});

test('near misses of a short time limit do not count', () => {
  const content = [
    ['timeout', 'Ms: 10000,'],
    ['timeout', 'Ms: 0,'],
    ['timeout', 'Ms: 20 * 60,'],
    ['timeout', 'Ms: ANSWER_LIMIT_MS,'],
    ['{ time', 'out: 5 }'],
    ["'--time", "out', '30s'"],
    ['DHPK_X_TIME', "OUT_SECONDS: '30',"],
    ['run_with_', 'timeout 30 worker'],
    ['time', 'outCount: 3,'],
    ['const deadline = Date', '.now() + 30000;'],
    ['const deadline = Date', '.now() + 60 * 1000;'],
    [ASSERT, '.strictEqual(probe.time', 'out ?? 40);'],
  ].map((parts) => parts.join(''));
  withRoot({ 'a.test.js': content.join('\n') }, {}, (root) => {
    assert.deepStrictEqual(validateTestPatterns(root), []);
  });
});

test('an allowlist entry covers a _lib file, and a stale _lib key fails', () => {
  withRoot({ '_lib/stub.js': PAST_2535 }, { '_lib/stub.js': entry('short-time-limit', 1) }, (root) => {
    assert.deepStrictEqual(validateTestPatterns(root), []);
  });
  withRoot({}, { '_lib/gone.js': entry('short-time-limit', 1) }, (root) => {
    const errors = validateTestPatterns(root);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /stale allowlist entry _lib\/gone\.js/);
  });
});

test('a new hit above the allowlisted count fails with the kind, file and fix', () => {
  withRoot({ 'a.test.js': `${WAIT_ATOMICS}\n${WAIT_PY}` }, { 'a.test.js': entry('fixed-wait', 1) }, (root) => {
    const errors = validateTestPatterns(root);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /^new fixed-wait in a\.test\.js: 2 found, 1 allowed/);
    assert.match(errors[0], /completion signal/);
    assert.match(errors[0], /pollUntil in tests\/_lib\/poll-until\.js/);
  });
});

test('a new kind in an allowlisted file fails for each kind with its own fix', () => {
  const files = { 'a.test.js': [WAIT_ATOMICS, BOUND_ELAPSED, READ_LIVE].join('\n') };
  withRoot(files, {}, (root) => {
    const errors = validateTestPatterns(root);
    assert.strictEqual(errors.length, 3);
    assert.ok(errors.some((e) => /^new fixed-wait in a\.test\.js: 1 found, 0 allowed/.test(e)));
    assert.ok(errors.some((e) => /^new wall-clock-bound in a\.test\.js: 1 found, 0 allowed.*outcome, not elapsed time/.test(e)));
    assert.ok(errors.some((e) => /^new live-markdown-read in a\.test\.js: 1 found, 0 allowed.*testing-policy\.md/.test(e)));
  });
});

test('a count below the allowlist asks to lower it, or to delete the entry at zero', () => {
  withRoot({ 'a.test.js': WAIT_ATOMICS }, { 'a.test.js': entry('fixed-wait', 3) }, (root) => {
    const errors = validateTestPatterns(root);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /fixed-wait in a\.test\.js: 1 found, 3 allowed; lower the count to 1/);
  });
  withRoot({ 'a.test.js': '// clean\n' }, { 'a.test.js': entry('fixed-wait', 2) }, (root) => {
    const errors = validateTestPatterns(root);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /fixed-wait in a\.test\.js: 0 found, 2 allowed; delete the entry/);
  });
});

test('an allowlist key naming a missing test file is stale', () => {
  withRoot({ 'a.test.js': '// clean\n' }, { 'gone.test.js': entry('fixed-wait', 1) }, (root) => {
    const errors = validateTestPatterns(root);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /stale allowlist entry gone\.test\.js/);
  });
});

test('an empty or whitespace reason fails', () => {
  for (const reason of ['', '   ', 5]) {
    withRoot({ 'a.test.js': WAIT_ATOMICS }, { 'a.test.js': { 'fixed-wait': { count: 1, reason } } }, (root) => {
      const errors = validateTestPatterns(root);
      assert.strictEqual(errors.length, 1, String(reason));
      assert.match(errors[0], /a\.test\.js fixed-wait: allowlist reason must be a non-empty string/);
    });
  }
});

test('an unknown kind or a count that is not a positive integer fails', () => {
  withRoot({ 'a.test.js': WAIT_ATOMICS }, { 'a.test.js': entry('slow-test', 1) }, (root) => {
    assert.ok(validateTestPatterns(root).some((e) => /unknown kind "slow-test"/.test(e)));
  });
  for (const count of [0, -1, 1.5, '2', null]) {
    withRoot({ 'a.test.js': WAIT_ATOMICS }, { 'a.test.js': entry('fixed-wait', count) }, (root) => {
      assert.ok(validateTestPatterns(root).some((e) => /count must be a positive integer/.test(e)), String(count));
    });
  }
});

test('keys that are absolute, escaping, backslashed or not *.test.js fail before any file access', () => {
  const keys = ['/etc/passwd.test.js', '../a.test.js', 'sub/../a.test.js', 'sub\\a.test.js', 'C:/a.test.js', 'a.js'];
  for (const key of keys) {
    withRoot({ 'a.test.js': '// clean\n' }, { [key]: entry('fixed-wait', 1) }, (root) => {
      const errors = validateTestPatterns(root);
      assert.strictEqual(errors.length, 1, key);
      assert.match(errors[0], /^allowlist key /, key);
    });
  }
});

test('malformed JSON, a non-object top level and a non-object entry fail without a stack trace', () => {
  withRoot({ 'a.test.js': '// clean\n' }, '{oops', (root) => {
    const errors = validateTestPatterns(root);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /test-pattern-allowlist\.json is not valid JSON/);
  });
  for (const raw of ['[]', 'null', '"x"', '5']) {
    withRoot({ 'a.test.js': '// clean\n' }, raw, (root) => {
      const errors = validateTestPatterns(root);
      assert.strictEqual(errors.length, 1, raw);
      assert.match(errors[0], /must be a JSON object/, raw);
    });
  }
  withRoot({ 'a.test.js': '// clean\n' }, { 'a.test.js': 'text' }, (root) => {
    assert.ok(validateTestPatterns(root).some((e) => /entry for a\.test\.js must be an object/.test(e)));
  });
});

test('an absent allowlist makes every hit fail', () => {
  withRoot({ 'a.test.js': WAIT_ATOMICS, 'b.test.js': BOUND_ELAPSED }, undefined, (root) => {
    const errors = validateTestPatterns(root);
    assert.strictEqual(errors.length, 2);
    assert.ok(errors.every((e) => e.startsWith('new ')));
  });
});

test('a symlinked test file fails and is not read; a symlinked directory is not followed', () => {
  withRoot({ 'real.test.js': '// clean\n' }, {}, (root) => {
    const tests = path.join(root, 'tests');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'hit.test.js'), WAIT_ATOMICS);
    fs.symlinkSync(path.join(tests, 'real.test.js'), path.join(tests, 'linked.test.js'));
    fs.symlinkSync(outside, path.join(tests, 'dirlink'));
    const errors = validateTestPatterns(root);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /symlinked test file linked\.test\.js is run by tests\/run-all\.js but not scanned; replace it with the real file/);
  });
});

test('an unreadable test file fails and scanning continues', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;
  withRoot({ 'locked.test.js': WAIT_ATOMICS, 'b.test.js': BOUND_ELAPSED }, {}, (root) => {
    const locked = path.join(root, 'tests', 'locked.test.js');
    fs.chmodSync(locked, 0o000);
    try {
      const errors = validateTestPatterns(root);
      assert.ok(errors.some((e) => e === 'cannot read locked.test.js: EACCES'), errors.join('\n'));
      assert.ok(errors.some((e) => /^new wall-clock-bound in b\.test\.js/.test(e)), errors.join('\n'));
    } finally {
      fs.chmodSync(locked, 0o644);
    }
  });
});

test('the real repository tree matches the committed allowlist', () => {
  assert.deepStrictEqual(validateTestPatterns(), []);
});

// --- validate test durations ---

function withRootTestDurations(table, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-validate-durations-'));
  try {
    fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'a.test.js'), '// fixture\n');
    if (table !== null) fs.writeFileSync(path.join(root, 'tests', '_lib', 'test-durations.json'), table);
    return body(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a table that matches the test files passes', () => {
  withRootTestDurations('{"a.test.js": 1.5}', (root) => assert.deepStrictEqual(validateTestDurations(root), []));
});

test('a missing, malformed, non-positive or stale table fails with the regenerate command', () => {
  for (const table of [null, '{oops', '{"a.test.js": 0}', '{"a.test.js": 1, "gone.test.js": 2}']) {
    withRootTestDurations(table, (root) => {
      const errors = validateTestDurations(root);
      assert.strictEqual(errors.length, 1, String(table));
      assert.match(errors[0], /regenerate-test-durations\.js --run <run-id>/, String(table));
    });
  }
});

test('only discovered default tests need entries and local seconds suffice offline', () => {
  withRootTestDurations('{"a.test.js": 1}', (root) => {
    for (const dir of ['sub', '_lib', 'on-demand']) {
      const folder = path.join(root, 'tests', dir);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'b.test.js'), '');
    }
    const errors = validateTestDurations(root);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /sub\/b\.test\.js/);
    assert.match(errors[0], /positive locally measured duration in seconds/);
    assert.match(errors[0], /node scripts\/ci\/regenerate-test-durations\.js --run <run-id>/);
    fs.writeFileSync(path.join(root, 'tests', '_lib', 'test-durations.json'),
      '{"a.test.js": 1, "sub/b.test.js": 0.1}');
    assert.deepStrictEqual(validateTestDurations(root), []);
  });
});

test('every missing file is named', () => {
  withRootTestDurations('{}', (root) => {
    fs.writeFileSync(path.join(root, 'tests', 'b.test.js'), '');
    const errors = validateTestDurations(root);
    assert.strictEqual(errors.length, 2);
    for (const file of ['a.test.js', 'b.test.js']) {
      assert.ok(errors.some((error) => error.includes(file)));
    }
  });
});

// --- validate test hooks ---

// Smoke coverage for scripts/validate/test-hooks.sh — this script is itself a
// large hand-rolled test suite (runs the real lifecycle hooks against
// throwaway git repos), so we don't re-implement its assertions here. We
// verify: (1) bash -n syntax, and (2) a provably-no-op invocation: run it for
// real (it never touches the developer's working tree — every case builds
// its own mktemp repo) and confirm it reports the expected PASS/FAIL summary
// shape and exits 0 on the current, presumably-green, suite.

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'validate', 'test-hooks.sh');

test('bash -n syntax check passes', () => {
  const res = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
});

test('JSON output probes never write transient files into the plugin root', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(source, />\s*"\$PLUGIN_ROOT\/_jo\d+\.txt"/);
});

test('running the suite (throwaway repos only) exits successfully with a valid PASS summary', () => {
  const res = spawnSync('bash', [SCRIPT], { encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(res.status, 0, `suite exited ${res.status}:\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /^PASS: 全部通過（[1-9]\d* 個檢查）$/m, `no valid PASS summary found:\n${res.stdout}`);
  assert.ok(res.stdout.includes('=========================================='), 'missing section divider');
  assert.ok(/^== 1\. userpromptsubmit-skill-hint\.sh ==/m.test(res.stdout), 'missing expected first section header');
});

test('the suite leaves no throwaway repos in TMPDIR (#1322)', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-vth-scratch-'));
  try {
    const res = spawnSync('bash', [SCRIPT], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: scratch } });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.deepStrictEqual(fs.readdirSync(scratch), []);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

// --- regenerate test durations ---

// The regenerate command turns the timing artifacts of one full CI run into the
// duration table. It must refuse anything that is not complete, passing,
// first-party evidence, and must leave the table alone when it refuses.

const TEST_DURATIONS_SCRIPT = path.join(__dirname, '..', 'scripts', 'ci', 'regenerate-test-durations.js');
const RUN_ID = '4242';
const ATTEMPT = '1';
const CHECKOUT = '0123456789abcdef0123456789abcdef01234567';
const HEAD = '89abcdef0123456789abcdef0123456789abcdef';
const SHARDS = [['b.test.js', 'a.test.js'], ['nested/c.test.js']];
const DURATIONS = { 'a.test.js': 12345, 'b.test.js': 20, 'nested/c.test.js': 61949 };

function fileTiming(file, overrides = {}) {
  return {
    file, duration_ms: DURATIONS[file], status: 'PASS',
    assertions: { status: 'OBSERVED', total: 3, passed: 3, failed: 0, skipped: 0 }, ...overrides,
  };
}

function shardReport(index, files, overrides = {}) {
  const timings = files.map((file) => fileTiming(file, overrides[file]));
  return {
    schema: 'dhpk.test-timing.v1', generated_at: '2026-12-16T00:00:00.000Z', source_commit: CHECKOUT,
    ci: { run_id: RUN_ID, run_attempt: ATTEMPT, head_sha: HEAD },
    runner: { command: 'node tests/run-all.js', node: 'v26.0.0', platform: 'linux', jobs: 4, mode: 'parallel', shard_index: index, shard_count: SHARDS.length },
    duration_ms: 1000,
    totals: { files: files.length, failed: 0 },
    suites: {
      smoke: { status: 'OBSERVED', files: 0, assertions: { total: 0, passed: 0, failed: 0, skipped: 0 } },
      full_suite: { status: 'OBSERVED', files: files.length, assertions: { total: files.length * 3, passed: files.length * 3, failed: 0, skipped: 0 } },
    },
    files: timings,
    jobs: timings.map((timing, worker) => ({ worker_index: worker, duration_ms: 100, status: timing.status, files: [timing] })),
  };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function withRun(body, { plan = {}, shardOverrides = {}, skipShard = null, extraTests = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-regen-durations-'));
  try {
    const directory = path.join(root, 'artifacts');
    for (const file of [...SHARDS.flat(), ...extraTests]) {
      fs.mkdirSync(path.dirname(path.join(root, 'tests', file)), { recursive: true });
      fs.writeFileSync(path.join(root, 'tests', file), '// fixture\n');
    }
    writeJson(path.join(directory, `dhpk-ci-plan-${RUN_ID}-${ATTEMPT}`, 'ci-plan.json'), {
      mode: 'full', shardCount: SHARDS.length, testFiles: SHARDS.flat(),
      identities: { checkoutSha: CHECKOUT, headSha: HEAD }, ...plan,
    });
    SHARDS.forEach((files, index) => {
      if (index === skipShard) return;
      writeJson(
        path.join(directory, `dhpk-test-timing-${RUN_ID}-${ATTEMPT}-shard-${index}`, 'dhpk-test-timing.json'),
        shardReport(index, files, shardOverrides[index] || {}),
      );
    });
    return body({ root, directory });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('regenerate builds a sorted table of seconds from a complete passing run', () => {
  withRun(({ root, directory }) => {
    const table = regenerate([{ directory, runId: RUN_ID }], { root });
    assert.deepStrictEqual(Object.keys(table), ['a.test.js', 'b.test.js', 'nested/c.test.js']);
    assert.deepStrictEqual(table, { 'a.test.js': 12.3, 'b.test.js': 0.1, 'nested/c.test.js': 61.9 });
  });
});

test('regenerate accepts a run while the committed table is stale or missing', () => {
  withRun(({ root, directory }) => {
    fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', '_lib', 'test-durations.json'), '{"gone.test.js": 5}');
    assert.ok(regenerate([{ directory, runId: RUN_ID }], { root }));
  });
  withRun(({ root, directory }) => assert.ok(regenerate([{ directory, runId: RUN_ID }], { root })));
});

test('regenerate accepts a file that is close to its timeout today', () => {
  withRun(({ root, directory }) => {
    assert.strictEqual(regenerate([{ directory, runId: RUN_ID }], { root })['a.test.js'], 160);
  }, { shardOverrides: { 0: { 'a.test.js': { duration_ms: 160000 } } } });
});

test('regenerate rejects a run with a missing shard', () => {
  withRun(({ root, directory }) => {
    assert.throws(() => regenerate([{ directory, runId: RUN_ID }], { root }), /shard 1 timing artifact is missing/);
  }, { skipShard: 1 });
});

test('regenerate rejects a run in which a test file failed', () => {
  withRun(({ root, directory }) => {
    assert.throws(() => regenerate([{ directory, runId: RUN_ID }], { root }), /did not pass/);
  }, { shardOverrides: { 0: { 'a.test.js': { status: 'FAIL' } } } });
});

test('regenerate rejects a name that is not a discovered test', () => {
  withRun(({ root, directory }) => {
    fs.rmSync(path.join(root, 'tests', 'nested', 'c.test.js'));
    assert.throws(() => regenerate([{ directory, runId: RUN_ID }], { root }), /not discovered: nested\/c\.test\.js/);
  });
  withRun(({ root, directory }) => {
    assert.throws(() => regenerate([{ directory, runId: RUN_ID }], { root }), /unsafe test file path|not discovered/);
  }, { plan: { testFiles: ['../outside.test.js', ...SHARDS.flat()] } });
});

test('regenerate rejects a run that lacks a test file discovered in the tree', () => {
  withRun(({ root, directory }) => {
    assert.throws(
      () => regenerate([{ directory, runId: RUN_ID }], { root }),
      /missing from the run: newer-1\.test\.js, newer-2\.test\.js/,
    );
  }, { extraTests: ['newer-1.test.js', 'newer-2.test.js'] });
});

test('regenerate bounds the list of files it names', () => {
  const extraTests = Array.from({ length: 14 }, (_, index) => `n${String(index).padStart(2, '0')}.test.js`);
  withRun(({ root, directory }) => {
    assert.throws(
      () => regenerate([{ directory, runId: RUN_ID }], { root }),
      (error) => /n09\.test\.js/.test(error.message) && !/n10\.test\.js/.test(error.message) && /\+4 more/.test(error.message),
    );
  }, { extraTests });
});

test('regenerate rejects a plan that is not a full plan or has no identity', () => {
  withRun(({ root, directory }) => {
    assert.throws(() => regenerate([{ directory, runId: RUN_ID }], { root }), /full plan/);
  }, { plan: { mode: 'selected' } });
  withRun(({ root, directory }) => {
    assert.throws(() => regenerate([{ directory, runId: RUN_ID }], { root }), /identity/);
  }, { plan: { identities: null } });
});

test('regenerate rejects artifacts of another run id', () => {
  withRun(({ root, directory }) => {
    assert.throws(() => regenerate([{ directory, runId: '999' }], { root }), /run 999/);
  });
});

test('regenerate rejects a plan whose test files are not all reported', () => {
  withRun(({ root, directory }) => {
    assert.throws(() => regenerate([{ directory, runId: RUN_ID }], { root }), /no shard result: extra\.test\.js/);
  }, { plan: { testFiles: [...SHARDS.flat(), 'extra.test.js'] }, extraTests: ['extra.test.js'] });
});

test('assertCiRun accepts only a CI run of the repository head named by the plan', () => {
  const ok = { workflowName: 'CI', headSha: HEAD };
  assert.doesNotThrow(() => assertCiRun(ok, HEAD));
  assert.throws(() => assertCiRun({ ...ok, workflowName: 'Release' }, HEAD), /CI run/);
  assert.throws(() => assertCiRun({ ...ok, headSha: CHECKOUT }, HEAD), /head/);
  assert.throws(() => assertCiRun(null, HEAD), /CI run/);
});

test('the command exits non-zero and leaves the table unchanged when artifacts cannot be downloaded', () => {
  const table = path.join(__dirname, '_lib', 'test-durations.json');
  const digest = () => (fs.existsSync(table) ? crypto.createHash('sha256').update(fs.readFileSync(table)).digest('hex') : null);
  const before = digest();
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-regen-nogh-'));
  try {
    const result = spawnSync(process.execPath, [TEST_DURATIONS_SCRIPT, '--run', '12345'], { encoding: 'utf8', env: { PATH: bare } });
    assert.notStrictEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /regenerate-test-durations/);
    assert.strictEqual(digest(), before);
  } finally {
    fs.rmSync(bare, { recursive: true, force: true });
  }
});

test('regenerate gives each file its mean over several runs, and rejects them all when one is incomplete', () => {
  const slower = { shardOverrides: { 0: { 'a.test.js': { duration_ms: 14300 } } } };
  withRun(({ root, directory }) => {
    const runs = [{ directory, runId: RUN_ID }];
    withRun((other) => {
      const table = regenerate([...runs, { directory: other.directory, runId: RUN_ID }], { root });
      assert.deepStrictEqual(table, { 'a.test.js': 13.3, 'b.test.js': 0.1, 'nested/c.test.js': 61.9 });
    }, slower);
    withRun((other) => {
      assert.throws(() => regenerate([...runs, { directory: other.directory, runId: RUN_ID }], { root }), /shard 1 timing artifact is missing/);
    }, { skipShard: 1 });
  });
});

test('the command requires numeric --run values of different runs', () => {
  for (const args of [[], ['--run'], ['--run', 'abc'], ['--run', '1', '--extra'], ['--run', '1', '2', '3'], ['--run', '1', '--run', '1']]) {
    const result = spawnSync(process.execPath, [TEST_DURATIONS_SCRIPT, ...args], { encoding: 'utf8' });
    assert.strictEqual(result.status, 2, args.join(' '));
    assert.match(result.stderr, /usage/i);
  }
});

run('validate-test-files');
