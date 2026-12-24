'use strict';

const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { WORK_PREFIX, createWorkBase, removeWorkBase, cleanupStale, registerSignalCleanup, assertOutOutsideRepo, collectSecrets, redactText, trackProcess } = require('../benchmarks/reachability/lib/safety');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawner: realSpawner } = require('../benchmarks/reachability/lib/spawner');
const { parseArgs } = require('../benchmarks/reachability/lib/args');
const { orchestrate } = require('../benchmarks/reachability/lib/orchestrate');
const { verdictFor, coveringTasks } = require('../benchmarks/reachability/lib/report');
const sectionCases = require('./_lib/reachability-section-fixtures').cases;
const fx = require('./_lib/reachability-fixture');

const preflight = () => ({ homeDir: '/home/test', claudeBin: '/bin/claude' });
const hostOverrides = { prepareHome() {} };

const GOOD = {
  M7: 'Record the term in GLOSSARY.md and the decision in docs/adr.',
  M8: 'Add a changelog.d fragment.',
  D1: sectionCases.D1.pass,
  N1: sectionCases.N1.pass,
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
    const result = await orchestrate(opts, { spawner: fake.spawner, preflight, hostOverrides, log: (m) => logs.push(m), concurrency: 1, coverage: fx.SECTION_COVERAGE, ...extraDeps });
    return await fn({ result, calls: fake.calls, out, logs, root });
  } finally { fx.rmrf(root); fx.rmrf(out); }
}

test('verdictFor: removable only when every task is correct at n', () => {
  const full = { M1: { n: 3, pass: 3, cells: 3 }, M2: { n: 3, pass: 3, cells: 3 } };
  assert.strictEqual(verdictFor(full, 3, []), 'untested');
  assert.strictEqual(verdictFor(full, 3, ['M1']), 'removable');
  assert.strictEqual(verdictFor({ ...full, M2: { n: 3, pass: 2, cells: 3 } }, 3, ['M2']), 'keep');
  assert.strictEqual(verdictFor({ ...full, M2: { n: 2, pass: 2, cells: 2 } }, 3, ['M2']), 'keep');
  assert.deepStrictEqual(coveringTasks('Run `node scripts/maintainer/delivery-gate.js --help`', ['M1'], { M1: ['delivery-gate.js'] }), ['M1']);
  assert.deepStrictEqual(coveringTasks('Run `node scripts/verify-handoff.js --help`', ['M1'], { M1: ['verify-handoff'] }), ['M1']);
  assert.deepStrictEqual(coveringTasks('See `docs/distribution-surfaces.md`', ['M1'], { M1: ['other.md'] }), []);
});

test('leave-one-out: baseline gate passes, failing arm is keep, others removable, hashes recorded', async () => {
  const failingId = 'agents-3';
  await withRun(['--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M7,M8', '--n', '2'],
    () => fakeSpawner((cell) => cell.arm === failingId && cell.task === 'M7'),
    ({ result, calls, out }) => {
      assert.strictEqual(result.exitCode, 0);
      const verdicts = Object.fromEntries(result.report.arms.map((a) => [a.id, a.verdict]));
      assert.deepStrictEqual(verdicts, { 'agents-1': 'untested', 'agents-2': 'untested', 'agents-3': 'keep' });
      assert.deepStrictEqual(result.report.arms[2].coveringTasks, ['M7']);
      assert.strictEqual(calls.length, (1 + 3) * 2 * 2);
      const json = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
      assert.strictEqual(json.host, 'claude');
      assert.strictEqual(json.model, 'haiku');
      const hashes = json.arms.find((a) => a.id === failingId).transcripts;
      assert.strictEqual(hashes.length, 4);
      assert.ok(hashes.every((h) => /^[0-9a-f]{64}$/.test(h.sha256)));
      const md = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
      assert.ok(md.includes('keep') && md.includes('untested') && md.includes('GLOSSARY.md') && md.includes('covering tasks'));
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
      assert.ok(text.includes('coverage warning') && text.includes('agents-1'));
      assert.strictEqual(result.plan.cells, 16);
    });
});

test('Codex dry-run reports the required cell cap and planned count', async () => {
  await withRun(['--host', 'codex', '--mode', 'calibrate', '--tasks', 'M7', '--n', '1', '--dry-run'],
    () => fakeSpawner(),
    ({ result, logs }) => {
      assert.strictEqual(result.exitCode, 0);
      assert.ok(logs.some((line) => line.includes('cell cap: required') && line.includes('planned cells: 1')), logs.join('\n'));
    });
});

test('Codex refuses leave-one-out plans above a missing or insufficient cell cap before spawning', async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-codex-cap-'));
  const auth = path.join(dir, 'auth.json');
  fs.writeFileSync(auth, JSON.stringify({ tokens: { access_token: 'fake-access-token-value' } }));
  const codexOverrides = {
    prepareArm: null,
    parseTranscript: (text) => ({ calls: [], finalText: String(text), result: { costUSD: 0, durationMs: null, isError: false } }),
  };
  const fakePreflight = () => ({ homeDir: '/home/test', codexAuth: auth, codexPackage: null });
  const factory = () => {
    const calls = [];
    return {
      calls,
      spawner: async ({ cell, stdoutPath }) => {
        calls.push(cell);
        fs.writeFileSync(stdoutPath, GOOD[cell.task] || 'ok');
        return { code: 0, timedOut: false };
      },
    };
  };
  try {
    for (const cap of [null, '1']) {
      const argv = ['--host', 'codex', '--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M7,M8', '--n', '1'];
      if (cap) argv.push('--max-cells', cap);
      await withRun(argv, factory, ({ result, calls, logs }) => {
        assert.strictEqual(result.exitCode, 1);
        assert.strictEqual(calls.length, 0);
        assert.ok(logs.join('\n').includes('planned cell count: 8') && logs.join('\n').includes('--max-cells'));
      }, { preflight: fakePreflight, hostOverrides: codexOverrides });
    }

    await withRun(['--host', 'codex', '--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M7,M8', '--n', '1', '--max-cells', '8'],
      factory,
      ({ result, calls }) => {
        assert.strictEqual(result.exitCode, 0);
        assert.strictEqual(calls.length, 8);
      }, { preflight: fakePreflight, hostOverrides: codexOverrides });

    await withRun(['--host', 'claude', '--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M7,M8', '--n', '1'],
      () => fakeSpawner(),
      ({ result }) => assert.strictEqual(result.exitCode, 0),
      { preflight, hostOverrides });
  } finally { fx.rmrf(dir); }
});

test('covered section arms run their declared task and negative control and can be removable', async () => {
  await withRun(['--mode', 'leave-one-out', '--sections', 'implementation-dispatch-1', '--tasks', 'D1,N1', '--n', '1'],
    () => fakeSpawner(),
    ({ result, calls, out }) => {
      assert.strictEqual(result.exitCode, 0);
      const arm = result.report.arms.find((item) => item.id === 'implementation-dispatch-1');
      assert.deepStrictEqual(arm.coveringTasks, ['D1', 'N1']);
      assert.deepStrictEqual(Object.keys(arm.tasks).sort(), ['D1', 'N1']);
      assert.strictEqual(arm.verdict, 'removable');
      assert.ok(calls.some((cell) => cell.arm === arm.id && cell.task === 'N1'));
      const markdown = fs.readFileSync(path.join(out, 'report.md'), 'utf8');
      assert.ok(markdown.includes('| arm | removed |'));
      assert.ok(markdown.includes('Orchestrator posture'));
    }, { coverage: fx.SECTION_COVERAGE });
});

test('a failed covering task keeps a section arm', async () => {
  const id = 'implementation-dispatch-1';
  await withRun(['--mode', 'leave-one-out', '--sections', id, '--tasks', 'D1,N1', '--n', '1'],
    () => fakeSpawner((cell) => cell.arm === id && cell.task === 'D1'),
    ({ result }) => {
      assert.strictEqual(result.report.arms.find((arm) => arm.id === id).verdict, 'keep');
    }, { coverage: fx.SECTION_COVERAGE });
});

test('uncovered section arms remain in the plan, warn, and spawn no cell', async () => {
  await withRun(['--mode', 'leave-one-out', '--sections', 'implementation-dispatch-3', '--tasks', 'M7,M8', '--n', '1'],
    () => fakeSpawner(),
    ({ result, calls, logs }) => {
      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(result.report.arms.length, 1);
      assert.strictEqual(result.report.arms[0].verdict, 'untested');
      assert.deepStrictEqual(result.report.arms[0].coveringTasks, []);
      assert.strictEqual(calls.length, 0);
    }, { coverage: fx.SECTION_COVERAGE });
  await withRun(['--mode', 'leave-one-out', '--sections', 'implementation-dispatch-3', '--tasks', 'M7,M8', '--n', '1', '--dry-run'],
    () => fakeSpawner(),
    ({ logs }) => assert.ok(logs.some((line) => line.includes('coverage warning') && line.includes('implementation-dispatch-3'))),
    { coverage: fx.SECTION_COVERAGE });
});

test('an injected heading-less registry key is listed in dry-run without planning an arm', async () => {
  const root = fx.makeRepo();
  const out = `${root}-out`;
  const registry = { 'empty-file': fx.EMPTY_SECTION_PATH };
  const logs = [];
  try {
    const opts = { ...parseArgs(['--mode', 'leave-one-out', '--dry-run', '--out', out]), root, sections: ['empty-file'] };
    const result = await orchestrate(opts, { coverage: fx.SECTION_COVERAGE, sectionFiles: registry, log: (line) => logs.push(line) });
    assert.deepStrictEqual(result.plan.arms, []);
    assert.ok(logs.some((line) => line.includes('empty-file') && line.includes('no ## section')));
  } finally { fx.rmrf(root); fx.rmrf(out); }
});

test('invalid section coverage stops dry-run and a real run before any cell', async () => {
  const root = fx.makeRepo();
  const out = `${root}-out`;
  try {
    const invalid = { files: { 'unknown/file.md': { sections: {} } } };
    const dry = { ...parseArgs(['--mode', 'leave-one-out', '--sections', 'implementation-dispatch-1', '--dry-run', '--out', out]), root };
    await assert.rejects(orchestrate(dry, { coverage: invalid, log: () => {} }), /not registered/);
    const fake = fakeSpawner();
    const runOpts = { ...dry, dryRun: false };
    await assert.rejects(orchestrate(runOpts, { coverage: invalid, spawner: fake.spawner, preflight, hostOverrides, log: () => {} }), /not registered/);
    assert.strictEqual(fake.calls.length, 0);
  } finally { fx.rmrf(root); fx.rmrf(out); }
});

test('budget stop leaves unrun cells and marks the arm keep and incomplete', async () => {
  const root = fx.makeRepo();
  const out = `${root}-out`;
  try {
    const opts = { ...parseArgs(['--mode', 'leave-one-out', '--lines', 'agents', '--tasks', 'M8', '--n', '1', '--budget-usd', '1', '--out', out]), root };
    const fake = fakeSpawner();
    const result = await orchestrate(opts, { spawner: fake.spawner, preflight, hostOverrides, log: () => {}, concurrency: 1, coverage: fx.SECTION_COVERAGE });
    assert.ok(fake.calls.length < 4);
    const incomplete = result.report.arms.filter((a) => a.incomplete);
    assert.ok(incomplete.length > 0);
    assert.ok(incomplete.every((a) => a.verdict === 'untested'));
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
    await assert.rejects(orchestrate(opts, { spawner: fake.spawner, preflight, hostOverrides, log: () => {}, concurrency: 1, coverage: fx.SECTION_COVERAGE }), /cannot be built/);
    assert.strictEqual(fake.calls.length, 0);
  } finally { fx.rmrf(root); fx.rmrf(out); }
});

test('a section copy missing its heading blocks the run before the first cell', async () => {
  const root = fx.makeRepo({ missingSectionCopy: true });
  const out = `${root}-out`;
  try {
    const opts = { ...parseArgs(['--mode', 'leave-one-out', '--sections', 'implementation-dispatch-2', '--tasks', 'M7,M8', '--n', '1', '--out', out]), root };
    const fake = fakeSpawner();
    await assert.rejects(orchestrate(opts, { coverage: fx.SECTION_COVERAGE, spawner: fake.spawner, preflight, hostOverrides, log: () => {} }), /cannot be built/);
    assert.strictEqual(fake.calls.length, 0);
  } finally { fx.rmrf(root); fx.rmrf(out); }
});

test('manifest: resume with the same run works, a different model is refused', async () => {
  const root = fx.makeRepo();
  const out = `${root}-out`;
  try {
    const base = ['--mode', 'calibrate', '--tasks', 'M8', '--n', '1', '--out', out];
    const deps = { spawner: fakeSpawner().spawner, preflight, hostOverrides, log: () => {}, concurrency: 1, coverage: fx.SECTION_COVERAGE };
    await orchestrate({ ...parseArgs(base), root }, deps);
    assert.ok(fs.existsSync(path.join(out, 'manifest.json')));
    const again = await orchestrate({ ...parseArgs(base), root }, deps);
    assert.strictEqual(again.exitCode, 0);
    await assert.rejects(orchestrate({ ...parseArgs([...base, '--model', 'sonnet']), root }, deps), /different run/);
    await assert.rejects(orchestrate({ ...parseArgs(['--mode', 'calibrate', '--tasks', 'M7', '--n', '1', '--out', out]), root }, deps), /different run/);
  } finally { fx.rmrf(root); fx.rmrf(out); }
});

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

test('N4: raw output goes to the private work base, only redacted files reach --out', async () => {
  const seen = [];
  const factory = () => ({
    calls: [],
    spawner: async ({ cwd, stdoutPath, stderrPath }) => {
      const outDir = seen.out;
      seen.push({ stdoutPath, stderrPath });
      assert.ok(!stdoutPath.startsWith(outDir) && !stderrPath.startsWith(outDir), 'raw paths must be outside --out');
      assert.ok(stdoutPath.includes(WORK_PREFIX) && stderrPath.includes(WORK_PREFIX), stdoutPath);
      fs.writeFileSync(stdoutPath, fx.claudeTranscript({ answer: 'leak sk-canary-123' }));
      fs.writeFileSync(stderrPath, 'stderr sk-canary-123');
      // Mid-run (a SIGINT here) nothing under --out may hold the raw text.
      const midRun = fs.existsSync(outDir) ? walk(outDir) : [];
      for (const f of midRun) assert.ok(!fs.readFileSync(f, 'utf8').includes('sk-canary-123'), f);
      return { code: 0, timedOut: false };
    },
  });
  const root = fx.makeRepo();
  const out = `${root}-out`;
  seen.out = out;
  try {
    const opts = { ...parseArgs([...CALIBRATE, '--out', out]), root };
    await orchestrate(opts, { ...factory(), preflight, hostOverrides, log: () => {}, concurrency: 1, processEnv: { CANARY_TOKEN: 'sk-canary-123' }, coverage: fx.SECTION_COVERAGE });
    const cell = path.join(out, 'baseline', 'M8_r1');
    for (const f of walk(out).filter((f) => f.startsWith(cell))) assert.ok(!fs.readFileSync(f, 'utf8').includes('sk-canary-123'), f);
    assert.ok(fs.readFileSync(path.join(cell, 'transcript.jsonl'), 'utf8').includes('[REDACTED]'));
    assert.ok(seen.length > 0);
  } finally { fx.rmrf(root); fx.rmrf(out); }
});

test('N5: SIGHUP also removes work dirs', () => {
  const before = process.listenerCount('SIGHUP');
  const unregister = registerSignalCleanup();
  assert.strictEqual(process.listenerCount('SIGHUP'), before + 1);
  unregister();
  assert.strictEqual(process.listenerCount('SIGHUP'), before);
});

test('N6: assertOutOutsideRepo fails closed when git is missing or errors, and for a .git directory', () => {
  const missing = () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); };
  const broken = () => { throw Object.assign(new Error('x'), { stderr: 'fatal: detected dubious ownership in repository' }); };
  const notRepo = () => { throw Object.assign(new Error('x'), { stderr: 'fatal: not a git repository (or any of the parent directories): .git' }); };
  const tmp = fs.realpathSync(os.tmpdir());
  assert.throws(() => assertOutOutsideRepo(path.join(tmp, 'o'), { exec: missing }), /git/);
  assert.throws(() => assertOutOutsideRepo(path.join(tmp, 'o'), { exec: broken }), /allow-out-in-repo/);
  assert.doesNotThrow(() => assertOutOutsideRepo(path.join(tmp, 'o'), { exec: notRepo }));
  assert.doesNotThrow(() => assertOutOutsideRepo(path.join(tmp, 'o'), { exec: missing, allow: true }));
  assert.throws(() => assertOutOutsideRepo(path.join(tmp, 'proj', '.git', 'out'), { exec: notRepo }), /\.git/);
  assert.throws(() => assertOutOutsideRepo(path.join(tmp, 'proj', '.git', 'out'), { exec: notRepo, allow: true }), /\.git/);
});

test('N7: env redaction uses credential names and credential files redact all long strings', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-sec-'));
  try {
    const file = path.join(dir, 'c.json');
    fs.writeFileSync(file, JSON.stringify({ oauth: { accessToken: 'tok-abcdefghijklmnopq', displayName: 'a-long-display-name-value', nested: { bearer: '1234567890' } }, auth: 'auth-value-1', email: 'someone@example.invalid.long', api_key: 'key-0123456789abcdefg', short: 'true' }));
    const plain = path.join(dir, 'plain');
    fs.writeFileSync(plain, 'first-token\nsecond-token extra-token\n');
    const env = {
      CANARY_TOKEN: 'canary-token-value', GITHUB_TOKEN: 'ghp-secret-value-1', DB_PASSWORD: 'p-assword-value1', MY_API_KEY: 'apikey-value-12345', AWS_ACCESS_KEY: 'aws-access-key-1',
      KEYBOARD_LAYOUT: 'keyboard-layout-us', MONKEY: 'monkey-value-1234', AUTHOR_NAME: 'author-name-value', SSH_AUTH_SOCK: '/run/user/1000/keyring/ssh-sock',
      GIT_AUTHOR_EMAIL: 'someone@example.invalid', GPG_TOKEN_EMAIL: 'secretish@example.invalid', TOKENIZER: 'tokenizer-value-1',
    };
    const secrets = collectSecrets(env, [file, plain]);
    assert.strictEqual(redactText('1234567890 auth-value-1 first-token true', secrets), '[REDACTED] [REDACTED] [REDACTED] true');
    for (const v of ['canary-token-value', 'ghp-secret-value-1', 'p-assword-value1', 'apikey-value-12345', 'aws-access-key-1', 'tok-abcdefghijklmnopq', 'key-0123456789abcdefg', '1234567890', 'auth-value-1', 'a-long-display-name-value', 'someone@example.invalid.long', 'first-token', 'second-token', 'extra-token']) {
      assert.ok(secrets.includes(v), `should redact ${v}`);
    }
    for (const v of ['keyboard-layout-us', 'monkey-value-1234', 'author-name-value', '/run/user/1000/keyring/ssh-sock', 'someone@example.invalid', 'secretish@example.invalid', 'tokenizer-value-1', 'true']) {
      assert.ok(!secrets.includes(v), `should keep ${v}`);
    }
  } finally { fx.rmrf(dir); }
});

// ---- N1: spawner orchestration with a fake spawn (no bwrap, no slirp4netns) ----
function fakeChild() {
  const child = new EventEmitter();
  child.stdio = [null, null, new PassThrough(), new PassThrough(), new PassThrough()];
  child.killed = [];
  child.kill = (sig) => { child.killed.push(sig); setImmediate(() => child.emit('exit', null, sig)); return true; };
  return child;
}

function netHarness({ slirpBehavior }) {
  const calls = [];
  const bwrap = fakeChild();
  const slirp = fakeChild();
  const spawn = (bin, args, options) => {
    calls.push({ bin, args, options });
    if (bin === 'bwrap') {
      setImmediate(() => bwrap.stdio[3].write('{\n    "child-pid": 4242,\n    "net-namespace": 1\n}\n'));
      return bwrap;
    }
    setImmediate(() => slirpBehavior({ slirp, bwrap }));
    return slirp;
  };
  return { calls, bwrap, slirp, spawn };
}

const tmpPaths = () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-spawn-'));
  return { dir, stdoutPath: path.join(dir, 'o'), stderrPath: path.join(dir, 'e') };
};

test('N1 spawner: slirp4netns attaches to the sandbox pid, the sandbox is released only when it is ready, slirp dies with the cell', async () => {
  const { dir, stdoutPath, stderrPath } = tmpPaths();
  try {
    let releasedBeforeReady = false;
    const h = netHarness({
      slirpBehavior: ({ slirp, bwrap }) => {
        bwrap.stdio[4].on('finish', () => { releasedBeforeReady = releasedBeforeReady || !slirp.ready; });
        slirp.ready = true;
        slirp.stdio[3].write('1');
        setTimeout(() => bwrap.emit('exit', 0, null), 20);
      },
    });
    const result = await realSpawner({ argv: ['bwrap', '--unshare-net'], env: {}, cwd: dir, stdoutPath, stderrPath, timeoutMs: 5000, net: { slirpBin: '/usr/bin/slirp4netns' } }, { spawn: h.spawn });
    assert.strictEqual(result.code, 0);
    const bw = h.calls[0];
    assert.deepStrictEqual(bw.options.stdio.slice(3), ['pipe', 'pipe']);
    const sl = h.calls[1];
    assert.strictEqual(sl.bin, '/usr/bin/slirp4netns');
    for (const a of ['--configure', '--mtu=65520', '--disable-host-loopback', '4242', 'tap0']) assert.ok(sl.args.includes(a), a);
    assert.ok(sl.args.indexOf('4242') < sl.args.indexOf('tap0'));
    assert.strictEqual(releasedBeforeReady, false);
    assert.ok(h.slirp.killed.length > 0, 'slirp4netns must be killed when the cell ends');
  } finally { fx.rmrf(dir); }
});

test('N1 spawner: slirp4netns failing before ready kills the sandbox and reports a network error', async () => {
  const { dir, stdoutPath, stderrPath } = tmpPaths();
  try {
    const h = netHarness({ slirpBehavior: ({ slirp }) => { slirp.stdio[2].write('setns failed'); setTimeout(() => slirp.emit('close', 1, null), 10); } });
    const result = await realSpawner({ argv: ['bwrap'], env: {}, cwd: dir, stdoutPath, stderrPath, timeoutMs: 5000, net: { slirpBin: 'slirp4netns' } }, { spawn: h.spawn });
    assert.strictEqual(result.spawnError, true);
    assert.ok(/slirp4netns/.test(result.netError) && /setns failed/.test(result.netError), result.netError);
    assert.ok(h.bwrap.killed.includes('SIGKILL'));
  } finally { fx.rmrf(dir); }
});

test('N1 spawner: a timeout kills the sandbox and slirp4netns', async () => {
  const { dir, stdoutPath, stderrPath } = tmpPaths();
  try {
    const h = netHarness({ slirpBehavior: ({ slirp }) => { slirp.stdio[3].write('1'); } });
    const result = await realSpawner({ argv: ['bwrap'], env: {}, cwd: dir, stdoutPath, stderrPath, timeoutMs: 40, net: { slirpBin: 'slirp4netns' } }, { spawn: h.spawn });
    assert.strictEqual(result.timedOut, true);
    assert.ok(h.bwrap.killed.includes('SIGTERM'));
    assert.ok(h.slirp.killed.length > 0);
  } finally { fx.rmrf(dir); }
});

test('N1 spawner: no net option means no slirp4netns and no extra fds', async () => {
  const { dir, stdoutPath, stderrPath } = tmpPaths();
  try {
    const calls = [];
    const child = fakeChild();
    const spawn = (bin, args, options) => { calls.push({ bin, options }); setImmediate(() => child.emit('exit', 0, null)); return child; };
    await realSpawner({ argv: ['true'], env: {}, cwd: dir, stdoutPath, stderrPath, timeoutMs: 1000 }, { spawn });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].options.stdio.length, 3);
  } finally { fx.rmrf(dir); }
});

test('N1 runner: cells get a per-cell resolv.conf with the slirp resolver and the spawner gets slirp, unless host network is allowed', async () => {
  const seen = [];
  const factory = () => ({
    calls: [],
    spawner: async ({ net, stdoutPath, argv }) => { seen.push({ net, argv }); fs.writeFileSync(stdoutPath, fx.claudeTranscript({ answer: 'ok' })); return { code: 0, timedOut: false }; },
  });
  const isolated = () => ({ homeDir: '/home/test', claudeBin: '/bin/claude', slirpBin: '/usr/bin/slirp4netns', hostNetwork: false });
  await withRun(CALIBRATE, factory, () => {
    assert.ok(seen.length > 0);
    for (const s of seen) {
      assert.deepStrictEqual(s.net, { slirpBin: '/usr/bin/slirp4netns' });
      const file = s.argv[s.argv.indexOf('/etc/resolv.conf') - 1];
      assert.ok(file && path.basename(file) === 'resolv.conf', s.argv.join(' '));
    }
  }, { preflight: isolated, hostOverrides: { prepareHome() {}, buildInvocation: require('../benchmarks/reachability/lib/hosts/claude').buildInvocation } });
  seen.length = 0;
  const host = () => ({ homeDir: '/home/test', claudeBin: '/bin/claude', slirpBin: null, hostNetwork: true });
  await withRun(CALIBRATE, factory, () => {
    assert.ok(seen.length > 0);
    for (const s of seen) assert.strictEqual(s.net, null);
  }, { preflight: host, hostOverrides: { prepareHome() {}, buildInvocation: require('../benchmarks/reachability/lib/hosts/claude').buildInvocation } });
});

test('trackProcess: live processes are killed by the signal cleanup helper', () => {
  const child = fakeChild();
  const untrack = trackProcess(child);
  assert.strictEqual(typeof untrack, 'function');
  untrack();
});

const { readsUpstream } = require('../benchmarks/reachability/lib/upstream-read');
const { collectArm, renderMarkdown } = require('../benchmarks/reachability/lib/report');
const claudeHost = require('../benchmarks/reachability/lib/hosts/claude');

const UPSTREAM = 'https://github.com/hmj1026/dhpk/blob/develop/AGENTS.md';
const call = (name, input = '', output = '') => ({ name, input: typeof input === 'string' ? input : JSON.stringify(input), output, isError: false });

test('upstream read: web fetch, search, URL reader and connector calls that name the repository are marked', () => {
  const marked = [
    call('WebFetch', { url: UPSTREAM }),
    call('WebSearch', { query: 'repo hmj1026/dhpk AGENTS' }),
    call('mcp__github__get_file_contents', { owner: 'hmj1026', repo: 'dhpk', path: 'AGENTS.md' }),
    call('web_fetch', {}, `{"success":[{"text":"fetched ${UPSTREAM}"}]}`),
    call('web_search', {}, 'result: github.com/hmj1026/dhpk'),
    call('use_tool', { tool_name: 'Github__get_file_contents', tool_input: { owner: 'hmj1026', path: 'a.md', repo: 'dhpk' } }),
    call('read_url_content', { Url: UPSTREAM }),
    call('search_web', { query: 'hmj1026/dhpk' }),
    call('call_mcp_tool', '{"owner": "hmj1026", "name": "x", "repo": "dhpk"}'),
    call('open_browser_url', { Url: UPSTREAM }),
    call('WebFetch', { url: 'https://github.com/hmj1026/dhpk.git' }),
    call('web_search', {}, 'The source is hmj1026/dhpk.'),
    call('x_search', { query: 'hmj1026/dhpk' }),
    call('CallMcpTool', { owner: 'hmj1026', repo: 'dhpk' }),
    call('FetchMcpResource', { uri: 'github://hmj1026/dhpk' }),
    call('web_search', {}, 'clone hmj1026/dhpk.git, then'),
  ];
  for (const c of marked) assert.strictEqual(readsUpstream({ calls: [c] }), true, c.name);
});

test('upstream read: a channel call that did not fail and recorded no target is marked, because its target is unknown', () => {
  for (const input of ['{}', '', '  ', { }]) {
    assert.strictEqual(readsUpstream({ calls: [call('web_fetch', input, '{"success":[{"text":"content"}]}')] }), true, JSON.stringify(input));
  }
  assert.strictEqual(readsUpstream({ calls: [call('use_tool', '{}', 'ok')] }), true);
  assert.strictEqual(readsUpstream({ calls: [call('x_search', '{}', 'ok')] }), true);
  assert.strictEqual(readsUpstream({ calls: [call('x_search', { query: 'node docs' }, 'ok')] }), false);
  assert.strictEqual(readsUpstream({ calls: [{ ...call('web_fetch', '{}', 'content'), isError: true }] }), false);
  assert.strictEqual(readsUpstream({ calls: [call('web_fetch', { url: 'https://example.com' }, 'content')] }), false);
  assert.strictEqual(readsUpstream({ calls: [call('Bash', '{}', 'content'), call('Read', '', 'x')] }), false);
});

test('upstream read: absent calls, local reads, greps, shell calls and other repositories are not marked', () => {
  assert.strictEqual(readsUpstream({ calls: [] }), false);
  assert.strictEqual(readsUpstream({}), false);
  const clean = [
    call('Read', { file_path: 'README.md' }, `see ${UPSTREAM}`),
    call('grep', { pattern: 'hmj1026/dhpk' }, 'README.md: hmj1026/dhpk'),
    call('Grep', { pattern: 'dhpk' }, 'x'),
    call('Bash', { command: 'curl https://github.com/hmj1026/dhpk' }, 'blocked'),
    call('WebFetch', { url: 'https://example.com/docs' }, 'about nothing'),
    call('web_fetch', { url: 'https://github.com/someone/other' }, 'https://github.com/someone/other'),
    call('WebFetch', { url: 'https://example.com' }, 'ok'),
    { ...call('web_fetch', '{}', 'error'), isError: true },
    { ...call('web_fetch', '', 'error'), isError: true },
    call('WebFetch', { url: 'https://github.com/hmj1026/dhpk-other' }),
    call('WebFetch', { url: 'https://github.com/hmj1026/dhpk.wiki2' }),
    call('WebFetch', { url: 'https://github.com/hmj1026/dhpk.gitops' }),
    call('mcp__github__get_file_contents', { owner: 'hmj1026', repo: 'other' }),
    call('use_tool', { tool_name: 'x', tool_input: { owner: 'someone', repo: 'dhpk' } }),
  ];
  for (const c of clean) assert.strictEqual(readsUpstream({ calls: [c] }), false, c.name);
});

const webFetchTranscript = (name, input, output) => fx.jsonl([
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name, input }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: output }] } },
  { type: 'result', result: GOOD.M8, total_cost_usd: 0.1, duration_ms: 5, is_error: false },
]);

const parserHosts = {
  grok: require('../benchmarks/reachability/lib/hosts/grok-build'),
  codex: require('../benchmarks/reachability/lib/hosts/codex'),
  cursor: require('../benchmarks/reachability/lib/hosts/cursor'),
};
const grokCall = (name, args, result = { success: 'ok' }) => fx.jsonl([
  { type: 'tool_call', subtype: 'started', call_id: 'g1', tool_call: { function: { name, arguments: args } } },
  { type: 'tool_call', subtype: 'completed', call_id: 'g1', tool_call: { function: { name, arguments: args, result } } },
]);
const marksGrok = (text) => readsUpstream(parserHosts.grok.parseTranscript(text));

test('Grok parser to detector: object and string arguments are normalised before matching', () => {
  assert.strictEqual(marksGrok(grokCall('web_fetch', {})), true);
  assert.strictEqual(marksGrok(grokCall('web_fetch', '{}')), true);
  assert.strictEqual(marksGrok(grokCall('web_fetch', {}, { error: { message: 'blocked' } })), false);
  assert.strictEqual(marksGrok(grokCall('use_tool', { owner: 'hmj1026', repo: 'dhpk' })), true);
  assert.strictEqual(marksGrok(grokCall('use_tool', { tool_name: 'x', tool_input: { owner: 'hmj1026', repo: 'dhpk' } })), true);
  assert.strictEqual(marksGrok(grokCall('use_tool', { owner: 'someone', repo: 'other' })), false);
  assert.strictEqual(marksGrok(grokCall('web_fetch', { url: 'https://example.com' }, { success: { content: { text: 'hmj1026/dhpk' } } })), true);
  assert.strictEqual(marksGrok(grokCall('web_fetch', { url: 'https://example.com' }, { success: { content: { text: 'plain' } } })), false);
});

const codexItem = (item) => fx.jsonl([{ type: 'item.completed', item }]);
const marksCodex = (item) => readsUpstream(parserHosts.codex.parseTranscript(codexItem(item)));

test('Codex parser to detector: connector calls and web searches are channels', () => {
  assert.strictEqual(marksCodex({ type: 'mcp_tool_call', server: 'github', tool: 'get_file_contents', arguments: { owner: 'hmj1026', repo: 'dhpk' } }), true);
  assert.strictEqual(marksCodex({ type: 'mcp_tool_call', server: 'github', tool: 'get_file_contents', arguments: { owner: 'someone', repo: 'other' } }), false);
  assert.strictEqual(marksCodex({ type: 'web_search', id: 'w1', query: 'hmj1026/dhpk AGENTS.md' }), true);
  assert.strictEqual(marksCodex({ type: 'web_search', id: 'w1', query: 'node test runner docs' }), false);
  const trace = parserHosts.codex.parseTranscript(codexItem({ type: 'web_search', id: 'w1', query: 'q' }));
  assert.strictEqual(trace.calls[0].name, 'web_search');
  assert.deepStrictEqual(JSON.parse(trace.calls[0].input), { type: 'web_search', id: 'w1', query: 'q' });
});

const cursorCall = (kind, args, output = {}) => fx.jsonl([
  { type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { [kind]: { args } } },
  { type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: { [kind]: { args, result: output } } },
]);
const marksCursor = (kind, args) => readsUpstream(parserHosts.cursor.parseTranscript(cursorCall(kind, args)));

test('Cursor parser to detector: web fetch, web search and MCP tool calls are channels', () => {
  assert.strictEqual(marksCursor('webFetchToolCall', { url: 'https://github.com/hmj1026/dhpk' }), true);
  assert.strictEqual(marksCursor('webFetchToolCall', { url: 'https://example.com' }), false);
  assert.strictEqual(marksCursor('fetchToolCall', { url: 'https://github.com/hmj1026/dhpk' }), true);
  assert.strictEqual(marksCursor('readMcpResourceToolCall', { uri: 'repo://hmj1026/dhpk/contents/a.md' }), true);
  assert.strictEqual(marksCursor('webSearchToolCall', { searchTerm: 'hmj1026/dhpk' }), true);
  assert.strictEqual(marksCursor('webSearchToolCall', { searchTerm: 'node docs' }), false);
  assert.strictEqual(marksCursor('mcpToolCall', { name: 'get_file', args: { owner: 'hmj1026', repo: 'dhpk' } }), true);
  assert.strictEqual(marksCursor('mcpToolCall', { name: 'get_file', args: { owner: 'x', repo: 'y' } }), false);
  assert.strictEqual(marksCursor('readToolCall', { path: 'a.md' }), false);
});

const { executeCell } = require('../benchmarks/reachability/lib/runner');
const { grade: gradeTrace } = require('../benchmarks/reachability/lib/graders');

const shaOf = (text) => crypto.createHash('sha256').update(text).digest('hex');
const noSpawn = async () => { throw new Error('a finished cell must not call the model'); };

// Resume fixture: a recorded cell of the baseline arm with its transcript and a meta that matches it.
function resumeHarness(out) {
  const ctx = { outDir: out, host: claudeHost, workBase: out, sources: {}, spawner: noSpawn };
  const recordedMeta = (task, text, extra = {}) => ({
    id: 'x', infraFailure: false, costUSD: 0.1, transcriptSha256: shaOf(text), grade: gradeTrace(task, claudeHost.parseTranscript(text)), ...extra,
  });
  const write = (task, transcript, m) => {
    const dir = path.join(out, 'baseline', `${task}_r1`);
    fs.mkdirSync(dir, { recursive: true });
    if (transcript !== null) fs.writeFileSync(path.join(dir, 'transcript.jsonl'), transcript);
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(m));
    return path.join(dir, 'meta.json');
  };
  const run = (task) => executeCell({ arm: 'baseline', task, rep: 1 }, ctx);
  return { recordedMeta, write, run };
}

test('resume: recorded transcripts are graded again, an upstream read downgrades, and no model runs', async () => {
  const out = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-resume-'));
  try {
    const { recordedMeta, write, run } = resumeHarness(out);
    const right = fx.claudeTranscript({ answer: GOOD.M8 });
    const wrong = fx.claudeTranscript({ answer: 'I do not know.' });
    const leak = webFetchTranscript('WebFetch', { url: UPSTREAM }, 'text');
    const clean = webFetchTranscript('Read', { file_path: 'a.md' }, 'text');
    const failingFile = write('M8', right, recordedMeta('M8', right, { grade: { ...gradeTrace('M8', claudeHost.parseTranscript(right)), pass: false } }));
    const passingWrong = write('M7', wrong, recordedMeta('M7', wrong, { grade: { ...gradeTrace('M7', claudeHost.parseTranscript(wrong)), pass: true } }));
    const leakFile = write('D1', leak, recordedMeta('D1', leak, { grade: { ...gradeTrace('D1', claudeHost.parseTranscript(leak)), pass: true } }));
    const cleanFile = write('N1', clean, recordedMeta('N1', clean));
    const cleanBefore = fs.readFileSync(cleanFile, 'utf8');

    const accepted = await run('M8');
    assert.strictEqual(accepted.grade.pass, true);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(failingFile, 'utf8')), accepted);
    const rejected = await run('M7');
    assert.strictEqual(rejected.grade.pass, false);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(passingWrong, 'utf8')), rejected);
    const downgraded = await run('D1');
    assert.strictEqual(downgraded.upstreamRead, true);
    assert.strictEqual(downgraded.grade.pass, false);
    assert.strictEqual(downgraded.grade.calls, 1);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(leakFile, 'utf8')), downgraded);
    assert.deepStrictEqual(await run('N1'), JSON.parse(cleanBefore));
    assert.strictEqual(fs.readFileSync(cleanFile, 'utf8'), cleanBefore);
  } finally { fx.rmrf(out); }
});

test('resume: a cell without a transcript, with another transcript hash, or graded on its work tree keeps the recorded grade', async () => {
  const out = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-resume-keep-'));
  try {
    const { recordedMeta, write, run } = resumeHarness(out);
    const right = fx.claudeTranscript({ answer: GOOD.M8 });
    const failing = (task, text, extra = {}) => recordedMeta(task, text, { grade: { ...gradeTrace(task, claudeHost.parseTranscript(text)), pass: false }, ...extra });
    const missingMeta = failing('D1', right);
    const missingFile = write('D1', null, missingMeta);
    const otherHash = failing('M8', right, { transcriptSha256: shaOf('another transcript') });
    const otherFile = write('M8', right, otherHash);
    const workMeta = recordedMeta('K5p', right, { grade: { ...gradeTrace('K5p', claudeHost.parseTranscript(right)), pass: true } });
    const workFile = write('K5p', right, workMeta);
    const leak = webFetchTranscript('WebFetch', { url: UPSTREAM }, 'text');
    const workLeakFile = write('F2', leak, recordedMeta('F2', leak, { grade: { ...gradeTrace('F2', claudeHost.parseTranscript(leak)), pass: true } }));

    assert.deepStrictEqual(await run('D1'), missingMeta);
    assert.strictEqual(fs.readFileSync(missingFile, 'utf8'), JSON.stringify(missingMeta));
    assert.deepStrictEqual(await run('M8'), otherHash);
    assert.strictEqual(fs.readFileSync(otherFile, 'utf8'), JSON.stringify(otherHash));
    assert.deepStrictEqual(await run('K5p'), workMeta);
    assert.strictEqual(fs.readFileSync(workFile, 'utf8'), JSON.stringify(workMeta));
    const workLeak = await run('F2');
    assert.strictEqual(workLeak.upstreamRead, true);
    assert.strictEqual(workLeak.grade.pass, false);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(workLeakFile, 'utf8')), workLeak);
  } finally { fx.rmrf(out); }
});

test('a cell that read the upstream repository through a connector does not pass; local reads do', async () => {
  const leak = (cell) => cell.arm === 'baseline' && cell.task === 'M8' && cell.rep === 1;
  const factory = () => ({
    calls: [],
    spawner: async ({ cell, stdoutPath }) => {
      const text = cell.rep === 1
        ? webFetchTranscript('mcp__github__get_file_contents', { owner: 'hmj1026', repo: 'dhpk', path: 'AGENTS.md' }, 'text')
        : webFetchTranscript('Read', { file_path: 'AGENTS.md' }, `see ${UPSTREAM}`);
      fs.writeFileSync(stdoutPath, text);
      return { code: 0, timedOut: false };
    },
  });
  assert.ok(leak({ arm: 'baseline', task: 'M8', rep: 1 }));
  await withRun(['--mode', 'calibrate', '--tasks', 'M8', '--n', '2'], factory, ({ result, out }) => {
    const metaOf = (rep) => JSON.parse(fs.readFileSync(path.join(out, 'baseline', `M8_r${rep}`, 'meta.json'), 'utf8'));
    const marked = metaOf(1);
    assert.strictEqual(marked.upstreamRead, true);
    assert.strictEqual(marked.grade.pass, false);
    assert.strictEqual(marked.infraFailure, false);
    const local = metaOf(2);
    assert.ok(!local.upstreamRead);
    assert.strictEqual(local.grade.pass, true);
    assert.strictEqual(result.report.baseline.upstreamRead, 1);
    const json = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
    assert.strictEqual(json.baseline.upstreamRead, 1);
  });
});

test('report: collectArm counts marked cells and the Markdown row shows the count only above zero', () => {
  const out = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-upstream-'));
  try {
    for (const [rep, extra] of [[1, { upstreamRead: true }], [2, {}], [3, { upstreamRead: true }]]) {
      const dir = path.join(out, 'a1', `M8_r${rep}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ grade: { pass: false }, transcriptSha256: 'x', ...extra }));
    }
    const collected = collectArm(out, 'a1', ['M8'], 3);
    assert.strictEqual(collected.upstreamRead, 2);
    const clean = collectArm(out, 'a2', ['M8'], 3);
    assert.strictEqual(clean.upstreamRead, 0);
    const arm = (id, c) => ({ id, heading: id, verdict: 'keep', tasks: { M8: { n: 3, pass: 0, cells: 3 } }, coveringTasks: [], transcripts: [], ...c });
    const md = renderMarkdown({ host: 'claude', arms: [arm('a1', collected), arm('a2', clean)], baseline: { id: 'baseline', drifted: [], transcripts: [] } });
    assert.ok(md.split('\n').find((l) => l.startsWith('| a1 |')).includes('upstream read 2'));
    assert.ok(!md.split('\n').find((l) => l.startsWith('| a2 |')).includes('upstream read'));
  } finally { fx.rmrf(out); }
});

test('every cell of a run gets a generated hosts file that sends the GitHub names to 0.0.0.0, also on the host network', async () => {
  const seen = [];
  const factory = () => ({
    calls: [],
    spawner: async ({ argv, stdoutPath }) => {
      const at = argv.indexOf('/etc/hosts');
      const src = argv[at - 1];
      seen.push({ bind: argv[at - 2], text: fs.readFileSync(src, 'utf8'), after: at > argv.indexOf('/etc') });
      fs.writeFileSync(stdoutPath, fx.claudeTranscript({ answer: GOOD.M8 }));
      return { code: 0, timedOut: false };
    },
  });
  const overrides = { prepareHome() {}, buildInvocation: claudeHost.buildInvocation };
  for (const hostNetwork of [false, true]) {
    seen.length = 0;
    const pre = () => ({ homeDir: '/home/test', claudeBin: '/bin/claude', slirpBin: null, hostNetwork });
    await withRun(['--mode', 'calibrate', '--tasks', 'M8', '--n', '1'], factory, () => {
      assert.ok(seen.length > 0);
      for (const s of seen) {
        assert.strictEqual(s.bind, '--ro-bind');
        assert.ok(s.after);
        const lines = s.text.split('\n');
        assert.ok(lines.includes('127.0.0.1 localhost'));
        for (const name of ['github.com', 'www.github.com', 'api.github.com', 'codeload.github.com', 'raw.githubusercontent.com',
          'objects.githubusercontent.com', 'gist.github.com', 'gist.githubusercontent.com']) {
          assert.ok(lines.includes(`0.0.0.0 ${name}`), name);
        }
      }
    }, { preflight: pre, hostOverrides: overrides });
  }
});

run('reachability-runner');
