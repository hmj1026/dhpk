'use strict';

// Flow: build baseline arm -> plan -> (dry-run | validate arms -> run baseline -> calibration gate -> run arms) -> report.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const hosts = {
  claude: require('./hosts/claude'),
  cursor: require('./hosts/cursor'),
  agy: require('./hosts/agy'),
  codex: require('./hosts/codex'),
  'grok-build': require('./hosts/grok-build'),
};
const { exportArm, buildLeaveOneOutArm, buildSectionArm, listLines, listSections, SECTION_FILES, resolveRef } = require('./arms');
const { planArms, expandCells, countCells } = require('./plan');
const { runCells } = require('./runner');
const { TASKS } = require('./tasks');
const { differingFiles } = require('./native-install');
const { collectArm, driftedTasks, coveringTasks, verdictFor, notDeliveredNotice, writeReport } = require('./report');
const { loadCoverage, validateCoverage, coveringTasksForSection, describeSectionCoverage } = require('./section-coverage');
const { spawner: realSpawner } = require('./spawner');
const safety = require('./safety');
const { writeHostsFile } = require('./sandbox');

const SOURCES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sources.json'), 'utf8'));

function buildArmTree(opts, planned, dest) {
  if (planned.line) return buildLeaveOneOutArm({ root: opts.root, ref: opts.armBase, dest, line: planned.line });
  if (planned.section) return buildSectionArm({ root: opts.root, ref: opts.armBase, dest, section: planned.section });
  return { ...exportArm({ root: opts.root, ref: planned.ref || opts.armBase, dest }), changedFiles: [] };
}

function describeDryRun(plan, opts, diffs, coverage, log) {
  log(`dry-run: host=${opts.host} model=${opts.model} mode=${opts.mode} n=${opts.n}`);
  const uncoveredLines = plan.arms.filter((a) => a.line && !coveringTasks(a.line.text, a.tasks, SOURCES).length);
  const uncoveredSections = plan.arms.filter((a) => a.section
    && !coveringTasksForSection(a.section, coverage, { host: opts.host, tasks: a.tasks }).length);
  if (uncoveredLines.length) log(`coverage warning: uncovered lines ${uncoveredLines.map((a) => `${a.id} [${a.line.file}:${a.line.line}] ${a.line.text}`).join('; ')}`);
  if (uncoveredSections.length) log(`coverage warning: uncovered sections ${uncoveredSections.map((a) => `${a.id} [${a.section.file}] ${a.section.heading}`).join('; ')}`);
  for (const key of plan.emptySectionFiles || []) log(`section file ${key} has no ## section or is missing`);
  const plannedCells = countCells(plan, opts.n);
  log(`cells: ${plannedCells}`);
  if (hosts[opts.host].requiresCellCap) log(`cell cap: ${opts.maxCells === undefined ? 'required' : opts.maxCells}; planned cells: ${plannedCells}`);
  for (const kind of plan.unavailableLineKinds || []) log(`line kind ${kind} is not available for host ${opts.host}`);
  log(`baseline (${opts.armBase}): tasks ${plan.baselineTasks.join(',') || '-'}`);
  for (const arm of plan.arms) {
    const d = diffs[arm.id];
    log(`arm ${arm.id}: tasks ${arm.tasks.join(',')}`);
    if (arm.line) log(`  removes [${arm.line.file}:${arm.line.line}] ${arm.line.text}`);
    else if (arm.section) {
      log(`  removes section [${arm.section.file}:${arm.section.first}-${arm.section.last}] ${arm.section.heading} (${arm.section.last - arm.section.first + 1} lines)`);
      if (arm.tasks.length) log(`  ${describeSectionCoverage(arm.section, coverage)}`);
    } else log(`  ref ${arm.ref}`);
    if (d && d.changedFiles.length) {
      const files = arm.section ? d.changedFiles.join(', ') : `${d.changedFiles.slice(0, 4).join(', ')}${d.changedFiles.length > 4 ? ', ...' : ''}`;
      log(`  files changed (${d.changedFiles.length}): ${files}`);
    }
  }
}

function resolveCoverage(deps) {
  if (deps.coverage === undefined) return loadCoverage();
  return typeof deps.coverage === 'string' ? loadCoverage(deps.coverage) : deps.coverage;
}

function assertCoverageValid(coverage, tree) {
  const problems = validateCoverage(coverage, tree);
  if (problems.length) throw new Error(problems.join('\n'));
}

async function dryRun(opts, deps, log) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-dry-'));
  try {
    const baseTree = path.join(scratch, 'baseline');
    exportArm({ root: opts.root, ref: opts.armBase, dest: baseTree });
    const coverage = resolveCoverage(deps);
    assertCoverageValid(coverage, baseTree);
    const sectionFiles = deps.sectionFiles || SECTION_FILES;
    const plan = planArms(opts, listLines(baseTree), listSections(baseTree, sectionFiles), { coverage, sectionFiles });
    const diffs = {};
    for (const arm of plan.arms) {
      if (arm.line || arm.section) diffs[arm.id] = buildArmTree(opts, arm, path.join(scratch, arm.id));
    }
    describeDryRun(plan, opts, diffs, coverage, log);
    return { exitCode: 0, plan: { cells: countCells(plan, opts.n), baselineTasks: plan.baselineTasks, arms: plan.arms.map((a) => ({ id: a.id, tasks: a.tasks, changedFiles: (diffs[a.id] || {}).changedFiles || [] })) } };
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

function armResult(ctx, planned, built, taskIds) {
  const collected = collectArm(ctx.outDir, planned.id, taskIds, ctx.n);
  return {
    id: planned.id, kind: planned.section ? 'section' : planned.line ? planned.line.kind : 'ref', line: planned.line ? planned.line.text : null,
    heading: planned.section ? planned.section.heading : null, section: planned.section || null,
    ref: planned.ref || null, file: planned.section ? planned.section.file : planned.line ? planned.line.file : null, changedFiles: built.changedFiles,
    coveringTasks: planned.section
      ? coveringTasksForSection(planned.section, ctx.coverage, { host: ctx.hostId, tasks: taskIds })
      : planned.line ? coveringTasks(planned.line.text, taskIds, ctx.sources) : [], ...collected,
  };
}

function armFailure(id, err) {
  return new Error(err.infrastructure ? `arm ${id}: ${err.message}` : `arm ${id} cannot be built: ${err.message}`);
}

// The install of each arm into its own home template, for a Host that has one. The tree is built at
// the same path for the check and for the cells, because a Host may record the source of its install.
function armInstaller(host, env, armDir) {
  if (!host.prepareArm) return null;
  const homeFor = (id) => `${armDir(id)}.home`;
  return { armDir, homeFor, install: (id) => host.prepareArm(armDir(id), homeFor(id), env) };
}

function installBaseline(installer) {
  if (!installer) return null;
  try {
    return installer.install('baseline');
  } catch (err) {
    throw armFailure('baseline', err);
  }
}

// An arm whose cells use installed content proves nothing when that content is the baseline's.
const isDelivered = (planned, files) => !files || files.length > 0
  || planned.tasks.every((id) => TASKS[id].stratum === 'maintainer');

function notDeliveredEntry({ id, section, line, ref }) {
  if (section) return { id, file: section.file, section: section.heading };
  return { id, removed: line ? `${line.file}:${line.line}` : `ref ${ref}` };
}

// The arms that the Host receives, the baseline tasks that they still need, and the list of the other arms.
function deliveredPlan(plan, diffs, hostId, log) {
  const skipped = plan.arms.filter((arm) => !isDelivered(arm, diffs[arm.id]));
  if (!skipped.length) return { ...plan, notDelivered: [] };
  const notDelivered = skipped.map(notDeliveredEntry);
  for (const entry of notDelivered) log(notDeliveredNotice(hostId, entry));
  const arms = plan.arms.filter((arm) => !skipped.includes(arm));
  if (!arms.length) throw new Error(`no selected arm is delivered on ${hostId}: ${skipped.map((arm) => arm.id).join(', ')}`);
  const needed = new Set(arms.flatMap((arm) => arm.tasks));
  return { ...plan, arms, baselineTasks: plan.baselineTasks.filter((id) => needed.has(id)), notDelivered };
}

// Every planned arm must build and install completely before the first paid cell.
// Returns the installed files that differ from the baseline, by arm.
function validateArms(opts, plan, scratchRoot, installer, baseline) {
  const diffs = {};
  for (const planned of plan.arms) {
    const tree = installer ? installer.armDir(planned.id) : path.join(scratchRoot, planned.id);
    try {
      buildArmTree(opts, planned, tree);
      if (installer) diffs[planned.id] = differingFiles(baseline, installer.install(planned.id));
    } catch (err) {
      throw armFailure(planned.id, err);
    } finally { fs.rmSync(tree, { recursive: true, force: true }); }
  }
  return diffs;
}

// Resume safety: an --out directory is bound to the run it started with.
function checkManifest(outDir, manifest) {
  const file = path.join(outDir, 'manifest.json');
  const next = JSON.stringify(manifest, null, 2);
  if (fs.existsSync(file)) {
    if (JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')), null, 2) !== next) {
      throw new Error(`${outDir} holds results of a different run (manifest.json differs: arm sha, host, model, n, tasks or arms); use a fresh --out`);
    }
    return;
  }
  fs.writeFileSync(file, `${next}\n`);
}

function buildManifest(opts, plan, baseSha) {
  const tasks = [...new Set([...plan.baselineTasks, ...plan.arms.flatMap((a) => a.tasks)])].sort();
  return {
    armSha: baseSha, armCompareSha: opts.mode === 'compare' ? resolveRef(opts.root, opts.armCompare) : null,
    host: opts.host, model: opts.model, mode: opts.mode, n: opts.n, tasks, arms: plan.arms.map((a) => a.id),
  };
}

// Baseline cells that could not be run, or were not launched, are not evidence of drift.
function calibrationAbort(baseCollected, skipped) {
  if (baseCollected.infraFailed.length) {
    return `calibration aborted: infrastructure failure in baseline cell(s) ${baseCollected.infraFailed.join(', ')} (spawn error, timeout or no result); fix the environment and rerun. Not a drift.`;
  }
  if (skipped > 0) return `calibration aborted: budget exhausted before the baseline finished (${skipped} cell(s) not run); raise --budget-usd. Not a drift.`;
  return null;
}

async function orchestrate(opts, deps = {}) {
  const log = deps.log || ((m) => console.log(m));
  if (opts.dryRun) return dryRun(opts, deps, log);

  const host = { ...hosts[opts.host], ...(deps.hostOverrides || {}) };
  const outDir = opts.out || fs.mkdtempSync(path.join(os.tmpdir(), 'reachability-'));
  safety.assertOutOutsideRepo(outDir, { allow: opts.allowOutInRepo });
  safety.cleanupStale();
  const workBase = safety.createWorkBase();
  const unregister = safety.registerSignalCleanup();
  try {
    return await runAll(opts, deps, { host, outDir, workBase, log });
  } finally {
    unregister();
    safety.removeWorkBase(workBase);
  }
}

async function runAll(opts, deps, { host, outDir, workBase, log }) {
  const processEnv = deps.processEnv || process.env;
  fs.mkdirSync(path.join(outDir, '_arms'), { recursive: true });
  const preflightDeps = { workBase, log };
  const hostsFile = writeHostsFile(path.join(workBase, 'hosts'));
  const env = { ...(deps.preflight ? deps.preflight(opts, preflightDeps) : host.preflight(opts, preflightDeps)), cellBudgetUsd: opts.cellBudgetUsd, timeoutSec: opts.timeoutSec, hostsFile };
  const secrets = safety.collectSecrets(processEnv, host.credentialFiles ? host.credentialFiles(env) : []);
  const ctx = {
    host, hostId: opts.host, env, outDir, workBase, processEnv, secrets, n: opts.n, model: opts.model,
    sources: SOURCES, coverage: resolveCoverage(deps), log, spent: 0,
    spawner: deps.spawner || realSpawner, budgetUsd: opts.budgetUsd, concurrency: deps.concurrency || opts.concurrency,
  };

  const armDir = (id) => path.join(outDir, '_arms', id);
  const baseTree = armDir('baseline');
  const base = exportArm({ root: opts.root, ref: opts.armBase, dest: baseTree });
  assertCoverageValid(ctx.coverage, baseTree);
  const sectionFiles = deps.sectionFiles || SECTION_FILES;
  const plan = planArms(opts, listLines(baseTree), listSections(baseTree, sectionFiles), { coverage: ctx.coverage, sectionFiles });
  const plannedCells = countCells(plan, opts.n);
  log(`plan: ${plannedCells} cells; baseline ${opts.armBase} (${base.sha.slice(0, 12)})`);
  if (host.requiresCellCap && (opts.maxCells === undefined || plannedCells > opts.maxCells)) {
    const cap = opts.maxCells === undefined ? '--max-cells is required' : `--max-cells ${opts.maxCells} is below the plan`;
    const skipNote = host.prepareArm ? ' (arms that are later skipped as not delivered still count)' : '';
    log(`cell cap rejected: ${cap}; planned cell count: ${plannedCells}${skipNote}; no cells started`);
    return { exitCode: 1, plannedCells, out: outDir };
  }
  const installer = armInstaller(host, env, armDir);
  const installed = installBaseline(installer);
  const installedDiffs = validateArms(opts, plan, path.join(workBase, 'validate'), installer, installed);
  const delivered = deliveredPlan(plan, installedDiffs, opts.host, log);
  checkManifest(outDir, buildManifest(opts, plan, base.sha));

  const runArm = async (id, tree, taskIds) => {
    const homeTemplate = installer ? installer.homeFor(id) : null;
    const cells = expandCells(id, tree, taskIds, opts.n, { homeTemplate });
    const done = await runCells(cells, ctx);
    ctx.spent = done.spent;
    return done;
  };

  const baseRun = await runArm('baseline', baseTree, delivered.baselineTasks);
  const baseCollected = collectArm(outDir, 'baseline', delivered.baselineTasks, opts.n);
  const drifted = driftedTasks(baseCollected.tasks, opts.n);
  const abort = calibrationAbort(baseCollected, baseRun.skipped);
  const report = {
    host: opts.host, model: opts.model, mode: opts.mode, n: opts.n, generatedAt: (deps.now ? deps.now() : new Date()).toISOString(),
    baseline: { id: 'baseline', ref: opts.armBase, sha: base.sha, verdict: abort ? 'aborted' : (drifted.length ? 'drift' : 'pass'), drifted: abort ? [] : drifted, ...baseCollected },
    arms: [], notDelivered: delivered.notDelivered, totalCostUSD: 0,
  };
  if (abort || drifted.length) {
    report.totalCostUSD = Number(ctx.spent.toFixed(2));
    writeReport(outDir, report, ctx.coverage);
    if (abort) {
      log(abort);
      return { exitCode: 1, drifted: [], aborted: abort, report, out: outDir };
    }
    log(`calibration gate FAILED: baseline drifted on task(s) ${drifted.join(', ')}; a grader or source set has changed. Stopping.`);
    return { exitCode: 2, drifted, report, out: outDir };
  }
  log(`calibration gate passed on ${delivered.baselineTasks.length} task(s)`);

  for (const planned of delivered.arms) {
    const tree = armDir(planned.id);
    const built = buildArmTree(opts, planned, tree);
    await runArm(planned.id, tree, planned.tasks);
    const result = armResult(ctx, planned, built, planned.tasks);
    if (installedDiffs[planned.id]) result.installedDiff = installedDiffs[planned.id];
    result.verdict = opts.mode === 'compare' ? (driftedTasks(result.tasks, opts.n).length ? 'fail' : 'pass') : verdictFor(result.tasks, opts.n, result.coveringTasks);
    report.arms.push(result);
    fs.rmSync(tree, { recursive: true, force: true });
  }
  report.totalCostUSD = Number(ctx.spent.toFixed(2));
  writeReport(outDir, report, ctx.coverage);
  log(`report: ${path.join(outDir, 'report.md')}`);
  return { exitCode: 0, drifted: [], report, out: outDir };
}

module.exports = { orchestrate };
