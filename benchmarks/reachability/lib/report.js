'use strict';

// Per-arm aggregation from the recorded cells, verdicts, and the JSON/Markdown report.
const fs = require('node:fs');
const path = require('node:path');
const { coveringTasksForSection, describeSectionCoverage } = require('./section-coverage');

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
  let upstreamRead = 0;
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
      if (meta.upstreamRead) upstreamRead += 1;
      if (meta.infraFailure) infraFailed.push(`${task}_r${rep}`);
      transcripts.push({ cell: `${task}_r${rep}`, sha256: meta.transcriptSha256 });
    }
    tasks[task].readAuthoritative = readAuth[task];
  }
  const incomplete = Object.values(tasks).some((t) => t.cells < n);
  return { tasks, transcripts, incomplete, infraFailed, upstreamRead, costUSD: Number(cost.toFixed(4)) };
}

const driftedTasks = (tasks, n) => Object.entries(tasks).filter(([, t]) => t.cells < n || t.pass < n).map(([id]) => id);

function taskCell(t) {
  return `${t.pass}/${t.n}${t.cells < t.n ? ` (${t.cells} run)` : ''}`;
}

function installedDiffLines(arms) {
  const listed = arms.filter((arm) => arm.installedDiff?.length);
  if (!listed.length) return [];
  return ['', '## Installed files that differ from the baseline', '',
    ...listed.flatMap((arm) => [`### ${arm.id}`, '', ...arm.installedDiff.map((file) => `- ${file}`), ''])];
}

// One sentence for the console and the report.
function notDeliveredNotice(host, { id, file, section, removed }) {
  return `${id}: not delivered on ${host} (${section ? `${file}, section "${section}"` : removed})`;
}

function notDeliveredLines({ host, notDelivered = [] }) {
  if (!notDelivered.length) return [];
  return ['', `## Arms not delivered on ${host}`, '', ...notDelivered.map((arm) => `- ${notDeliveredNotice(host, arm)}`)];
}

function renderMarkdown(report, coverage = { files: {} }) {
  const rows = report.arms.map((arm) => {
    const covering = arm.section
      ? coveringTasksForSection(arm.section, coverage, { host: report.host, tasks: Object.keys(arm.tasks) })
      : arm.coveringTasks || [];
    return { arm, covering };
  });
  const sharedSections = new Map();
  for (const row of rows.filter(({ arm }) => arm.section && arm.verdict === 'removable')) {
    const declaredTasks = row.covering.filter((task) => task !== coverage.negativeControl);
    const shared = rows.filter((other) => other !== row && other.arm.section && other.arm.verdict === 'removable'
      && other.covering.some((task) => task !== coverage.negativeControl && declaredTasks.includes(task)));
    if (shared.length) sharedSections.set(row.arm.id, shared.map(({ arm }) => `${arm.section.fileKey}: ${arm.section.heading}`));
  }
  const lines = [
    `# Reachability report: ${report.host} / ${report.model}`,
    '',
    `Mode: ${report.mode}. Baseline: ${report.baseline.ref} (${report.baseline.sha}). n=${report.n}. Cost: USD ${report.totalCostUSD}.`,
    `Baseline calibration: **${report.baseline.verdict}**${report.baseline.drifted.length ? ` (drifted: ${report.baseline.drifted.join(', ')})` : ''}.`,
    '',
    '| arm | removed | verdict | covering tasks | section coverage | shared with | tasks (correct/n) |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const { arm, covering } of rows) {
    const cells = Object.entries(arm.tasks).map(([id, t]) => `${id} ${taskCell(t)}`).join(', ');
    const flag = `${arm.incomplete ? ' (incomplete)' : ''}${arm.upstreamRead > 0 ? ` (upstream read ${arm.upstreamRead})` : ''}`;
    const removed = arm.section ? arm.heading : arm.line ? `\`${arm.line.replace(/\|/g, '\\|')}\`` : arm.ref || '';
    const sectionCoverage = arm.section ? describeSectionCoverage(arm.section, coverage) : '-';
    const shared = (sharedSections.get(arm.id) || []).join(', ') || '-';
    lines.push(`| ${arm.id} | ${removed} | **${arm.verdict}**${flag} | ${covering.join(', ') || '-'} | ${sectionCoverage} | ${shared} | ${cells} |`);
  }
  lines.push(...notDeliveredLines(report), ...installedDiffLines(report.arms));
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

module.exports = { coveringTasks, verdictFor, collectArm, driftedTasks, notDeliveredNotice, renderMarkdown, writeReport };
