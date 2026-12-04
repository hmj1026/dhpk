'use strict';

// Cell execution: one fresh work tree and fake home per run, graded and recorded under <out>/<arm>/<task>_r<rep>/.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { TASKS } = require('./tasks');
const { grade } = require('./graders');
const { buildConsumerRepo, checkWork } = require('./fixtures');

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const cellDir = (outDir, cell) => path.join(outDir, cell.arm, `${cell.task}_r${cell.rep}`);

function prepareWork(cell, ctx, workRoot) {
  const work = path.join(workRoot, 'work');
  if (TASKS[cell.task].stratum === 'maintainer') {
    execFileSync('cp', ['-a', cell.tree, work]);
    return { work, pluginDir: null };
  }
  buildConsumerRepo(work, { variant: TASKS[cell.task].template });
  if (ctx.host.installRules) ctx.host.installRules(cell.tree, work);
  return { work, pluginDir: ctx.host.pluginDirFor ? ctx.host.pluginDirFor(cell.tree) : null };
}

function prepareHome(cell, ctx, workRoot) {
  const home = path.join(workRoot, 'home');
  fs.rmSync(home, { recursive: true, force: true });
  if (cell.homeTemplate) execFileSync('cp', ['-a', cell.homeTemplate, home]);
  else fs.mkdirSync(home, { recursive: true });
  ctx.host.prepareHome(home, ctx.env);
  return home;
}

// Returns the recorded meta (existing meta.json means the cell is already done: resume).
async function executeCell(cell, ctx) {
  const dir = cellDir(ctx.outDir, cell);
  const metaFile = path.join(dir, 'meta.json');
  if (fs.existsSync(metaFile)) return JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  fs.mkdirSync(dir, { recursive: true });
  const workRoot = path.join(ctx.outDir, '_work', `${cell.arm}_${cell.task}_r${cell.rep}`);
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(workRoot, { recursive: true });
  try {
    const { work, pluginDir } = prepareWork(cell, ctx, workRoot);
    const home = prepareHome(cell, ctx, workRoot);
    const runCell = { ...cell, work, home, pluginDir, prompt: TASKS[cell.task].prompt, model: ctx.model };
    const invocation = ctx.host.buildInvocation(runCell, ctx.env);
    const transcript = path.join(dir, 'transcript.jsonl');
    const started = Date.now();
    const exit = await ctx.spawner({
      argv: invocation.argv, env: { ...process.env, ...invocation.env }, cwd: work, cell,
      stdoutPath: transcript, stderrPath: path.join(dir, 'stderr.txt'), timeoutMs: (ctx.env.timeoutSec || 240) * 1000 + 30000,
    });
    const trace = ctx.host.parseTranscript(fs.readFileSync(transcript, 'utf8'));
    const result = grade(cell.task, trace, { sources: ctx.sources[cell.task], workCheck: checkWork(work, cell.task) });
    const meta = {
      id: `${cell.arm}/${cell.task}_r${cell.rep}`, arm: cell.arm, task: cell.task, rep: cell.rep,
      exitCode: exit.code, timedOut: exit.timedOut, wallMs: Date.now() - started,
      costUSD: result.costUSD || 0, transcriptSha256: sha256(transcript), grade: result,
    };
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
    return meta;
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

// Run cells with bounded concurrency; stop launching once the budget is spent. Returns { spent, skipped }.
async function runCells(cells, ctx) {
  const queue = [...cells];
  let spent = ctx.spent || 0;
  let skipped = 0;
  const worker = async () => {
    while (queue.length) {
      if (spent >= ctx.budgetUsd) { skipped += queue.length; queue.length = 0; break; }
      const meta = await executeCell(queue.shift(), ctx);
      spent += meta.costUSD;
      ctx.log(`${meta.id} pass=${meta.grade.pass} cost=${meta.costUSD.toFixed(3)} spent=${spent.toFixed(2)}`);
    }
  };
  await Promise.all(Array.from({ length: ctx.concurrency }, worker));
  return { spent, skipped };
}

module.exports = { executeCell, runCells, cellDir };
