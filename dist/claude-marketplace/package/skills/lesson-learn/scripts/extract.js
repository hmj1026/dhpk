#!/usr/bin/env node
'use strict';

// Deterministic first pass for the lesson-learn skill: walk Claude Code and
// Codex session logs in a date window and write a small candidate file of
// correction/reminder prompts and tool errors, with secrets redacted.
//
//   node extract.js --since YYYY-MM-DD --until YYYY-MM-DD --out DIR
//        [--claude-root DIR] [--codex-root DIR] [--exclude-project NAME ...]
//        [--max-excerpt N]
//
// Writes DIR/sessions.jsonl and DIR/candidates.jsonl and prints a JSON summary.
// Exit 2 on a usage error.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readClaudeSession, readCodexRollout, listSessionFiles } = require('./lib/transcript-reader');

const OBSERVER_MARKER = 'claude-mem-observer-sessions';
const DEFAULT_MAX_EXCERPT = 400;

const SIGNALS = [
  { name: 'subagent', re: /子代理|sub-?agent/i },
  { name: 'dispatch', re: /派(?:發|送|給)/ },
  { name: 'agent', re: /\bagents?\b/i },
  { name: 'negation', re: /不要|別/ },
  { name: 'wrong', re: /錯|\bwrong\b/i },
  { name: 'redo', re: /重來|\bagain\b|\binstead\b/i },
  { name: 'why', re: /為什麼|\bwhy did\b/i },
  { name: 'stop', re: /\bstop\b|停/i },
  { name: 'forgot', re: /忘了|\bforgot\b/i },
  { name: 'remind', re: /提醒|\bremind/i },
];

const REDACTIONS = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+\S+/g,
  /password=\S+/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];

function redact(text) {
  return REDACTIONS.reduce((acc, re) => acc.replace(re, '[REDACTED]'), String(text));
}

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { excludeProjects: [], maxExcerpt: DEFAULT_MAX_EXCERPT };
  const takesValue = new Set(['--since', '--until', '--out', '--project', '--claude-root', '--codex-root', '--exclude-project', '--max-excerpt']);
  for (let i = 0; i < argv.length; i += 1) {
    const eq = argv[i].indexOf('=');
    const flag = eq === -1 ? argv[i] : argv[i].slice(0, eq);
    if (!takesValue.has(flag)) throw new UsageError(`unknown option "${flag}"`);
    let value;
    if (eq === -1) {
      value = argv[i + 1];
      i += 1;
    } else {
      value = argv[i].slice(eq + 1);
    }
    if (value === undefined || value === '' || value.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    if (flag === '--exclude-project') opts.excludeProjects.push(value);
    else if (flag === '--max-excerpt') opts.maxExcerpt = Number(value);
    else opts[flag.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value;
  }
  const dateRe = /^\d{4}-\d{2}-\d{2}/;
  for (const key of ['since', 'until', 'out']) {
    if (!opts[key]) throw new UsageError(`--${key} is required`);
  }
  if (!dateRe.test(opts.since) || !dateRe.test(opts.until)) throw new UsageError('--since/--until must be ISO dates');
  if (!Number.isInteger(opts.maxExcerpt) || opts.maxExcerpt < 1) throw new UsageError('--max-excerpt must be a positive integer');
  opts.claudeRoot = opts.claudeRoot || path.join(os.homedir(), '.claude', 'projects');
  opts.codexRoot = opts.codexRoot || path.join(os.homedir(), '.codex', 'sessions');
  return opts;
}

function matchedSignals(text) {
  return SIGNALS.filter((signal) => signal.re.test(text)).map((signal) => signal.name);
}

function countKinds(events) {
  const counts = {};
  for (const event of events) counts[event.kind] = (counts[event.kind] || 0) + 1;
  return counts;
}

function sessionIdOf(file) {
  return path.basename(file).replace(/\.jsonl$/, '');
}

function candidatesFor(item, events, maxExcerpt) {
  const out = [];
  let agentCalls = 0;
  const base = { host: item.host, project: item.project, sessionId: sessionIdOf(item.file) };
  for (const event of events) {
    if (event.kind === 'agent_call') {
      agentCalls += 1;
      continue;
    }
    const signals = event.kind === 'user_prompt' ? matchedSignals(event.text) : [];
    if (event.kind === 'user_prompt' && signals.length === 0) continue;
    if (event.kind !== 'user_prompt' && event.kind !== 'tool_error') continue;
    out.push({
      ...base,
      ts: event.ts,
      kind: event.kind,
      text: redact(event.text).slice(0, maxExcerpt),
      signals,
      prevAgentCalls: agentCalls,
    });
  }
  return out;
}

function isExcluded(item, opts) {
  if (opts.project && item.project !== opts.project) return true;
  if (opts.excludeProjects.includes(item.project)) return true;
  return item.host === 'claude-code' && item.project.includes(OBSERVER_MARKER);
}

function run(opts) {
  const files = listSessionFiles({
    claudeRoot: opts.claudeRoot,
    codexRoot: opts.codexRoot,
    since: opts.since,
    until: opts.until,
    excludeProjects: opts.excludeProjects,
  }).filter((item) => !isExcluded(item, opts));

  fs.mkdirSync(opts.out, { recursive: true });
  const sessionLines = [];
  const candidateLines = [];
  const skipped = { corruptJson: 0, unknown: 0 };
  let totalRecords = 0;
  for (const item of files) {
    const read = item.host === 'codex' ? readCodexRollout(item.file) : readClaudeSession(item.file);
    totalRecords += read.records;
    skipped.corruptJson += read.skipped.corruptJson;
    skipped.unknown += read.skipped.unknown;
    sessionLines.push(JSON.stringify({
      host: item.host,
      project: item.project,
      sessionId: sessionIdOf(item.file),
      file: item.file,
      counts: countKinds(read.events),
      skipped: read.skipped,
    }));
    for (const candidate of candidatesFor(item, read.events, opts.maxExcerpt)) candidateLines.push(JSON.stringify(candidate));
  }
  const join = (lines) => (lines.length ? `${lines.join('\n')}\n` : '');
  fs.writeFileSync(path.join(opts.out, 'sessions.jsonl'), join(sessionLines));
  fs.writeFileSync(path.join(opts.out, 'candidates.jsonl'), join(candidateLines));
  return {
    sessions: files.length,
    records: totalRecords,
    candidates: candidateLines.length,
    ratio: totalRecords === 0 ? 0 : Number((candidateLines.length / totalRecords).toFixed(4)),
    skipped,
  };
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`extract.js: ${error.message}\nusage: extract.js --since D --until D --out DIR [--claude-root DIR] [--codex-root DIR] [--exclude-project NAME] [--max-excerpt N]\n`);
    return 2;
  }
  process.stdout.write(`${JSON.stringify(run(opts))}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { SIGNALS, redact, parseArgs, run };
