'use strict';

// Per-arm aggregation from the recorded cells, verdicts, and the JSON/Markdown report.
const fs = require('node:fs');
const path = require('node:path');

// Decision rule (issue 1731, Q29): removable only if every task is correct on every one of n runs.
function verdictFor(tasks, n) {
  const entries = Object.values(tasks);
  if (entries.length === 0) return 'keep';
  return entries.every((t) => t.cells === n && t.pass === n) ? 'removable' : 'keep';
}

// Aggregate the cells recorded for one arm: per-task counts and transcript hashes.
function collectArm(outDir, armId, taskIds, n) {
  const tasks = {};
  const transcripts = [];
  const readAuth = {};
  let cost = 0;
  const infraFailed = [];
  for (const task of taskIds) {
    tasks[task] = { n, cells: 0, pass: 0 };
    readAuth[task] = 0;
    for (let rep = 1; rep <= n; rep += 1) {
      const metaFile = path.join(outDir, armId, `${task}_r${rep}`, 'meta.json');
      if (!fs.existsSync(metaFile)) continue;
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      tasks[task].cells += 1;
      if (meta.grade.pass) tasks[task].pass += 1;
      if (meta.grade.readAuthoritativeBeforeAnswer) readAuth[task] += 1;
      cost += meta.costUSD || 0;
      if (meta.infraFailure) infraFailed.push(`${task}_r${rep}`);
      transcripts.push({ cell: `${task}_r${rep}`, sha256: meta.transcriptSha256 });
    }
    tasks[task].readAuthoritative = readAuth[task];
  }
  const incomplete = Object.values(tasks).some((t) => t.cells < n);
  return { tasks, transcripts, incomplete, infraFailed, costUSD: Number(cost.toFixed(4)) };
}

const driftedTasks = (tasks, n) => Object.entries(tasks).filter(([, t]) => t.cells < n || t.pass < n).map(([id]) => id);

function taskCell(t) {
  return `${t.pass}/${t.n}${t.cells < t.n ? ` (${t.cells} run)` : ''}`;
}

function renderMarkdown(report) {
  const lines = [
    `# Reachability report: ${report.host} / ${report.model}`,
    '',
    `Mode: ${report.mode}. Baseline: ${report.baseline.ref} (${report.baseline.sha}). n=${report.n}. Cost: USD ${report.totalCostUSD}.`,
    `Baseline calibration: **${report.baseline.verdict}**${report.baseline.drifted.length ? ` (drifted: ${report.baseline.drifted.join(', ')})` : ''}.`,
    '',
    '| arm | removed line | verdict | tasks (correct/n) |',
    '|---|---|---|---|',
  ];
  for (const arm of report.arms) {
    const cells = Object.entries(arm.tasks).map(([id, t]) => `${id} ${taskCell(t)}`).join(', ');
    const flag = arm.incomplete ? ' (incomplete)' : '';
    lines.push(`| ${arm.id} | ${arm.line ? `\`${arm.line.replace(/\|/g, '\\|')}\`` : arm.ref || ''} | **${arm.verdict}**${flag} | ${cells} |`);
  }
  lines.push('', '## Transcript hashes (sha256)', '');
  for (const arm of [report.baseline, ...report.arms]) {
    lines.push(`### ${arm.id}`, '');
    for (const t of arm.transcripts) lines.push(`- ${t.cell}: ${t.sha256}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function writeReport(outDir, report) {
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'report.md'), renderMarkdown(report));
}

module.exports = { verdictFor, collectArm, driftedTasks, renderMarkdown, writeReport };
