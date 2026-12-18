'use strict';

// Contract of scripts/lib/test-schedule.js: placement of test files into shards
// by measured cost, and the problems a duration table can have.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const schedule = require('../scripts/lib/test-schedule');

const { placeFiles, durationProblems, peerSlowRatio } = schedule;
const REASON = 'Issue #2106: fixture';
const allow = (...names) => Object.fromEntries(names.map((name) => [name, REASON]));
const HOOK_SOURCE = "require('./_lib/hookreplay');\n";

function withRoot(table, body, allowlist) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-test-schedule-'));
  try {
    fs.mkdirSync(path.join(root, 'tests', '_lib'), { recursive: true });
    if (table !== null) {
      const text = typeof table === 'string' ? table : JSON.stringify(table);
      fs.writeFileSync(path.join(root, 'tests', '_lib', 'test-durations.json'), text);
    }
    if (allowlist !== undefined) {
      const text = typeof allowlist === 'string' ? allowlist : JSON.stringify(allowlist);
      fs.writeFileSync(path.join(root, 'tests', '_lib', 'slow-test-allowlist.json'), text);
    }
    const add = (name, content = 'x\n') => {
      const file = path.join(root, 'tests', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return file;
    };
    return body(root, add);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const shardOf = (shards, file) => shards.findIndex((shard) => shard.includes(file));
const measured = (file, seconds) => ({ file, durationMs: seconds * 1000 });
const kinds = (problems) => problems.map((problem) => problem.kind).sort();

test('interface is exactly three functions', () => {
  assert.deepStrictEqual(Object.keys(schedule).sort(), ['durationProblems', 'peerSlowRatio', 'placeFiles']);
});

test('peerSlowRatio divides the measured sum of the peers by the sum the table records for them', () => {
  withRoot({ 'a.test.js': 10, 'b.test.js': 20 }, (root) => {
    const peers = [measured('a.test.js', 25), measured('b.test.js', 35)];
    assert.strictEqual(peerSlowRatio(peers, { root }), 2);
    assert.strictEqual(peerSlowRatio([measured('a.test.js', 10), measured('b.test.js', 20)], { root }), 1);
  });
});

test('peerSlowRatio ignores a peer without a table entry on both sides', () => {
  withRoot({ 'a.test.js': 10 }, (root) => {
    const peers = [measured('a.test.js', 15), measured('unlisted.test.js', 500)];
    assert.strictEqual(peerSlowRatio(peers, { root }), 1.5);
  });
});

test('peerSlowRatio is null with no peer, no peer in the table, or a measured value that is not a number', () => {
  withRoot({ 'a.test.js': 10 }, (root) => {
    assert.strictEqual(peerSlowRatio([], { root }), null);
    assert.strictEqual(peerSlowRatio([measured('unlisted.test.js', 50)], { root }), null);
    assert.strictEqual(peerSlowRatio([{ file: 'a.test.js', durationMs: 'slow' }], { root }), null);
  });
});

test('peerSlowRatio is null when the table is missing, not JSON, or holds a non-positive duration', () => {
  const peers = [measured('a.test.js', 50)];
  for (const table of [null, '{not json', { 'a.test.js': 0 }, { 'a.test.js': 'ten' }, ['a.test.js']]) {
    withRoot(table, (root) => assert.strictEqual(peerSlowRatio(peers, { root }), null, JSON.stringify(table)));
  }
});

test('placeFiles assigns every file to exactly one shard, deterministically', () => {
  withRoot({ 'a.test.js': 5 }, (root, add) => {
    const files = ['a', 'b', 'c', 'd', 'e'].map((name) => add(`${name}.test.js`));
    const first = placeFiles(files, 3, { root });
    assert.strictEqual(first.length, 3);
    assert.deepStrictEqual(first.flat().sort(), files.slice().sort());
    assert.deepStrictEqual(placeFiles(files, 3, { root }), first);
  });
});

test('placeFiles separates the two most expensive files by table duration', () => {
  withRoot({ 'big-a.test.js': 100, 'big-b.test.js': 100, 'small.test.js': 1 }, (root, add) => {
    const bigA = add('big-a.test.js');
    const bigB = add('big-b.test.js');
    const small = add('small.test.js');
    const shards = placeFiles([small, bigA, bigB], 2, { root });
    assert.notStrictEqual(shardOf(shards, bigA), shardOf(shards, bigB));
  });
});

test('placeFiles counts a hook-replay file four times its duration', () => {
  const table = { 'hook.test.js': 30, 'x.test.js': 100, 'y.test.js': 20, 'z.test.js': 20 };
  withRoot(table, (root, add) => {
    const hook = add('hook.test.js', HOOK_SOURCE);
    const [x, y, z] = ['x', 'y', 'z'].map((name) => add(`${name}.test.js`));
    const shards = placeFiles([hook, x, y, z], 2, { root });
    assert.strictEqual(shardOf(shards, x), shardOf(shards, y), 'hook weight 120 keeps its shard ahead of x at 100');
    assert.deepStrictEqual(shards[shardOf(shards, hook)].sort(), [hook, z].sort());
  });
});

test('placeFiles uses the same weight for a plain file of equal duration', () => {
  const table = { 'hook.test.js': 30, 'x.test.js': 100, 'y.test.js': 20, 'z.test.js': 20 };
  withRoot(table, (root, add) => {
    const plain = add('hook.test.js');
    const [x, y, z] = ['x', 'y', 'z'].map((name) => add(`${name}.test.js`));
    const shards = placeFiles([plain, x, y, z], 2, { root });
    assert.notStrictEqual(shardOf(shards, x), shardOf(shards, y));
  });
});

test('placeFiles falls back to file size for a file absent from the table', () => {
  withRoot({ 'listed.test.js': 1 }, (root, add) => {
    const large = add('large-a.test.js', 'x'.repeat(200 * 2048));
    const large2 = add('large-b.test.js', 'x'.repeat(200 * 2048));
    const listed = add('listed.test.js');
    const shards = placeFiles([listed, large, large2], 2, { root });
    assert.notStrictEqual(shardOf(shards, large), shardOf(shards, large2));
  });
});

test('placeFiles runs every file when the table is missing', () => {
  withRoot(null, (root, add) => {
    const files = ['a', 'b', 'c'].map((name) => add(`${name}.test.js`, 'x'.repeat(10 * 2048)));
    const shards = placeFiles(files, 2, { root });
    assert.deepStrictEqual(shards.flat().sort(), files.slice().sort());
  });
});

test('placeFiles runs every file when the table is malformed', () => {
  for (const table of ['{not json', '[]', '{"a.test.js": -3}', '{"a.test.js": "slow"}']) {
    withRoot(table, (root, add) => {
      const files = ['a', 'b', 'c'].map((name) => add(`${name}.test.js`, 'x'.repeat(10 * 2048)));
      const shards = placeFiles(files, 2, { root });
      assert.deepStrictEqual(shards.flat().sort(), files.slice().sort(), table);
    });
  }
});

test('placeFiles handles a path outside the tests directory with the size fallback', () => {
  withRoot({}, (root) => {
    const shards = placeFiles(['/nowhere/a.test.js', '/nowhere/b.test.js'], 2, { root });
    assert.deepStrictEqual(shards.flat().sort(), ['/nowhere/a.test.js', '/nowhere/b.test.js']);
  });
});

test('placeFiles rejects a shard count that is not a positive integer', () => {
  for (const count of [0, -1, 1.5, '4', undefined]) {
    assert.throws(() => placeFiles([], count), /shard count/i, String(count));
  }
});

test('durationProblems reports nothing for a consistent table', () => {
  withRoot({ 'a.test.js': 40, 'b.test.js': 2 }, (root, add) => {
    add('a.test.js'); add('b.test.js');
    assert.deepStrictEqual(durationProblems([measured('a.test.js', 45), measured('b.test.js', 9)], { root }), []);
  }, allow('a.test.js'));
});

test('durationProblems names the regenerate command in every problem', () => {
  withRoot({ 'gone.test.js': 5, 'drift.test.js': 40 }, (root, add) => {
    add('drift.test.js'); add('new.test.js');
    const problems = durationProblems([measured('drift.test.js', 95), measured('new.test.js', 31)], { root });
    assert.deepStrictEqual(kinds(problems), ['absent', 'drift', 'stale']);
    for (const problem of problems) {
      assert.match(problem.message, /node scripts\/ci\/regenerate-test-durations\.js --run <run-id>/);
    }
  }, allow('drift.test.js', 'new.test.js'));
});

test('durationProblems flags a file over 30 s that has no entry', () => {
  withRoot({}, (root, add) => {
    add('slow.test.js'); add('quick.test.js');
    const problems = durationProblems([measured('slow.test.js', 31), measured('quick.test.js', 9.9)], { root });
    assert.deepStrictEqual(kinds(problems), ['absent']);
    assert.match(problems[0].message, /slow\.test\.js/);
  }, allow('slow.test.js'));
});

test('durationProblems flags drift only over 30 s and beyond a factor of two', () => {
  withRoot({ 'a.test.js': 40, 'b.test.js': 40, 'c.test.js': 40, 'd.test.js': 10 }, (root, add) => {
    ['a', 'b', 'c', 'd'].forEach((name) => add(`${name}.test.js`));
    const problems = durationProblems([
      measured('a.test.js', 79), measured('b.test.js', 81), measured('c.test.js', 19), measured('d.test.js', 29),
    ], { root });
    assert.deepStrictEqual(problems.map((problem) => problem.kind), ['drift']);
    assert.match(problems[0].message, /b\.test\.js/);
  }, allow('a.test.js', 'b.test.js', 'c.test.js'));
});

test('durationProblems flags a slow file that is far below its entry', () => {
  withRoot({ 'a.test.js': 200 }, (root, add) => {
    add('a.test.js');
    assert.deepStrictEqual(kinds(durationProblems([measured('a.test.js', 31)], { root })), ['drift']);
  }, allow('a.test.js'));
});

test('durationProblems flags an entry whose test file no longer exists', () => {
  withRoot({ 'kept.test.js': 5, 'removed.test.js': 5, 'sub/removed.test.js': 5 }, (root, add) => {
    add('kept.test.js');
    const problems = durationProblems([], { root });
    assert.deepStrictEqual(problems.map((problem) => problem.kind), ['stale', 'stale']);
    assert.match(problems[0].message, /removed\.test\.js/);
    assert.match(problems[0].message, /delete that line from tests\/_lib\/test-durations\.json, or after a full CI run whose tests all passed, run: node scripts\/ci\/regenerate-test-durations\.js/);
  });
});

test('durationProblems reports a missing table once, with the regenerate command', () => {
  withRoot(null, (root, add) => {
    add('slow.test.js');
    const problems = durationProblems([measured('slow.test.js', 99)], { root });
    assert.deepStrictEqual(kinds(problems), ['missing']);
    assert.match(problems[0].message, /regenerate-test-durations/);
  });
});

test('durationProblems rejects a malformed table', () => {
  const cases = {
    'not json': '{oops',
    'array': '[1, 2]',
    'zero duration': '{"a.test.js": 0}',
    'negative duration': '{"a.test.js": -1}',
    'string duration': '{"a.test.js": "9"}',
    'non-finite duration': '{"a.test.js": 1e999}',
  };
  for (const [label, table] of Object.entries(cases)) {
    withRoot(table, (root, add) => {
      add('a.test.js');
      const problems = durationProblems([measured('a.test.js', 99)], { root });
      assert.deepStrictEqual(kinds(problems), ['invalid'], label);
      assert.match(problems[0].message, /regenerate-test-durations/, label);
    });
  }
});

const BUDGET_DOC = /docs\/maintainer\/ci-test-selection\.md/;
const ALLOWLIST_PATH = /tests\/_lib\/slow-test-allowlist\.json/;

test('durationProblems flags a new 12 s file that is absent from the table and not allowlisted', () => {
  withRoot({}, (root, add) => {
    add('new.test.js');
    const problems = durationProblems([measured('new.test.js', 12)], { root });
    assert.deepStrictEqual(kinds(problems), ['over-budget']);
    assert.match(problems[0].message, /new\.test\.js/);
    assert.match(problems[0].message, /12\.0 s/);
    assert.match(problems[0].message, /10 s/);
    assert.match(problems[0].message, BUDGET_DOC);
    assert.match(problems[0].message, ALLOWLIST_PATH);
    assert.match(problems[0].message, /in-process seam/);
  });
});

test('durationProblems accepts the same 12 s file once it is allowlisted', () => {
  withRoot({}, (root, add) => {
    add('new.test.js');
    assert.deepStrictEqual(durationProblems([measured('new.test.js', 12)], { root }), []);
  }, allow('new.test.js'));
});

test('durationProblems flags a 15 s table entry without an allowlist entry', () => {
  withRoot({ 'a.test.js': 15 }, (root, add) => {
    add('a.test.js');
    const problems = durationProblems([], { root });
    assert.deepStrictEqual(kinds(problems), ['over-budget']);
    assert.match(problems[0].message, BUDGET_DOC);
    assert.match(problems[0].message, ALLOWLIST_PATH);
  });
});

test('durationProblems treats a missing allowlist file as empty', () => {
  withRoot({ 'a.test.js': 10, 'b.test.js': 10.5 }, (root, add) => {
    add('a.test.js'); add('b.test.js');
    assert.deepStrictEqual(kinds(durationProblems([], { root })), ['over-budget']);
  });
});

test('durationProblems flags an allowlist entry whose table value is within the budget', () => {
  withRoot({ 'a.test.js': 5, 'b.test.js': 10 }, (root, add) => {
    add('a.test.js'); add('b.test.js');
    assert.deepStrictEqual(kinds(durationProblems([], { root })), ['allowlist-unneeded', 'allowlist-unneeded']);
  }, allow('a.test.js', 'b.test.js'));
});

test('durationProblems accepts an allowlisted existing file that has no table entry yet', () => {
  withRoot({}, (root, add) => {
    add('fresh.test.js');
    assert.deepStrictEqual(durationProblems([], { root }), []);
  }, allow('fresh.test.js'));
});

test('durationProblems flags an allowlist key whose test file does not exist', () => {
  withRoot({}, (root) => {
    const problems = durationProblems([], { root });
    assert.deepStrictEqual(kinds(problems), ['stale']);
    assert.match(problems[0].message, /gone\.test\.js/);
    assert.match(problems[0].message, ALLOWLIST_PATH);
  }, allow('gone.test.js'));
});

test('durationProblems reports a malformed allowlist as allowlist-invalid without throwing or an over-budget comparison', () => {
  const cases = {
    'not json': '{oops',
    'array': '[]',
    'null': 'null',
    'string': '"x"',
    'empty reason': '{"a.test.js": ""}',
    'whitespace reason': '{"a.test.js": "  "}',
    'non-string reason': '{"a.test.js": 5}',
    'parent key': '{"../x": "reason"}',
    'absolute key': '{"/etc/x": "reason"}',
    'backslash key': '{"sub\\\\a.test.js": "reason"}',
    'unnormalized key': '{"sub/../a.test.js": "reason"}',
    'dot key': '{"./a.test.js": "reason"}',
  };
  for (const [label, text] of Object.entries(cases)) {
    withRoot({ 'a.test.js': 15 }, (root, add) => {
      add('a.test.js');
      const problems = durationProblems([measured('new.test.js', 12)], { root });
      assert.deepStrictEqual(kinds(problems), ['allowlist-invalid'], label);
      assert.match(problems[0].message, ALLOWLIST_PATH, label);
    }, text);
  }
});

test('durationProblems does not treat __proto__ as an allowlisted or tabled file', () => {
  withRoot({}, (root, add) => {
    add('x.test.js');
    const problems = durationProblems([measured('__proto__', 12)], { root });
    assert.deepStrictEqual(kinds(problems), ['over-budget']);
  }, { 'x.test.js': REASON });
});

test('durationProblems reports an unreadable allowlist path with the error code', () => {
  withRoot({}, (root) => {
    fs.mkdirSync(path.join(root, 'tests', '_lib', 'slow-test-allowlist.json'));
    const problems = durationProblems([], { root });
    assert.deepStrictEqual(kinds(problems), ['allowlist-invalid']);
    assert.match(problems[0].message, /EISDIR/);
  });
});

run('test-schedule');
