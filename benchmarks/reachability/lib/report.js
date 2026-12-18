'use strict';

// Per-arm aggregation from the recorded cells, verdicts, and the JSON/Markdown report.
const fs = require('node:fs');
const path = require('node:path');
const { coveringTasksForSection } = require('./section-coverage');

// Match named paths to source entries, which may use either full paths or their suffixes.
function coveringTasks(line, taskIds, sources) {
  const tokens = [...line.matchAll(/`([^`]+)`/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean);
  return taskIds.filter((id) => (sources[id] || []).some((source) => tokens.some((token) => token.includes(source) || source === token || source.endsWith(`/${token}`))));
}

// A passing run supports removal only when at least one executed task covers the line.
function verdictFor(tasks, n, covering) {
  if (!covering.length) return 'untested';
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

function renderMarkdown(report, coverage = { files: {} }) {
  const lines = [
    `# Reachability report: ${report.host} / ${report.model}`,
    '',
    `Mode: ${report.mode}. Baseline: ${report.baseline.ref} (${report.baseline.sha}). n=${report.n}. Cost: USD ${report.totalCostUSD}.`,
    `Baseline calibration: **${report.baseline.verdict}**${report.baseline.drifted.length ? ` (drifted: ${report.baseline.drifted.join(', ')})` : ''}.`,
    '',
    '| arm | removed | verdict | covering tasks | tasks (correct/n) |',
    '|---|---|---|---|---|',
  ];
  for (const arm of report.arms) {
    const cells = Object.entries(arm.tasks).map(([id, t]) => `${id} ${taskCell(t)}`).join(', ');
    const flag = arm.incomplete ? ' (incomplete)' : '';
    const removed = arm.section ? arm.heading : arm.line ? `\`${arm.line.replace(/\|/g, '\\|')}\`` : arm.ref || '';
    const covering = arm.section
      ? coveringTasksForSection(arm.section, coverage, { host: report.host, tasks: Object.keys(arm.tasks) })
      : arm.coveringTasks || [];
    lines.push(`| ${arm.id} | ${removed} | **${arm.verdict}**${flag} | ${covering.join(', ') || '-'} | ${cells} |`);
  }
  lines.push('', '## Transcript hashes (sha256)', '');
  for (const arm of [report.baseline, ...report.arms]) {
    lines.push(`### ${arm.id}`, '');
    for (const t of arm.transcripts) lines.push(`- ${t.cell}: ${t.sha256}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function writeReport(outDir, report, coverage) {
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'report.md'), renderMarkdown(report, coverage));
}

module.exports = { coveringTasks, verdictFor, collectArm, driftedTasks, renderMarkdown, writeReport };
