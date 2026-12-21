'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, run, assert } = require('./_lib/tinytest');
const { combineVerdict, combineReports, renderCombinedMarkdown } = require('../benchmarks/reachability/combine-reports');
const { parseArgs: parseBatchArgs, buildPlan } = require('../benchmarks/reachability/run-batch');

const makeReport = (host, model, arms, { baselineVerdict = 'pass', cost = 0 } = {}) => ({
  host,
  model,
  mode: 'leave-one-out',
  n: 5,
  totalCostUSD: cost,
  baseline: {
    id: 'baseline',
    ref: 'abc1234',
    sha: 'abc1234567890000',
    verdict: baselineVerdict,
    drifted: [],
    tasks: { D1: { n: 5, cells: 5, pass: 5 } },
    infraFailed: [],
  },
  arms,
});

const makeArm = (id, file, heading, verdict, { incomplete = false, coveringTasks = ['D1'] } = {}) => ({
  id,
  file,
  heading,
  verdict,
  incomplete,
  coveringTasks,
  tasks: { D1: { n: 5, cells: incomplete ? 3 : 5, pass: verdict === 'removable' ? 5 : 3 } },
  infraFailed: [],
});

test('combineVerdict requires unanimous removable across all required hosts', () => {
  const hosts = ['claude', 'grok-build', 'codex', 'agy'];
  assert.strictEqual(combineVerdict({ claude: 'removable', 'grok-build': 'removable', codex: 'removable', agy: 'removable' }, hosts), 'removable');
  assert.strictEqual(combineVerdict({ claude: 'removable', 'grok-build': 'removable', codex: 'removable' }, hosts), 'untested');
  assert.strictEqual(combineVerdict({ claude: 'removable', 'grok-build': 'keep', codex: 'removable', agy: 'removable' }, hosts), 'keep');
  assert.strictEqual(combineVerdict({ claude: 'removable', 'grok-build': 'removable (incomplete)', codex: 'removable', agy: 'removable' }, hosts), 'untested');
  assert.strictEqual(combineVerdict({ claude: 'keep (incomplete)', 'grok-build': 'removable', codex: 'removable', agy: 'removable' }, hosts), 'keep');
});

test('combineReports aggregates multi-slice hosts and renders Combined Verdict Table', () => {
  const f1 = 'skills/flow-guide/references/implementation-dispatch.md';
  const f2 = 'skills/flow-drive/SKILL.md';
  const reports = [
    makeReport('claude', 'haiku', [makeArm('d-1', f1, 'Sec A', 'removable')], { cost: 12.5 }),
    makeReport('claude', 'haiku', [makeArm('f-1', f2, 'Sec B', 'keep')], { cost: 4.25 }),
    makeReport('agy', 'gemini-helium-low', [makeArm('d-1', f1, 'Sec A', 'removable'), makeArm('f-1', f2, 'Sec B', 'removable')]),
  ];
  const combined = combineReports(reports, { requiredHosts: ['claude', 'agy'] });
  assert.strictEqual(combined.hostRows.find((h) => h.host === 'claude').costUSD, 16.75);
  assert.strictEqual(combined.hostRows.find((h) => h.host === 'claude').slices, 2);
  assert.strictEqual(combined.removable.length, 1);
  assert.strictEqual(combined.removable[0].heading, 'Sec A');

  const md = renderCombinedMarkdown(combined);
  assert.match(md, /\| claude \| haiku \| pass \| 2 \|/);
  assert.match(md, /\| skills\/flow-guide\/references\/implementation-dispatch\.md \| Sec A \| removable \| removable \| \*\*removable\*\* \|/);
  assert.match(md, /\| skills\/flow-drive\/SKILL\.md \| Sec B \| keep \| removable \| \*\*keep\*\* \|/);
  assert.match(md, /refactor\(flow-guide\): delete section "Sec A"/);
});

test('combine-reports CLI scans --out-root and marks missing required hosts as not run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-combine-test-'));
  try {
    const sub = path.join(dir, 'agy-slice');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'report.json'), JSON.stringify(makeReport('agy', 'gemini-helium-low', [
      makeArm('d-1', 'skills/flow-guide/references/implementation-dispatch.md', 'Sec A', 'removable'),
    ])));
    const out = execFileSync(process.execPath, [
      path.join(__dirname, '..', 'benchmarks', 'reachability', 'combine-reports.js'),
      '--out-root', dir, '--hosts', 'claude,agy', '--json',
    ], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.strictEqual(parsed.hostRows.find((h) => h.host === 'claude').baseline, 'not run');
    assert.strictEqual(parsed.sectionRows[0].combined, 'untested');
    assert.strictEqual(parsed.removable.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('run-batch plans slices, applies model overrides, and adds --max-cells for codex and grok-build', () => {
  const opts = parseBatchArgs([
    '--mode', 'leave-one-out',
    '--hosts', 'claude,grok-build,codex,agy',
    '--models', 'agy=gemini-helium-low',
    '--arm-base', '9d992c2e',
    '--out-root', '/tmp/eval-out',
    '--dry-run',
  ]);
  const jobs = buildPlan(opts);
  assert.strictEqual(jobs.length, 8);
  const agyJob = jobs.find((j) => j.host === 'agy' && j.slice === 'flow-drive');
  assert.strictEqual(agyJob.model, 'gemini-helium-low');
  assert.ok(!agyJob.args.includes('--max-cells'));
  for (const host of ['codex', 'grok-build']) {
    const job = jobs.find((j) => j.host === host);
    assert.ok(job.args.includes('--max-cells'), `${host} should include --max-cells`);
  }

  const calOpts = parseBatchArgs(['--mode', 'calibrate', '--hosts', 'codex', '--dry-run']);
  assert.strictEqual(calOpts.n, 1);
  const calJobs = buildPlan(calOpts);
  assert.strictEqual(calJobs.length, 1);
  assert.ok(calJobs[0].args.includes('--tasks'));
});

run('reachability-batch');
