'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const os = require('node:os');
const { makeTempDir } = require('./_lib/temp-dir');
const { createHookBatch, startGateServer } = require('./_lib/hookbatch');
const { hasContent, pollUntil, processGroupGone } = require('./_lib/poll-until');
const { isHookBatchSuite, splitHookBatchLane } = require('./_lib/batch-lane');

// --- hookreplay ---

// tests/_lib/hookreplay.js batches a suite's hook calls into one process (#1506).
// The batch must change only how many processes run: verdicts match direct
// runs, a failing case still names itself, and a body that changes state
// between two hook calls is never batched.

const LIB = path.join(__dirname, '_lib');

// Runs a throwaway suite in its own process and returns its output and the
// hookreplay statistics line.
function runSuite(source, env = {}) {
  const dir = makeTempDir('dhpk-hookreplay-');
  fs.writeFileSync(path.join(dir, '.env'), 'synthetic');
  fs.writeFileSync(path.join(dir, 'ordinary'), 'synthetic');
  const file = path.join(dir, 'suite.test.js');
  const header = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { run, assert } = require(" + JSON.stringify(path.join(LIB, 'tinytest')) + ');',
    "const { batchTest: test } = require(" + JSON.stringify(path.join(LIB, 'hookreplay')) + ');',
    "const { runHook } = require(" + JSON.stringify(path.join(LIB, 'hookharness')) + ');',
    `const DIR = ${JSON.stringify(dir)};`,
    "const guard = (command, extra = {}) => runHook('pre-bash-guard.sh', { cwd: DIR, payload: { tool_input: { command } }, ...extra });",
  ].join('\n');
  fs.writeFileSync(file, `${header}\n${source}\nrun('fixture');\n`);
  const result = spawnSync(process.execPath, [file], {
    encoding: 'utf8',
    env: { ...process.env, DHPK_HOOKREPLAY_STATS: '1', ...env },
  });
  const stats = /hookreplay: (\{.*\})/.exec(result.stderr);
  return { ...result, stats: stats ? JSON.parse(stats[1]) : null };
}

test('hookreplay batches table cases and keeps each verdict', () => {
  const result = runSuite(`
    test('blocks a protected read', () => assert.strictEqual(guard('cat .env').status, 2));
    test('allows an ordinary read', () => assert.strictEqual(guard('cat ordinary').status, 0));
  `);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /fixture: 2\/2 passed/);
  assert.deepStrictEqual(
    { batched: result.stats.batched, direct: result.stats.direct, batchedCalls: result.stats.batchedCalls },
    { batched: 2, direct: 0, batchedCalls: 2 }
  );
});

test('hookreplay names the failing case and still runs the others', () => {
  const result = runSuite(`
    test('good case', () => assert.strictEqual(guard('cat .env').status, 2));
    test('wrong expectation case', () => assert.strictEqual(guard('cat .env').status, 0));
    test('later good case', () => assert.strictEqual(guard('cat ordinary').status, 0));
  `);
  assert.notStrictEqual(result.status, 0, 'a wrong expectation must fail the suite');
  assert.match(result.stderr, /FAIL - wrong expectation case/);
  assert.match(result.stdout, /ok\s+- good case/);
  assert.match(result.stdout, /ok\s+- later good case/);
  assert.match(result.stdout, /fixture: 2\/3 passed/);
});

test('hookreplay does not batch a body that changes the filesystem between hook calls', () => {
  const result = runSuite(`
    test('writes a protected file after the first call', () => {
      const first = guard('cat late.env');
      fs.writeFileSync(path.join(DIR, '.env.late'), 'synthetic');
      assert.strictEqual(first.status, 0);
      assert.strictEqual(guard('cat .env.late').status, 2);
    });
  `);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(result.stats.direct, 1);
  assert.strictEqual(result.stats.batched, 0);
});

test('hookreplay does not batch a body that starts a subprocess or edits the environment', () => {
  const result = runSuite(`
    test('subprocess between calls', () => {
      assert.strictEqual(guard('cat ordinary').status, 0);
      require('node:child_process').spawnSync('true');
      assert.strictEqual(guard('cat .env').status, 2);
    });
    test('environment edit between calls', () => {
      process.env.DHPK_HOOKREPLAY_PROBE = '1';
      try {
        assert.strictEqual(guard('cat ordinary').status, 0);
      } finally {
        delete process.env.DHPK_HOOKREPLAY_PROBE;
      }
    });
  `);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(result.stats.direct, 2);
  assert.strictEqual(result.stats.batched, 0);
});

test('hookreplay runs a call the recording could not predict directly', () => {
  const result = runSuite(`
    test('second call depends on the first result', () => {
      const first = guard('cat .env');
      if (first.status === 2) assert.strictEqual(guard('cat ordinary').status, 0);
      else assert.fail('the recording placeholder must not decide the verdict');
    });
  `);
  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  assert.strictEqual(result.stats.batched, 1);
  assert.strictEqual(result.stats.fallbackCalls, 1);
});

test('the preloaded gate of a batch gives the answers of a new python3 process', () => {
  const calls = [
    ['pre-bash-guard.sh', 'cat .env'],
    ['pre-bash-guard.sh', 'cat ordinary'],
    ['pretool-git-gate.sh', 'git commit -m x'],
    ['pre-bash-dispatch.sh', 'cat .env'],
    ['pre-bash-dispatch.sh', 'git commit -m x'],
  ];
  const answers = (real) => {
    const result = runSuite(`
      const { mkBranchRepo } = require(${JSON.stringify(path.join(LIB, 'hookbypass'))});
      const { unguarded } = require(${JSON.stringify(path.join(LIB, 'hookreplay'))});
      const repo = unguarded(() => mkBranchRepo('main'));
      process.on('exit', () => fs.rmSync(repo, { recursive: true, force: true }));
      const calls = ${JSON.stringify(calls)};
      for (const [hook, command] of calls) test(hook + command, () => {
        const { status, stdout, stderr } = runHook(hook, { cwd: repo, payload: { tool_input: { command } }, env: { DHPK_BRANCH_SAFETY: 'block' } });
        assert.ok(status === 0 || status === 2);
        console.log('ANSWER ' + JSON.stringify([hook, command, status, stdout, stderr]));
      });
    `, { DHPK_BATCH_REAL_GATE: real });
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.strictEqual(result.stats.batched, calls.length);
    // The body also prints while the calls are recorded; only the last run has real answers.
    return result.stdout.split('\n').filter((line) => line.startsWith('ANSWER ')).slice(-calls.length).map((line) => JSON.parse(line.slice(7)));
  };
  const preloaded = answers('');
  assert.deepStrictEqual(preloaded.map((answer) => answer[2]), [2, 0, 2, 2, 2]);
  assert.deepStrictEqual(preloaded, answers('1'));
});

// A gate with one mode for each way to end. A hook reads each status but 0 as "blocked", so a
// status that the server invents could hide a gate that fails open.
const FAKE_GATE = `
import os, sys
def main():
    mode = sys.argv[2]
    print('out ' + mode)
    if mode == 'none': return None
    if mode == 'text': return 'a text'
    if mode == 'wide': return 258
    if mode == 'raise': raise ValueError('planted')
    if mode == 'endless':
        with open(os.path.join(os.path.dirname(sys.argv[0]), 'group'), 'w') as handle: handle.write(str(os.getpgrp()))
        os.read(os.pipe()[0], 1)
    return {'zero': 0, 'two': 2, 'true': True}[mode]
if __name__ == '__main__':
    sys.exit(main())
`;

function withFakeGate(fn) {
  const dir = makeTempDir('dhpk-fake-gate-');
  const gate = path.join(dir, 'command_gate.py');
  fs.writeFileSync(gate, FAKE_GATE);
  const server = startGateServer(dir, 1, gate);
  // The streams are files, as in a batch: the server cannot open the sockets of spawnSync.
  const call = (searchPath, mode, options = {}) => {
    const [out, err] = ['out', 'err'].map((name) => path.join(dir, name));
    const streams = [out, err].map((file) => fs.openSync(file, 'w'));
    const { status } = spawnSync('bash', ['-c', 'exec python3 -I -S "$@" < /dev/null', 'gate', gate, '--mode', mode], {
      env: { ...process.env, PATH: searchPath, DHPK_BATCH_REPLY: path.join(dir, '0.reply') }, stdio: ['ignore', ...streams], ...options,
    });
    streams.forEach((stream) => fs.closeSync(stream));
    return { status, stdout: fs.readFileSync(out, 'utf8'), stderr: fs.readFileSync(err, 'utf8') };
  };
  try {
    return fn({ dir, server, call });
  } finally {
    server.stop();
  }
}

// Runs `body` as the hook of a batch of one call with the fake gate; $GATE is its path.
function fakeBatch(dir, body, timeout) {
  const gate = path.join(dir, 'command_gate.py');
  fs.writeFileSync(gate, FAKE_GATE);
  const hook = path.join(dir, 'hook.sh');
  fs.writeFileSync(hook, `GATE='${gate}'\n${body}\n`);
  const batch = createHookBatch({ gate });
  return batch.result(batch.add({ hook, payload: '{}', timeout }));
}
const ENDLESS = 'python3 -I -S "$GATE" --mode endless';
const groupOf = (dir) => Number(fs.readFileSync(path.join(dir, 'group'), 'utf8'));

if (process.platform === 'linux' && process.env.DHPK_BATCH_REAL_GATE !== '1') {
  test('the preloaded gate ends with the status of a new python3 process for each kind of result', () => withFakeGate(({ dir, server, call }) => {
    for (const mode of ['zero', 'two', 'true', 'none', 'text', 'wide', 'raise']) {
      const [real, preloaded] = [process.env.PATH, server.path].map((searchPath) => {
        const { status, stdout, stderr } = call(searchPath, mode);
        return { status, stdout, lastError: stderr.trim().split('\n').pop() };
      });
      assert.deepStrictEqual(preloaded, real, mode);
    }
    assert.ok(!fs.existsSync(path.join(dir, 'broken')));
  }));

  test('a call that its time limit ends leaves no process of the gate server after the batch', async () => {
    const dir = makeTempDir('dhpk-fake-gate-');
    const { status } = await fakeBatch(dir, ENDLESS, 1000);
    assert.ok(status !== 0 && status !== 2, `status ${status}`);
    assert.ok(pollUntil(() => processGroupGone(groupOf(dir))));
  });

  test('a gate server ends when the test process that started it was killed', async () => {
    const dir = makeTempDir('dhpk-fake-gate-');
    const source = `const { createHookBatch } = require(${JSON.stringify(path.join(LIB, 'hookbatch'))});
      const batch = createHookBatch({ gate: process.argv[1] });
      batch.result(batch.add({ hook: process.argv[2], payload: '{}', timeout: 20000 }));`;
    const [gate, hook] = ['command_gate.py', 'hook.sh'].map((name) => path.join(dir, name));
    fs.writeFileSync(gate, FAKE_GATE);
    fs.writeFileSync(hook, `GATE='${gate}'\n${ENDLESS}\n`);
    const starter = spawn(process.execPath, ['-e', source, gate, hook], { stdio: 'ignore', detached: true, env: { ...process.env, TMPDIR: dir } });
    assert.ok(pollUntil(() => hasContent(path.join(dir, 'group'))));
    const ended = new Promise((resolve) => { starter.on('exit', resolve); });
    process.kill(-starter.pid, 'SIGKILL');
    await ended;
    assert.ok(pollUntil(() => processGroupGone(groupOf(dir))));
  });

  const FAULTS = [
    ['a call that cannot be taken over', 'env -i DHPK_BATCH_REPLY="$DHPK_BATCH_REPLY" "$(command -v python3)" -I -S "$GATE" --mode zero; exit 2', /KeyError/],
    ['a reply without a status', 'DHPK_BATCH_REPLY=/dev/null python3 -I -S "$GATE" --mode zero; exit 2', /no status/],
  ];
  for (const [name, body, message] of FAULTS) {
    test(`a fault of the gate server fails the batch and is not a verdict: ${name}`, async () => {
      await assert.rejects(fakeBatch(makeTempDir('dhpk-fake-gate-'), body, 10000), message);
    });
  }

  test('a call with its own programs in front of PATH keeps the loaded gate behind them', async () => {
    const dir = makeTempDir('dhpk-fake-gate-');
    const bin = path.join(dir, "own 'bin'");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'mkfifo'), '#!/bin/bash\necho own program\n', { mode: 0o755 });
    const hook = path.join(dir, 'hook.sh');
    fs.writeFileSync(hook, 'mkfifo\ncommand -v python3\n');
    const batch = createHookBatch();
    const { stdout } = await batch.result(batch.add({ hook, payload: '{}', env: { PATH: `${bin}:${process.env.PATH}` } }));
    assert.match(stdout, /^own program\n.*\/dhpk-hookbatch-[^/]+\/bin\/python3\n$/);
  });

  test('a hook gets the status of each of its gate calls', async () => {
    const body = 'for mode in two zero two zero two; do python3 -I -S "$GATE" --mode "$mode" >/dev/null; echo "$?"; done';
    assert.strictEqual((await fakeBatch(makeTempDir('dhpk-fake-gate-'), body, 10000)).stdout, '2\n0\n2\n0\n2\n');
  });
}

// --- batch lane ---

function withTmp(prefix, body) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return body(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function writeFile(root, relativePath, content) {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

test('isHookBatchSuite matches hookreplay require patterns', () => {
  withTmp('dhpk-batch-lane-match-', (root) => {
    const match = writeFile(root, 'hooked.test.js', "const { batchTest: test } = require('./_lib/hookreplay');\n");
    const singleQuote = writeFile(root, 'hooked-single.test.js', "require('./_lib/hookreplay');\n");
    const noMatch = writeFile(root, 'plain.test.js', "console.log('no hookreplay here');\n");
    assert.strictEqual(isHookBatchSuite(match), true);
    assert.strictEqual(isHookBatchSuite(singleQuote), true);
    assert.strictEqual(isHookBatchSuite(noMatch), false);
  });
});

test('isHookBatchSuite returns false for unreadable paths', () => {
  assert.strictEqual(isHookBatchSuite(path.join(os.tmpdir(), 'dhpk-batch-lane-missing.test.js')), false);
});

test('splitHookBatchLane preserves order and isolates hook suites', () => {
  withTmp('dhpk-batch-lane-split-', (root) => {
    const a = writeFile(root, 'a.test.js', 'alpha\n');
    const hook = writeFile(root, 'hook.test.js', "require('./_lib/hookreplay');\n");
    const b = writeFile(root, 'b.test.js', 'beta\n');
    const c = writeFile(root, 'c.test.js', 'gamma\n');
    const d = writeFile(root, 'd.test.js', 'delta\n');
    const e = writeFile(root, 'e.test.js', 'epsilon\n');
    const files = [a, hook, b, c, d, e];
    const { lane, pooled } = splitHookBatchLane(files, 4);
    assert.deepStrictEqual(lane, [hook]);
    assert.deepStrictEqual(pooled, [a, b, c, d, e]);
  });
});

test('splitHookBatchLane disables when workerCount is 1', () => {
  withTmp('dhpk-batch-lane-one-', (root) => {
    const hook = writeFile(root, 'hook.test.js', "require('./_lib/hookreplay');\n");
    const plain = writeFile(root, 'plain.test.js', 'plain\n');
    const files = [hook, plain];
    assert.deepStrictEqual(splitHookBatchLane(files, 1), { lane: [], pooled: files });
  });
});

test('splitHookBatchLane disables when too few pooled files remain', () => {
  withTmp('dhpk-batch-lane-short-pool-', (root) => {
    const hook = writeFile(root, 'hook.test.js', "require('./_lib/hookreplay');\n");
    const a = writeFile(root, 'a.test.js', 'a\n');
    const b = writeFile(root, 'b.test.js', 'b\n');
    const c = writeFile(root, 'c.test.js', 'c\n');
    const files = [hook, a, b, c];
    assert.deepStrictEqual(splitHookBatchLane(files, 4), { lane: [], pooled: files });
  });
});

test('run-all schedules hook-replay suites in a batch lane without changing worker job count', () => {
  withTmp('dhpk-batch-lane-integration-', (directory) => {
    const testsDir = path.join(directory, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'run-all.js'), path.join(testsDir, 'run-all.js'));
    fs.cpSync(path.join(__dirname, '..', 'scripts', 'lib'), path.join(directory, 'scripts', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(testsDir, '_lib'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '_lib', 'batch-lane.js'), path.join(testsDir, '_lib', 'batch-lane.js'));
    const tinytestPath = path.join(__dirname, '_lib', 'tinytest');
    const hookLike = [
      "'use strict';",
      '// Fake suite source includes require("./_lib/hookreplay") without running hooks',
      `const { test, run, assert } = require(${JSON.stringify(tinytestPath)});`,
      "test('hook-like fixture passes', () => { assert.strictEqual(1, 1); });",
      "run('hook-like');",
      '',
    ].join('\n');
    const plain = [
      "'use strict';",
      `const { test, run, assert } = require(${JSON.stringify(tinytestPath)});`,
      "test('plain fixture passes', () => { assert.strictEqual(1, 1); });",
      "run('plain');",
      '',
    ].join('\n');
    const files = [
      path.join(testsDir, 'hook-like.test.js'),
      path.join(testsDir, 'one.test.js'),
      path.join(testsDir, 'two.test.js'),
      path.join(testsDir, 'three.test.js'),
      path.join(testsDir, 'four.test.js'),
    ];
    fs.writeFileSync(files[0], hookLike);
    for (let index = 1; index < files.length; index += 1) {
      fs.writeFileSync(files[index], plain.replace('plain', `plain-${index}`));
    }
    const timingFile = path.join(directory, 'timing.json');
    const jobs = 4;
    const childEnv = { ...process.env, DHPK_TEST_TIMING_FILE: timingFile, DHPK_TEST_JOBS: String(jobs) };
    delete childEnv.DHPK_TEST_TIMING_CHILD;
    const result = spawnSync(process.execPath, [path.join(testsDir, 'run-all.js')], {
      cwd: directory,
      env: childEnv,
      encoding: 'utf8',
      timeout: 120000,
    });
    const output = result.stdout + '\n' + result.stderr;
    assert.strictEqual(result.error, undefined, output);
    assert.strictEqual(result.status, 0, output);
    assert.match(output, /# hook batch lane/);
    const report = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
    const expectedWorkers = Math.min(jobs, files.length);
    assert.strictEqual(report.jobs.length, expectedWorkers);
    report.jobs.forEach((job, index) => assert.strictEqual(job.worker_index, index));
    const seen = new Set(report.files.map((entry) => entry.file));
    assert.strictEqual(seen.size, files.length);
    for (const file of files) {
      assert.ok(seen.has(path.basename(file)), path.basename(file));
    }
  });
});

run('hookreplay');
