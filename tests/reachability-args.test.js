'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const { parseArgs, HELP, DEFAULT_MODELS, UsageError } = require('../benchmarks/reachability/lib/args');
const { listLines, listSections } = require('../benchmarks/reachability/lib/arms');
const { planArms } = require('../benchmarks/reachability/lib/plan');
const fx = require('./_lib/reachability-fixture');

test('rules-only hosts leave implementation-dispatch and flow-drive sections untested', () => {
  const sections = listSections(require('node:path').resolve(__dirname, '..'));
  for (const host of ['cursor', 'grok-build']) {
    const opts = parseArgs(['--host', host, '--mode', 'leave-one-out', '--sections', 'implementation-dispatch,flow-drive']);
    const plan = planArms(opts, [], sections);
    assert.ok(plan.arms.length);
    assert.deepStrictEqual(plan.arms.flatMap((arm) => arm.tasks), [], host);
  }
});

test('explicit F8 leaves rules-only hosts with an untested flow-drive section', () => {
  const section = { id: 'flow-drive-1', fileKey: 'flow-drive', heading: 'Recovery' };
  const coverage = { files: { 'skills/flow-drive/SKILL.md': { sections: { Recovery: { tasks: ['F8'] } } } } };
  for (const host of ['cursor', 'grok-build', 'claude', 'agy']) {
    const opts = parseArgs(['--host', host, '--mode', 'leave-one-out', '--sections', 'flow-drive', '--tasks', 'F8']);
    const plan = planArms(opts, [], [section], { coverage });
    const expected = ['claude', 'agy'].includes(host) ? ['F8'] : [];
    assert.deepStrictEqual(plan.baselineTasks, expected, host);
    assert.deepStrictEqual(plan.arms[0].tasks, expected, host);
  }
});

test('defaults: claude host with the haiku judging model, leave-one-out n=5', () => {
  const o = parseArgs(['--mode', 'leave-one-out']);
  assert.strictEqual(o.host, 'claude');
  assert.strictEqual(o.model, 'haiku');
  assert.strictEqual(o.n, 5);
  assert.strictEqual(o.dryRun, false);
});

test('default judging models per host (issue 1731 Q31)', () => {
  assert.deepStrictEqual(DEFAULT_MODELS, { claude: 'haiku', cursor: 'composer-2.5', agy: 'gemini-4-hydrogen-low', codex: 'gpt-6-luna', 'grok-build': 'composer-2.5' });
  assert.strictEqual(parseArgs(['--host', 'cursor', '--mode', 'calibrate']).model, 'composer-2.5');
  assert.strictEqual(parseArgs(['--host', 'agy', '--mode', 'calibrate']).model, 'gemini-4-hydrogen-low');
  assert.strictEqual(parseArgs(['--host', 'codex', '--mode', 'calibrate']).model, 'gpt-6-luna');
  assert.strictEqual(parseArgs(['--host', 'grok-build', '--mode', 'calibrate']).model, 'composer-2.5');
});

test('Grok Build options parse binary and auth paths', () => {
  const path = require('node:path');
  const options = parseArgs(['--host', 'grok-build', '--mode', 'calibrate', '--grok-bin', './bin/grok', '--grok-auth', './auth.json']);
  assert.strictEqual(options.grokBin, path.resolve('./bin/grok'));
  assert.strictEqual(options.grokAuth, path.resolve('./auth.json'));
});

test('Codex options parse paths and a positive whole-cell cap', () => {
  const o = parseArgs(['--host', 'codex', '--mode', 'calibrate', '--codex-bin', './bin/codex', '--codex-auth', './auth.json', '--max-cells', '12']);
  assert.strictEqual(o.codexBin, require('node:path').resolve('./bin/codex'));
  assert.strictEqual(o.codexAuth, require('node:path').resolve('./auth.json'));
  assert.strictEqual(o.maxCells, 12);
  assert.throws(() => parseArgs(['--host', 'codex', '--mode', 'calibrate', '--max-cells', '0']), /--max-cells.*positive/);
  assert.throws(() => parseArgs(['--host', 'codex', '--mode', 'calibrate', '--max-cells', '1.5']), /--max-cells.*whole/);
});

test('parses every documented flag', () => {
  const o = parseArgs(['--host', 'agy', '--model', 'm1', '--arm-base', 'origin/develop', '--mode', 'compare', '--arm-compare', 'feature/x',
    '--tasks', 'M1,K5', '--n', '2', '--out', '/tmp/o', '--budget-usd', '12.5', '--dry-run']);
  assert.strictEqual(o.model, 'm1');
  assert.strictEqual(o.armBase, 'origin/develop');
  assert.strictEqual(o.armCompare, 'feature/x');
  assert.deepStrictEqual(o.tasks, ['M1', 'K5']);
  assert.strictEqual(o.n, 2);
  assert.strictEqual(o.out, '/tmp/o');
  assert.strictEqual(o.budgetUsd, 12.5);
  assert.strictEqual(o.dryRun, true);
});

test('--help returns the help flag and HELP names every option', () => {
  assert.strictEqual(parseArgs(['--help']).help, true);
  for (const flag of ['--host', '--model', '--arm-base', '--mode', '--tasks', '--lines', '--sections', '--n', '--out', '--budget-usd', '--dry-run', '--codex-bin', '--codex-auth', '--max-cells', '--grok-bin', '--grok-auth']) {
    assert.ok(HELP.includes(flag), flag);
  }
});

test('--sections parses file keys and section ids and can be combined with line filters', () => {
  const sectionOnly = parseArgs(['--mode', 'leave-one-out', '--sections', 'implementation-dispatch,flow-drive-2']);
  assert.deepStrictEqual(sectionOnly.sections, ['implementation-dispatch', 'flow-drive-2']);
  assert.strictEqual(sectionOnly.lines, null);
  const combined = parseArgs(['--mode', 'leave-one-out', '--lines', 'agents-1', '--sections', 'flow-drive']);
  assert.deepStrictEqual(combined.lines, ['agents-1']);
  assert.deepStrictEqual(combined.sections, ['flow-drive']);
});

test('--sections rejects empty, unknown and non-leave-one-out input with known keys', () => {
  const known = 'implementation-dispatch, flow-drive';
  for (const argv of [
    ['--mode', 'leave-one-out', '--sections', ''],
    ['--mode', 'leave-one-out', '--sections', 'implementation-dispatch,'],
    ['--mode', 'leave-one-out', '--sections', 'nope'],
    ['--mode', 'calibrate', '--sections', 'flow-drive'],
  ]) {
    assert.throws(() => parseArgs(argv), (err) => err instanceof UsageError && err.message.includes(known), argv.join(' '));
  }
});

test('section keys select all file sections and ids past the file count name the count', () => {
  const root = fx.makeRepo();
  try {
    const sections = listSections(root);
    const opts = parseArgs(['--mode', 'leave-one-out', '--sections', 'implementation-dispatch', '--tasks', 'M7,M8']);
    const plan = planArms(opts, listLines(root), sections, { coverage: fx.SECTION_COVERAGE });
    assert.deepStrictEqual(plan.arms.filter((arm) => arm.section).map((arm) => arm.id), [
      'implementation-dispatch-1', 'implementation-dispatch-2', 'implementation-dispatch-3',
    ]);
    assert.ok(plan.arms.every((arm) => arm.section), 'section-only selection plans no line arms');
    assert.deepStrictEqual(plan.arms[2].tasks, []);
    const combined = planArms(
      parseArgs(['--mode', 'leave-one-out', '--lines', 'agents-1', '--sections', 'implementation-dispatch-2', '--tasks', 'M7,M8']),
      listLines(root), sections, { coverage: fx.SECTION_COVERAGE },
    );
    assert.deepStrictEqual(combined.arms.map((arm) => arm.id), ['agents-1', 'implementation-dispatch-2']);
    const pastEnd = { ...opts, sections: ['implementation-dispatch-4'] };
    assert.throws(() => planArms(pastEnd, listLines(root), sections, { coverage: fx.SECTION_COVERAGE }),
      (err) => err instanceof UsageError && err.message.includes('3 sections'));
  } finally { fx.rmrf(root); }
});

test('an injected heading-less section file plans no arms and records the empty key', () => {
  const root = fx.makeRepo();
  const registry = { 'empty-file': 'rules/empty.md' };
  try {
    fx.put(root, registry['empty-file'], '# No sections\n');
    const opts = { host: 'claude', mode: 'leave-one-out', lines: null, sections: ['empty-file'], tasks: null };
    const plan = planArms(opts, listLines(root), listSections(root, registry), { coverage: { files: {} }, sectionFiles: registry });
    assert.deepStrictEqual(plan.arms, []);
    assert.deepStrictEqual(plan.emptySectionFiles, ['empty-file']);
  } finally { fx.rmrf(root); }
});

test('--allow-out-in-repo is off by default and documented', () => {
  assert.strictEqual(parseArgs(['--mode', 'calibrate']).allowOutInRepo, false);
  assert.strictEqual(parseArgs(['--mode', 'calibrate', '--allow-out-in-repo']).allowOutInRepo, true);
  assert.ok(HELP.includes('--allow-out-in-repo'));
});

test('--allow-host-network is off by default and documented', () => {
  assert.strictEqual(parseArgs(['--mode', 'calibrate']).allowHostNetwork, false);
  assert.strictEqual(parseArgs(['--mode', 'calibrate', '--allow-host-network']).allowHostNetwork, true);
  assert.ok(HELP.includes('--allow-host-network'));
});

test('rejects bad input with UsageError', () => {
  const bad = [
    ['--mode', 'bogus'],
    [],
    ['--mode', 'calibrate', '--n', '0'],
    ['--mode', 'calibrate', '--n', 'x'],
    ['--mode', 'calibrate', '--tasks', 'Z9'],
    ['--mode', 'compare'],
    ['--mode', 'calibrate', '--budget-usd', '-1'],
    ['--mode', 'calibrate', '--nope'],
    ['--mode', 'calibrate', '--model'],
    ['--mode', 'calibrate', '--max-cells', '-1'],
  ];
  for (const argv of bad) assert.throws(() => parseArgs(argv), UsageError, argv.join(' '));
});

run('reachability-args');
