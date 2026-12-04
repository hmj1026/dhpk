'use strict';

const fs = require('node:fs');
const path = require('node:path');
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

async function withRun(argv, spawnerFactory, fn) {
  const root = fx.makeRepo();
  const out = `${root}-out`;
  const logs = [];
  try {
    const opts = { ...parseArgs([...argv, '--out', out]), root };
    const fake = spawnerFactory();
    const result = await orchestrate(opts, { spawner: fake.spawner, preflight, hostOverrides, log: (m) => logs.push(m), concurrency: 1 });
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

run('reachability-runner');
