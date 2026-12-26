'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { validateTestPatterns } = require('../scripts/ci/validate-test-patterns');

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

run('validate-test-patterns');
