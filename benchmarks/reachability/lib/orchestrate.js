'use strict';

// Flow: build baseline arm -> plan -> (dry-run | run baseline -> calibration gate -> run arms) -> report.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const hosts = {
  claude: require('./hosts/claude'),
  cursor: require('./hosts/cursor'),
  agy: require('./hosts/agy'),
};
const { exportArm, buildLeaveOneOutArm, listLines } = require('./arms');
const { planArms, expandCells, countCells } = require('./plan');
const { runCells } = require('./runner');
const { collectArm, driftedTasks, verdictFor, writeReport } = require('./report');
const { spawner: realSpawner } = require('./spawner');

const SOURCES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sources.json'), 'utf8'));

function buildArmTree(opts, planned, dest) {
  if (planned.line) return buildLeaveOneOutArm({ root: opts.root, ref: opts.armBase, dest, line: planned.line });
  return { ...exportArm({ root: opts.root, ref: planned.ref || opts.armBase, dest }), changedFiles: [] };
}

function describeDryRun(plan, opts, diffs, log) {
  log(`dry-run: host=${opts.host} model=${opts.model} mode=${opts.mode} n=${opts.n}`);
  log(`cells: ${countCells(plan, opts.n)}`);
  log(`baseline (${opts.armBase}): tasks ${plan.baselineTasks.join(',') || '-'}`);
  for (const arm of plan.arms) {
    const d = diffs[arm.id];
    log(`arm ${arm.id}: tasks ${arm.tasks.join(',')}`);
    if (arm.line) log(`  removes [${arm.line.file}:${arm.line.line}] ${arm.line.text}`);
    else log(`  ref ${arm.ref}`);
    if (d && d.changedFiles.length) log(`  files changed (${d.changedFiles.length}): ${d.changedFiles.slice(0, 4).join(', ')}${d.changedFiles.length > 4 ? ', ...' : ''}`);
  }
}

async function dryRun(opts, log) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-dry-'));
  try {
    const baseTree = path.join(scratch, 'baseline');
    exportArm({ root: opts.root, ref: opts.armBase, dest: baseTree });
    const plan = planArms(opts, listLines(baseTree));
    const diffs = {};
    for (const arm of plan.arms) {
      if (arm.line) diffs[arm.id] = buildArmTree(opts, arm, path.join(scratch, arm.id));
    }
    describeDryRun(plan, opts, diffs, log);
    return { exitCode: 0, plan: { cells: countCells(plan, opts.n), baselineTasks: plan.baselineTasks, arms: plan.arms.map((a) => ({ id: a.id, tasks: a.tasks, changedFiles: (diffs[a.id] || {}).changedFiles || [] })) } };
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

function armResult(ctx, planned, built, taskIds) {
  const collected = collectArm(ctx.outDir, planned.id, taskIds, ctx.n);
  return {
    id: planned.id, kind: planned.line ? planned.line.kind : 'ref', line: planned.line ? planned.line.text : null,
    ref: planned.ref || null, file: planned.line ? planned.line.file : null, changedFiles: built.changedFiles,
    ...collected,
  };
}

async function orchestrate(opts, deps = {}) {
  const log = deps.log || ((m) => console.log(m));
  if (opts.dryRun) return dryRun(opts, log);

  const host = { ...hosts[opts.host], ...(deps.hostOverrides || {}) };
  const outDir = opts.out || fs.mkdtempSync(path.join(os.tmpdir(), 'reachability-'));
  fs.mkdirSync(path.join(outDir, '_arms'), { recursive: true });
  const env = { ...(deps.preflight ? deps.preflight(opts) : host.preflight(opts)), cellBudgetUsd: opts.cellBudgetUsd, timeoutSec: opts.timeoutSec };
  const ctx = {
    host, env, outDir, n: opts.n, model: opts.model, sources: SOURCES, log, spent: 0,
    spawner: deps.spawner || realSpawner, budgetUsd: opts.budgetUsd, concurrency: deps.concurrency || opts.concurrency,
  };

  const armDir = (id) => path.join(outDir, '_arms', id);
  const baseTree = armDir('baseline');
  const base = exportArm({ root: opts.root, ref: opts.armBase, dest: baseTree });
  const plan = planArms(opts, listLines(baseTree));
  log(`plan: ${countCells(plan, opts.n)} cells; baseline ${opts.armBase} (${base.sha.slice(0, 12)})`);

  const runArm = async (id, tree, taskIds) => {
    const homeTemplate = host.prepareArm ? path.join(armDir(id), '..', `${id}.home`) : null;
    if (homeTemplate) host.prepareArm(tree, homeTemplate);
    const cells = expandCells(id, tree, taskIds, opts.n, { homeTemplate });
    const done = await runCells(cells, ctx);
    ctx.spent = done.spent;
  };

  await runArm('baseline', baseTree, plan.baselineTasks);
  const baseCollected = collectArm(outDir, 'baseline', plan.baselineTasks, opts.n);
  const drifted = driftedTasks(baseCollected.tasks, opts.n);
  const report = {
    host: opts.host, model: opts.model, mode: opts.mode, n: opts.n, generatedAt: (deps.now ? deps.now() : new Date()).toISOString(),
    baseline: { id: 'baseline', ref: opts.armBase, sha: base.sha, verdict: drifted.length ? 'drift' : 'pass', drifted, ...baseCollected },
    arms: [], totalCostUSD: 0,
  };
  if (drifted.length) {
    log(`calibration gate FAILED: baseline drifted on task(s) ${drifted.join(', ')}; a grader or source set has changed. Stopping.`);
    report.totalCostUSD = Number(ctx.spent.toFixed(2));
    writeReport(outDir, report);
    return { exitCode: 2, drifted, report, out: outDir };
  }
  log(`calibration gate passed on ${plan.baselineTasks.length} task(s)`);

  for (const planned of plan.arms) {
    const tree = armDir(planned.id);
    const built = buildArmTree(opts, planned, tree);
    await runArm(planned.id, tree, planned.tasks);
    const result = armResult(ctx, planned, built, planned.tasks);
    result.verdict = opts.mode === 'compare' ? (verdictFor(result.tasks, opts.n) === 'removable' ? 'pass' : 'fail') : verdictFor(result.tasks, opts.n);
    report.arms.push(result);
    fs.rmSync(tree, { recursive: true, force: true });
  }
  report.totalCostUSD = Number(ctx.spent.toFixed(2));
  writeReport(outDir, report);
  log(`report: ${path.join(outDir, 'report.md')}`);
  return { exitCode: 0, drifted: [], report, out: outDir };
}

module.exports = { orchestrate };
