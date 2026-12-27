'use strict';

// The regenerate command turns the timing artifacts of one full CI run into the
// duration table. It must refuse anything that is not complete, passing,
// first-party evidence, and must leave the table alone when it refuses.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { regenerate, assertCiRun } = require('../scripts/ci/regenerate-test-durations');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ci', 'regenerate-test-durations.js');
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
    const result = spawnSync(process.execPath, [SCRIPT, '--run', '12345'], { encoding: 'utf8', env: { PATH: bare } });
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
    const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    assert.strictEqual(result.status, 2, args.join(' '));
    assert.match(result.stderr, /usage/i);
  }
});

run('regenerate-test-durations');
