#!/usr/bin/env node
'use strict';

// Repeatable multi-host batch runner for section Reachability Eval across model releases.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DEFAULT_MODELS, HOSTS } = require('./lib/args');
const { SECTION_TASKS } = require('./lib/tasks');

const CELL_CAP_HOSTS = new Set(['codex', 'grok-build']);
const DEFAULT_BATCH_HOSTS = ['claude', 'grok-build', 'codex', 'agy'];
const DEFAULT_SLICES = ['implementation-dispatch', 'flow-drive'];

const HELP = `usage: node benchmarks/reachability/run-batch.js [options]

Repeatable multi-host orchestrator for section Reachability Eval runs.

options:
  --mode <calibrate|leave-one-out>  run mode (default: leave-one-out)
  --hosts <h1,h2,...>               hosts to run (default: ${DEFAULT_BATCH_HOSTS.join(',')})
  --models <host=model,...>         override model per host (e.g. agy=gemini-helium-low)
  --slices <s1,s2,...>              leave-one-out section slices (default: ${DEFAULT_SLICES.join(',')})
  --tasks <ids>                     task list for calibrate mode (default: all 30 SECTION_TASKS)
  --n <count>                       repetitions (default: 1 for calibrate, 5 for leave-one-out)
  --arm-base <ref>                  baseline git ref (default: HEAD)
  --out-root <dir>                  base directory outside the repo for per-host/slice --out dirs
  --max-cells <n>                   cell cap passed to codex and grok-build (default: 400)
  --budget-usd <n>                  Claude soft budget cap (default: 40)
  --dry-run                         print planned commands without executing
  --help                            this text
`;

function parseModelOverrides(raw) {
  const out = {};
  if (!raw) return out;
  for (const pair of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const eq = pair.indexOf('=');
    if (eq <= 0 || eq === pair.length - 1) throw new Error(`invalid --models entry "${pair}"; expected host=model`);
    const host = pair.slice(0, eq).trim();
    const model = pair.slice(eq + 1).trim();
    if (!HOSTS.includes(host)) throw new Error(`unknown host in --models: ${host}`);
    out[host] = model;
  }
  return out;
}

function parseArgs(argv) {
  const opts = {
    mode: 'leave-one-out',
    hosts: [...DEFAULT_BATCH_HOSTS],
    models: {},
    slices: [...DEFAULT_SLICES],
    tasks: SECTION_TASKS.join(','),
    n: null,
    armBase: 'HEAD',
    outRoot: null,
    maxCells: 400,
    budgetUsd: 40,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--mode') opts.mode = argv[++i];
    else if (a === '--hosts') opts.hosts = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--models') opts.models = { ...opts.models, ...parseModelOverrides(argv[++i]) };
    else if (a === '--slices') opts.slices = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--tasks') opts.tasks = argv[++i];
    else if (a === '--n') opts.n = Number(argv[++i]);
    else if (a === '--arm-base') opts.armBase = argv[++i];
    else if (a === '--out-root') opts.outRoot = argv[++i];
    else if (a === '--max-cells') opts.maxCells = Number(argv[++i]);
    else if (a === '--budget-usd') opts.budgetUsd = Number(argv[++i]);
    else throw new Error(`unknown option: ${a}`);
  }
  if (!['calibrate', 'leave-one-out'].includes(opts.mode)) {
    throw new Error(`--mode must be calibrate or leave-one-out, got "${opts.mode}"`);
  }
  for (const h of opts.hosts) {
    if (!HOSTS.includes(h)) throw new Error(`unknown host: ${h}`);
  }
  if (opts.n === null) opts.n = opts.mode === 'calibrate' ? 1 : 5;
  if (!Number.isInteger(opts.n) || opts.n < 1) throw new Error(`--n must be a positive integer, got "${opts.n}"`);
  if (!Number.isInteger(opts.maxCells) || opts.maxCells < 1) throw new Error(`--max-cells must be a positive integer, got "${opts.maxCells}"`);
  if (!opts.dryRun && !opts.outRoot) throw new Error('--out-root is required for non-dry runs');
  return opts;
}

function buildPlan(opts, { runScript = path.join(__dirname, 'run.js') } = {}) {
  const jobs = [];
  const root = opts.outRoot || '/tmp/reachability-batch';
  for (const host of opts.hosts) {
    const model = opts.models[host] || DEFAULT_MODELS[host];
    if (opts.mode === 'calibrate') {
      const outDir = path.join(root, `${host}-cal-n${opts.n}`);
      const args = [
        runScript, '--mode', 'calibrate', '--host', host, '--model', model,
        '--tasks', opts.tasks, '--n', String(opts.n), '--arm-base', opts.armBase,
        '--budget-usd', String(opts.budgetUsd), '--out', outDir,
      ];
      if (CELL_CAP_HOSTS.has(host)) args.push('--max-cells', String(opts.maxCells));
      jobs.push({ id: `${host}:calibrate`, host, model, slice: null, outDir, args });
    } else {
      for (const slice of opts.slices) {
        const slug = slice.replace(/[^a-zA-Z0-9._-]+/g, '-');
        const outDir = path.join(root, `${host}-${slug}-n${opts.n}`);
        const args = [
          runScript, '--mode', 'leave-one-out', '--host', host, '--model', model,
          '--sections', slice, '--n', String(opts.n), '--arm-base', opts.armBase,
          '--budget-usd', String(opts.budgetUsd), '--out', outDir,
        ];
        if (CELL_CAP_HOSTS.has(host)) args.push('--max-cells', String(opts.maxCells));
        jobs.push({ id: `${host}:${slice}`, host, model, slice, outDir, args });
      }
    }
  }
  return jobs;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) { process.stdout.write(HELP); return 0; }
  const jobs = buildPlan(opts);
  if (opts.dryRun) {
    for (const job of jobs) {
      process.stdout.write(`[${job.id}] node ${job.args.join(' ')}\n`);
    }
    return 0;
  }
  let failed = 0;
  const results = [];
  for (const job of jobs) {
    process.stdout.write(`\n=== [${job.id}] (${job.host} / ${job.model}) ===\n`);
    const res = spawnSync(process.execPath, job.args, { stdio: 'inherit' });
    const code = res.status === null ? 1 : res.status;
    results.push({ id: job.id, code, outDir: job.outDir });
    if (code !== 0) failed += 1;
  }
  process.stdout.write('\n=== Batch summary ===\n');
  for (const r of results) process.stdout.write(`- ${r.id}: exit ${r.code} (${r.outDir})\n`);
  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  try { process.exit(main()); } catch (err) {
    process.stderr.write(`run-batch: ${err.message}\n`);
    process.exit(1);
  }
}

module.exports = { parseArgs, parseModelOverrides, buildPlan, CELL_CAP_HOSTS };
