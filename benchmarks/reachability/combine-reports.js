#!/usr/bin/env node
'use strict';

// Combine multiple per-host/per-slice Reachability Eval report.json files into
// one cross-host summary and Combined Verdict Table (strict unanimous removable rule).
const fs = require('node:fs');
const path = require('node:path');

const HELP = `usage: node benchmarks/reachability/combine-reports.js [options] [<out-dir>...]

Combine per-host/per-slice Reachability Eval report.json files into a cross-host
summary and Combined Verdict Table.

options:
  --out-root <dir>      scan immediate subdirectories containing report.json
  --hosts <h1,h2,...>   required host set for unanimous removable verdict
                        (default: sorted union of hosts found in inputs)
  --json                emit JSON instead of Markdown
  --help                this text
`;

function parseArgs(argv) {
  const opts = { dirs: [], outRoot: null, hosts: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--out-root') opts.outRoot = argv[++i];
    else if (a === '--hosts') opts.hosts = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--')) throw new Error(`unknown option: ${a}`);
    else opts.dirs.push(a);
  }
  return opts;
}

function discoverReportFiles(opts) {
  const files = [];
  if (opts.outRoot) {
    const entries = fs.readdirSync(opts.outRoot, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const candidate = path.join(opts.outRoot, e.name, 'report.json');
      if (fs.existsSync(candidate)) files.push(candidate);
    }
  }
  for (const d of opts.dirs) {
    const candidate = d.endsWith('.json') ? d : path.join(d, 'report.json');
    if (!fs.existsSync(candidate)) throw new Error(`report.json not found: ${candidate}`);
    files.push(candidate);
  }
  return [...new Set(files)].sort();
}

function countArmCells(arm) {
  let planned = 0;
  let completed = 0;
  for (const t of Object.values(arm.tasks || {})) {
    planned += t.n || 0;
    completed += t.cells || 0;
  }
  return { planned, completed, infraFailed: (arm.infraFailed || []).length };
}

function combineVerdict(perHost, requiredHosts) {
  const verdicts = requiredHosts.map((h) => perHost[h] || 'not run');
  if (verdicts.length > 0 && verdicts.every((v) => v === 'removable')) return 'removable';
  if (verdicts.some((v) => v === 'keep' || v === 'keep (incomplete)')) return 'keep';
  return 'untested';
}

function combineReports(reports, { requiredHosts = null } = {}) {
  const foundHosts = [...new Set(reports.map((r) => r.host))].sort();
  const hosts = requiredHosts && requiredHosts.length ? requiredHosts : foundHosts;

  const hostSummary = Object.fromEntries(hosts.map((h) => [h, {
    host: h,
    models: new Set(),
    shas: new Set(),
    slices: 0,
    baselineVerdicts: new Set(),
    planned: 0,
    completed: 0,
    infraFailed: 0,
    costUSD: 0,
  }]));

  const sections = new Map();

  for (const report of reports) {
    if (!hostSummary[report.host]) {
      hostSummary[report.host] = {
        host: report.host, models: new Set(), shas: new Set(), slices: 0,
        baselineVerdicts: new Set(), planned: 0, completed: 0, infraFailed: 0, costUSD: 0,
      };
    }
    const hs = hostSummary[report.host];
    hs.slices += 1;
    if (report.model) hs.models.add(report.model);
    if (report.baseline?.sha) hs.shas.add(report.baseline.sha.slice(0, 12));
    if (report.baseline?.verdict) hs.baselineVerdicts.add(report.baseline.verdict);
    hs.costUSD = Number((hs.costUSD + (report.totalCostUSD || 0)).toFixed(4));

    const baseCounts = countArmCells(report.baseline || {});
    hs.planned += baseCounts.planned;
    hs.completed += baseCounts.completed;
    hs.infraFailed += baseCounts.infraFailed;

    for (const arm of report.arms || []) {
      const c = countArmCells(arm);
      hs.planned += c.planned;
      hs.completed += c.completed;
      hs.infraFailed += c.infraFailed;

      const file = arm.file || arm.section?.file || '-';
      const heading = arm.heading || arm.section?.heading || arm.id;
      const key = `${file}::${heading}`;
      if (!sections.has(key)) {
        sections.set(key, {
          key, file, heading,
          coveringTasks: new Set(),
          perHost: {},
        });
      }
      const entry = sections.get(key);
      for (const t of arm.coveringTasks || []) entry.coveringTasks.add(t);
      const cellVerdict = arm.incomplete ? `${arm.verdict} (incomplete)` : arm.verdict;
      // Preserve strictest verdict if a section appears in multiple slices for the same host.
      const prev = entry.perHost[report.host];
      if (!prev || prev === 'untested' || (prev === 'removable' && cellVerdict !== 'removable')) {
        entry.perHost[report.host] = cellVerdict;
      }
    }
  }

  const hostRows = hosts.map((h) => {
    const hs = hostSummary[h];
    return {
      host: h,
      models: [...hs.models],
      shas: [...hs.shas],
      slices: hs.slices,
      baseline: hs.slices === 0 ? 'not run' : [...hs.baselineVerdicts].join(', '),
      planned: hs.planned,
      completed: hs.completed,
      infraFailed: hs.infraFailed,
      costUSD: hs.costUSD,
    };
  });

  const sectionRows = [...sections.values()].map((s) => {
    const perHost = Object.fromEntries(hosts.map((h) => [h, s.perHost[h] || 'not run']));
    return {
      file: s.file,
      heading: s.heading,
      coveringTasks: [...s.coveringTasks].sort(),
      perHost,
      combined: combineVerdict(perHost, hosts),
    };
  });

  const removable = sectionRows.filter((r) => r.combined === 'removable');
  return { hosts, hostRows, sectionRows, removable, judgeModel: 'none (deterministic graders only)' };
}

function renderCombinedMarkdown(result) {
  const lines = [
    '# Combined Reachability Eval Report',
    '',
    `Hosts required for unanimous \`removable\`: ${result.hosts.join(', ')}. Judge model: ${result.judgeModel}.`,
    '',
    '## Host summary (intention-to-treat)',
    '',
    '| host | model | baseline | slices | completed / planned | infra failed | cost (USD) | sha |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const h of result.hostRows) {
    lines.push(`| ${h.host} | ${h.models.join(', ') || '-'} | ${h.baseline} | ${h.slices} | ${h.completed} / ${h.planned} | ${h.infraFailed} | ${h.costUSD} | ${h.shas.join(', ') || '-'} |`);
  }

  lines.push('', '## Combined verdict table', '');
  if (result.sectionRows.length === 0) {
    lines.push('No section arms present in the supplied reports (calibration-only reports).');
  } else {
    const header = ['file', 'section', ...result.hosts, 'combined'];
    lines.push(`| ${header.join(' | ')} |`);
    lines.push(`|${header.map(() => '---').join('|')}|`);
    for (const s of result.sectionRows) {
      const cells = [s.file, s.heading.replace(/\|/g, '\\|'), ...result.hosts.map((h) => s.perHost[h]), `**${s.combined}**`];
      lines.push(`| ${cells.join(' | ')} |`);
    }
  }

  lines.push('', '## Removable candidates', '');
  if (result.removable.length === 0) {
    lines.push('None — no section is `removable` across all required hosts.');
  } else {
    for (const r of result.removable) {
      const scope = r.file.includes('flow-drive') ? 'flow-drive' : 'flow-guide';
      lines.push(`- \`refactor(${scope}): delete section "${r.heading}" from ${r.file}\` (covering: ${r.coveringTasks.join(', ') || '-'})`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) { process.stdout.write(HELP); return 0; }
  const files = discoverReportFiles(opts);
  if (files.length === 0) throw new Error('no report.json files found; pass <out-dir>... or --out-root <dir>');
  const reports = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  const combined = combineReports(reports, { requiredHosts: opts.hosts });
  process.stdout.write(opts.json ? `${JSON.stringify(combined, null, 2)}\n` : renderCombinedMarkdown(combined));
  return 0;
}

if (require.main === module) {
  try { process.exit(main()); } catch (err) {
    process.stderr.write(`combine-reports: ${err.message}\n`);
    process.exit(1);
  }
}

module.exports = { parseArgs, discoverReportFiles, combineVerdict, combineReports, renderCombinedMarkdown };
