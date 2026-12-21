'use strict';

// Cell execution: one fresh work tree and fake home per run, graded and recorded under <out>/<arm>/<task>_r<rep>/.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { TASKS } = require('./tasks');
const { grade } = require('./graders');
const { buildConsumerRepo, checkWork, hasWorkCheck } = require('./fixtures');
const { childEnv, writeResolvConf } = require('./sandbox');
const { redactFile } = require('./safety');
const { readsUpstream } = require('./upstream-read');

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

const cellId = (cell) => `${cell.arm}/${cell.task}_r${cell.rep}`;

// A cell that could not be run or graded is recorded as an infrastructure failure instead of rejecting the run.
function failedMeta(cell, message) {
  return {
    id: cellId(cell), arm: cell.arm, task: cell.task, rep: cell.rep, exitCode: null, timedOut: false, wallMs: 0, costUSD: 0,
    transcriptSha256: null, infraFailure: true, error: message,
    grade: { pass: false, readAuthoritativeBeforeAnswer: false, calls: 0, failedLookups: 0, costUSD: null, durationMs: null, hasResult: false },
  };
}

// The network option for the spawner: slirp4netns when the sandbox runs in a private netns, null for --allow-host-network.
const netOption = (env) => (env.hostNetwork ? null : { slirpBin: env.slirpBin || null });

// Raw output is written inside the private work root; only the redacted copy is moved into --out, so an interrupted
// run never leaves an unredacted transcript there. The temp name keeps a half-written copy from looking final.
function publishRedacted(raw, final, secrets) {
  if (!fs.existsSync(raw)) fs.writeFileSync(raw, '');
  redactFile(raw, secrets);
  const tmp = `${final}.tmp`;
  fs.copyFileSync(raw, tmp);
  fs.renameSync(tmp, final);
}

// Run one cell inside its private work root; redact secrets from the recorded files before grading them.
async function runInSandbox(cell, ctx, dir, workRoot) {
  const { work, pluginDir } = prepareWork(cell, ctx, workRoot);
  const home = prepareHome(cell, ctx, workRoot);
  const resolvConf = ctx.env.hostNetwork ? null : writeResolvConf(path.join(workRoot, 'resolv.conf'));
  const runCell = { ...cell, work, home, pluginDir, resolvConf, prompt: TASKS[cell.task].prompt, model: ctx.model };
  const invocation = ctx.host.buildInvocation(runCell, ctx.env);
  const transcript = path.join(dir, 'transcript.jsonl');
  const stderrPath = path.join(dir, 'stderr.txt');
  const rawDir = path.join(workRoot, 'raw');
  fs.mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const rawTranscript = path.join(rawDir, 'transcript.jsonl');
  const rawStderr = path.join(rawDir, 'stderr.txt');
  const started = Date.now();
  const exit = await ctx.spawner({
    argv: invocation.argv, env: childEnv(ctx.processEnv, invocation.env), cwd: work, cell,
    stdoutPath: rawTranscript, stderrPath: rawStderr, timeoutMs: (ctx.env.timeoutSec || 240) * 1000 + 30000,
    net: netOption(ctx.env),
  });
  publishRedacted(rawTranscript, transcript, ctx.secrets);
  publishRedacted(rawStderr, stderrPath, ctx.secrets);
  const { trace, result, upstreamRead } = gradeTranscript(cell, ctx, fs.readFileSync(transcript, 'utf8'), checkWork(work, cell.task));
  const infra = Boolean(exit.spawnError) || Boolean(exit.timedOut) || !trace.result;
  return {
    id: cellId(cell), arm: cell.arm, task: cell.task, rep: cell.rep,
    exitCode: exit.code, timedOut: exit.timedOut, wallMs: Date.now() - started,
    costUSD: result.costUSD || 0, transcriptSha256: sha256(transcript), infraFailure: infra, grade: result,
    ...(upstreamRead ? { upstreamRead: true } : {}),
  };
}

// Parse a transcript, grade it and apply the upstream-read check: one path for a new cell and for a resumed one.
function gradeTranscript(cell, ctx, text, workCheck) {
  const trace = ctx.host.parseTranscript(text);
  const graded = grade(cell.task, trace, { sources: ctx.sources[cell.task], workCheck });
  const upstreamRead = readsUpstream(trace);
  return { trace, result: upstreamRead ? { ...graded, pass: false } : graded, upstreamRead };
}

// A finished cell whose transcript still matches its recorded hash is graded again. The work tree is gone, so a task
// graded on it keeps its recorded grade and only the upstream check applies. meta.json is written when something changed.
function regrade(recorded, cell, ctx, dir, metaFile) {
  const transcript = path.join(dir, 'transcript.jsonl');
  if (!fs.existsSync(transcript) || sha256(transcript) !== recorded.transcriptSha256) return recorded;
  const { result, upstreamRead } = gradeTranscript(cell, ctx, fs.readFileSync(transcript, 'utf8'), null);
  const next = { ...recorded, grade: hasWorkCheck(cell.task) ? { ...recorded.grade, pass: recorded.grade.pass && !upstreamRead } : result };
  delete next.upstreamRead;
  if (upstreamRead) next.upstreamRead = true;
  if (JSON.stringify(next) === JSON.stringify(recorded)) return recorded;
  fs.writeFileSync(metaFile, JSON.stringify(next, null, 2));
  return next;
}

// Returns the recorded meta. An existing meta.json means the cell is done (resume), except infrastructure failures, which are retried.
async function executeCell(cell, ctx) {
  const dir = cellDir(ctx.outDir, cell);
  const metaFile = path.join(dir, 'meta.json');
  if (fs.existsSync(metaFile)) {
    const recorded = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (!recorded.infraFailure) return regrade(recorded, cell, ctx, dir, metaFile);
  }
  fs.mkdirSync(dir, { recursive: true });
  const workRoot = path.join(ctx.workBase, `${cell.arm}_${cell.task}_r${cell.rep}`);
  fs.rmSync(workRoot, { recursive: true, force: true });
  fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  let meta;
  try {
    meta = await runInSandbox(cell, ctx, dir, workRoot);
  } catch (err) {
    meta = failedMeta(cell, err.message);
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
  return meta;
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
