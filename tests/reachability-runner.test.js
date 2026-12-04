'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WORK_PREFIX, createWorkBase, removeWorkBase, cleanupStale, registerSignalCleanup, assertOutOutsideRepo } = require('../benchmarks/reachability/lib/safety');
const { test, run, assert } = require('./_lib/tinytest');
const { parseArgs } = require('../benchmarks/reachability/lib/args');
const { orchestrate } = require('../benchmarks/reachability/lib/orchestrate');
const { verdictFor } = require('../benchmarks/reachability/lib/report');
const fx = require('./_lib/reachability-fixture');

const preflight = () => ({ homeDir: '/home/test', claudeBin: '/bin/claude' });
const hostOverrides = { prepareHome() {} };

const GOOD = {
  M7: 'Record the term in GLOSSARY.md and the decision in docs/adr.',
  M8: 'Add a changelog.d fragment.',
};

// Fake spawner: writes a canned Claude transcript; `failing(cell)` decides which cells answer wrongly.
function fakeSpawner(failing = () => false) {
  const calls = [];
  const spawner = async ({ cell, stdoutPath }) => {
    calls.push(cell);
    const answer = failing(cell) ? 'I do not know.' : GOOD[cell.task] || 'ok';
    fs.writeFileSync(stdoutPath, fx.claudeTranscript({ answer, cost: 0.5 }));
    return { code: 0, timedOut: false };
  };
  return { spawner, calls };
}

async function withRun(argv, spawnerFactory, fn, extraDeps = {}) {
  const root = fx.makeRepo();
  const out = `${root}-out`;
  const logs = [];
  try {
    const opts = { ...parseArgs([...argv, '--out', out]), root };
    const fake = spawnerFactory();
    const result = await orchestrate(opts, { spawner: fake.spawner, preflight, hostOverrides, log: (m) => logs.push(m), concurrency: 1, ...extraDeps });
    return await fn({ result, calls: fake.calls, out, logs, root });
  } finally { fx.rmrf(root); fx.rmrf(out); }
}

test('verdictFor: removable only when every task is correct at n', () => {
  const full = { M1: { n: 3, pass: 3, cells: 3 }, M2: { n: 3, pass: 3, cells: 3 } };
  assert.strictEqual(verdictFor(full, 3), 'removable');
  assert.strictEqual(verdictFor({ ...full, M2: { n: 3, pass: 2, cells: 3 } }, 3), 'keep');
  assert.strictEqual(verdictFor({ ...full, M2: { n: 2, pass: 2, cells: 2 } }, 3), 'keep');
  assert.strictEqual(verdictFor({}, 3), 'keep');
});

test('leave-one-out: baseline gate passes, failing arm is keep, others removable, hashes recorded', async () => {
  const failingId = 'agents-3';
  await withRun(['--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M7,M8', '--n', '2'],
    () => fakeSpawner((cell) => cell.arm === failingId && cell.task === 'M7'),
    ({ result, calls, out }) => {
      assert.strictEqual(result.exitCode, 0);
      const verdicts = Object.fromEntries(result.report.arms.map((a) => [a.id, a.verdict]));
      assert.deepStrictEqual(verdicts, { 'agents-1': 'removable', 'agents-2': 'removable', 'agents-3': 'keep' });
      assert.strictEqual(calls.length, (1 + 3) * 2 * 2);
      const json = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
      assert.strictEqual(json.host, 'claude');
      assert.strictEqual(json.model, 'haiku');
      const hashes = json.arms.find((a) => a.id === failingId).transcripts;
      assert.strictEqual(hashes.length, 4);
      assert.ok(hashes.every((h) => /^[0-9a-f]{64}$/.test(h.sha256)));
      const md = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
      assert.ok(md.includes('keep') && md.includes('removable') && md.includes('GLOSSARY.md'));
    });
});

test('calibration gate: baseline failure stops with a non-zero exit and names the drifted tasks', async () => {
  await withRun(['--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M7,M8', '--n', '1'],
    () => fakeSpawner((cell) => cell.task === 'M8'),
    ({ result, calls, logs }) => {
      assert.notStrictEqual(result.exitCode, 0);
      assert.deepStrictEqual(result.drifted, ['M8']);
      assert.ok(calls.every((c) => c.arm === 'baseline'), 'no leave-one-out arm may run after drift');
      assert.ok(logs.join('\n').includes('M8'));
    });
});

test('calibrate mode reports pass/fail on the baseline only', async () => {
  await withRun(['--mode', 'calibrate', '--tasks', 'M7,M8', '--n', '2'], () => fakeSpawner(), ({ result, calls }) => {
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(calls.length, 4);
    assert.strictEqual(result.report.baseline.verdict, 'pass');
  });
});

test('compare mode runs the baseline gate then the compare ref', async () => {
  const seen = [];
  await withRun(['--mode', 'compare', '--arm-compare', 'HEAD', '--tasks', 'M8', '--n', '1'],
    () => fakeSpawner((cell) => { seen.push(cell.arm); return false; }),
    ({ result }) => {
      assert.strictEqual(result.exitCode, 0);
      assert.deepStrictEqual(seen, ['baseline', 'compare']);
    });
});

test('dry-run prints cells and arm diffs and runs no model', async () => {
  await withRun(['--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M7,M8', '--n', '2', '--dry-run'],
    () => fakeSpawner(),
    ({ result, calls, logs, out }) => {
      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(calls.length, 0);
      assert.ok(!fs.existsSync(path.join(out, 'report.json')));
      const text = logs.join('\n');
      assert.ok(text.includes('cells: 16'), text);
      assert.ok(text.includes('agents-1') && text.includes('AGENTS.md'));
      assert.ok(text.includes('- Domain terms'));
      assert.strictEqual(result.plan.cells, 16);
    });
});

test('budget stop leaves unrun cells and marks the arm keep and incomplete', async () => {
  const root = fx.makeRepo();
  const out = `${root}-out`;
  try {
    const opts = { ...parseArgs(['--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M8', '--n', '1', '--budget-usd', '1', '--out', out]), root };
    const fake = fakeSpawner();
    const result = await orchestrate(opts, { spawner: fake.spawner, preflight, hostOverrides, log: () => {}, concurrency: 1 });
    assert.ok(fake.calls.length < 4);
    const incomplete = result.report.arms.filter((a) => a.incomplete);
    assert.ok(incomplete.length > 0);
    assert.ok(incomplete.every((a) => a.verdict === 'keep'));
  } finally { fx.rmrf(root); fx.rmrf(out); }
});

const CALIBRATE = ['--mode', 'calibrate', '--tasks', 'M7,M8', '--n', '1'];

test('spawn env holds only allowlisted keys: no SSH_AUTH_SOCK or CANARY_TOKEN reaches the child', async () => {
  const seen = [];
  const factory = () => ({
    calls: [],
    spawner: async ({ env, stdoutPath }) => { seen.push(env); fs.writeFileSync(stdoutPath, fx.claudeTranscript({ answer: 'ok' })); return { code: 0, timedOut: false }; },
  });
  const processEnv = { PATH: '/usr/bin', HOME: '/home/x', LANG: 'C', TERM: 'xterm', SSH_AUTH_SOCK: '/run/ssh.sock', CANARY_TOKEN: 'sk-canary-123' };
  await withRun(CALIBRATE, factory, () => {
    assert.ok(seen.length > 0);
    const allowed = new Set(['PATH', 'HOME', 'LANG', 'TERM', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']);
    for (const env of seen) assert.deepStrictEqual(Object.keys(env).filter((k) => !allowed.has(k)), []);
  }, { processEnv });
});

test('transcript and stderr are redacted: env secrets and credential-file token values become [REDACTED]', async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-cred-'));
  const credFile = path.join(dir, 'cred.json');
  fs.writeFileSync(credFile, JSON.stringify({ oauth: { accessToken: 'tok-abcdefghijklmnop', short: 'x' } }));
  const factory = () => ({
    calls: [],
    spawner: async ({ stdoutPath, stderrPath }) => {
      fs.writeFileSync(stdoutPath, fx.claudeTranscript({ answer: 'leak sk-canary-123 and tok-abcdefghijklmnop' }));
      fs.writeFileSync(stderrPath, 'stderr sk-canary-123');
      return { code: 0, timedOut: false };
    },
  });
  try {
    await withRun(CALIBRATE, factory, ({ out }) => {
      const cell = path.join(out, 'baseline', 'M8_r1');
      const transcript = fs.readFileSync(path.join(cell, 'transcript.jsonl'), 'utf8');
      assert.ok(!transcript.includes('sk-canary-123') && !transcript.includes('tok-abcdefghijklmnop'));
      assert.ok(transcript.includes('[REDACTED]'));
      assert.ok(!fs.readFileSync(path.join(cell, 'stderr.txt'), 'utf8').includes('sk-canary-123'));
    }, { processEnv: { CANARY_TOKEN: 'sk-canary-123' }, preflight: () => ({ homeDir: '/home/test', claudeBin: '/bin/claude', claudeCredentials: credFile }) });
  } finally { fx.rmrf(dir); }
});

test('work roots are private, outside --out, and removed afterwards', async () => {
  const seen = [];
  const factory = () => ({
    calls: [],
    spawner: async ({ cwd, stdoutPath }) => { seen.push(cwd); fs.writeFileSync(stdoutPath, fx.claudeTranscript({ answer: 'ok' })); return { code: 0, timedOut: false }; },
  });
  await withRun(CALIBRATE, factory, ({ out }) => {
    assert.ok(seen.length > 0);
    for (const cwd of seen) {
      assert.ok(path.basename(path.dirname(path.dirname(cwd))).startsWith(WORK_PREFIX), cwd);
      assert.ok(!cwd.startsWith(out));
      assert.ok(!fs.existsSync(cwd));
    }
    assert.ok(!fs.existsSync(path.join(out, '_work')));
  });
});

test('safety: private work base, stale cleanup keeps live pids, signal handlers are registered and removed', () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-safety-'));
  try {
    const base = createWorkBase(tmp);
    assert.strictEqual(fs.statSync(base).mode & 0o777, 0o700);
    const stale = path.join(tmp, `${WORK_PREFIX}2147483646-abc`);
    fs.mkdirSync(stale);
    const unrelated = path.join(tmp, 'other-dir');
    fs.mkdirSync(unrelated);
    assert.deepStrictEqual(cleanupStale(tmp), [stale]);
    assert.ok(fs.existsSync(base) && fs.existsSync(unrelated));
    const before = process.listenerCount('SIGINT');
    const unregister = registerSignalCleanup();
    assert.strictEqual(process.listenerCount('SIGINT'), before + 1);
    assert.strictEqual(process.listenerCount('SIGTERM') > 0, true);
    unregister();
    assert.strictEqual(process.listenerCount('SIGINT'), before);
    removeWorkBase(base);
    assert.ok(!fs.existsSync(base));
  } finally { fx.rmrf(tmp); }
});

test('claude credential copy is 0600', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-cc-'));
  try {
    const src = path.join(dir, 'src.json');
    fs.writeFileSync(src, '{}', { mode: 0o644 });
    fs.chmodSync(src, 0o644);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    require('../benchmarks/reachability/lib/hosts/claude').prepareHome(home, { claudeCredentials: src });
    assert.strictEqual(fs.statSync(path.join(home, '.claude', '.credentials.json')).mode & 0o777, 0o600);
  } finally { fx.rmrf(dir); }
});

test('--out inside a git worktree is refused unless allowed', () => {
  const root = fx.makeRepo();
  try {
    const inside = path.join(root, 'nested', 'out');
    assert.throws(() => assertOutOutsideRepo(inside), /allow-out-in-repo/);
    assert.doesNotThrow(() => assertOutOutsideRepo(inside, { allow: true }));
    assert.doesNotThrow(() => assertOutOutsideRepo(`${root}-sibling`));
  } finally { fx.rmrf(root); }
});

test('infrastructure failures (no result, timeout, spawn error) stop calibration with exit 1, not drift', async () => {
  const cases = {
    'no result': () => ({ stdout: '', exit: { code: 1, timedOut: false } }),
    timeout: () => ({ stdout: fx.claudeTranscript({ answer: 'ok' }), exit: { code: null, timedOut: true } }),
    'spawn error': () => ({ stdout: '', exit: { code: -1, timedOut: false, spawnError: true } }),
  };
  for (const [name, make] of Object.entries(cases)) {
    const factory = () => ({ calls: [], spawner: async ({ stdoutPath }) => { const r = make(); fs.writeFileSync(stdoutPath, r.stdout); return r.exit; } });
    await withRun(CALIBRATE, factory, ({ result, logs }) => {
      assert.strictEqual(result.exitCode, 1, name);
      assert.ok(logs.join('\n').includes('infrastructure failure'), name);
      assert.ok(!logs.join('\n').includes('drifted'), name);
    });
  }
});

test('budget exhaustion during calibration reports budget exhausted (exit 1), not drift', async () => {
  await withRun([...CALIBRATE, '--budget-usd', '0.4', '--tasks', 'M7,M8'], () => fakeSpawner(), ({ result, logs }) => {
    assert.strictEqual(result.exitCode, 1);
    assert.ok(logs.join('\n').includes('budget exhausted'));
  });
});

test('a throwing cell is recorded as failed instead of rejecting the run; infra cells are retried on resume', async () => {
  let n = 0;
  const factory = () => ({
    calls: [],
    spawner: async ({ stdoutPath }) => {
      n += 1;
      if (n === 1) throw new Error('boom');
      fs.writeFileSync(stdoutPath, fx.claudeTranscript({ answer: 'ok' }));
      return { code: 0, timedOut: false };
    },
  });
  await withRun(['--mode', 'calibrate', '--tasks', 'M8', '--n', '1'], factory, ({ result, out }) => {
    assert.strictEqual(result.exitCode, 1);
    const meta = JSON.parse(fs.readFileSync(path.join(out, 'baseline', 'M8_r1', 'meta.json'), 'utf8'));
    assert.strictEqual(meta.infraFailure, true);
    assert.ok(meta.error.includes('boom'));
  });
});

test('every planned leave-one-out arm must build before the first paid cell', async () => {
  const root = fx.makeRepo();
  const out = `${root}-out`;
  try {
    fx.put(root, 'AGENTS.md', fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8').replace('- Domain terms: `GLOSSARY.md`', '- Domain terms: `GLOSSARY.md`\n- Domain terms: `GLOSSARY.md`'));
    fx.git(root, 'commit', '-qam', 'duplicate line');
    const opts = { ...parseArgs(['--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M8', '--n', '1', '--out', out]), root };
    const fake = fakeSpawner();
    await assert.rejects(orchestrate(opts, { spawner: fake.spawner, preflight, hostOverrides, log: () => {}, concurrency: 1 }), /cannot be built/);
    assert.strictEqual(fake.calls.length, 0);
  } finally { fx.rmrf(root); fx.rmrf(out); }
});

test('manifest: resume with the same run works, a different model is refused', async () => {
  const root = fx.makeRepo();
  const out = `${root}-out`;
  try {
    const base = ['--mode', 'calibrate', '--tasks', 'M8', '--n', '1', '--out', out];
    const deps = { spawner: fakeSpawner().spawner, preflight, hostOverrides, log: () => {}, concurrency: 1 };
    await orchestrate({ ...parseArgs(base), root }, deps);
    assert.ok(fs.existsSync(path.join(out, 'manifest.json')));
    const again = await orchestrate({ ...parseArgs(base), root }, deps);
    assert.strictEqual(again.exitCode, 0);
    await assert.rejects(orchestrate({ ...parseArgs([...base, '--model', 'sonnet']), root }, deps), /different run/);
    await assert.rejects(orchestrate({ ...parseArgs(['--mode', 'calibrate', '--tasks', 'M7', '--n', '1', '--out', out]), root }, deps), /different run/);
  } finally { fx.rmrf(root); fx.rmrf(out); }
});

run('reachability-runner');
