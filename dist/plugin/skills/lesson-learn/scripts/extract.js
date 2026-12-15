#!/usr/bin/env node
'use strict';

// dhpk-stage-ids: parse_args, list_sessions, read_events, select_candidates, redact_excerpts, write_outputs

// Deterministic first pass for the lesson-learn skill: walk Claude Code and
// Codex session logs in a date window and write a small candidate file of
// correction/reminder prompts and tool errors, with secrets redacted.
//
//   node extract.js --since YYYY-MM-DD --until YYYY-MM-DD --out DIR
//        [--claude-root DIR] [--codex-root DIR] [--exclude-project NAME ...]
//        [--project NAME] [--max-excerpt N]
//   node extract.js --session ID --out DIR
//        [--claude-root DIR] [--codex-root DIR] [--exclude-project NAME ...]
//        [--project NAME] [--max-excerpt N]
//
// Writes DIR/sessions.jsonl and DIR/candidates.jsonl and prints a JSON summary.
// Exit 2 on a usage error.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readClaudeSession, readCodexRollout, listSessionFiles, parseWindowBound } = require('./lib/transcript-reader');
const { trackGuardBlocks, summarizeGuardBlocks } = require('./lib/guard-blocks');

const OBSERVER_MARKER = 'claude-mem-observer-sessions';
const DEFAULT_MAX_EXCERPT = 400;

const SIGNALS = [
  { name: 'subagent', re: /子代理|sub-?agent/i },
  { name: 'dispatch', re: /派(?:發|送|給)/ },
  { name: 'agent', re: /\bagents?\b/i },
  { name: 'negation', re: /不要|別再/ },
  { name: 'wrong', re: /不對|搞錯|錯了|\bwrong\b/i },
  { name: 'redo', re: /重來|\bagain\b|\binstead\b/i },
  { name: 'why', re: /為什麼|\bwhy did\b/i },
  { name: 'stop', re: /\bstop\b|停止|先停/i },
  { name: 'forgot', re: /忘了|\bforgot\b/i },
  { name: 'remind', re: /提醒|\bremind/i },
];

const MASK = '[REDACTED]';
const PREFIXED = 'sk-ant-|sk-|ghp_|github_pat_|gh[osur]_|xox[abprs]-|AKIA|AIza|npm_|eyJ';

// Order matters: structured credentials first, then generic assignments, then
// emails. Each entry is [pattern, replacement].
const REDACTIONS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${MASK}@`],
  [/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, MASK],
  [/github_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/gh[opsur]_[A-Za-z0-9]{20,}/g, MASK],
  [/xox[abprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/sk-ant-[A-Za-z0-9_-]+/g, MASK],
  [/sk-[A-Za-z0-9_-]{16,}/g, MASK],
  [/sk_(?:live|test)_[A-Za-z0-9]{8,}/g, MASK],
  [/npm_[A-Za-z0-9]{20,}/g, MASK],
  [/AIza[0-9A-Za-z_-]{20,}/g, MASK],
  [/AKIA[0-9A-Z]{16}/g, MASK],
  [/\bbearer\s+\S+/gi, MASK],
  [/\bbasic\s+(?=[A-Za-z0-9+/]*(?:[0-9+/]|[A-Z][a-z0-9+/]*[A-Z]))[A-Za-z0-9+/]{8,}=*/gi, MASK],
  [/\b[\w-]*(?:api[_-]?key|secret|token|passw(?:or)?d|authorization)[\w-]*["']?\s*[:=]\s*["']?[^\s"',;]+["']?/gi, MASK],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, MASK],
  // A prefixed secret cut off by truncation at the end of the string.
  [new RegExp(`(?:${PREFIXED})[A-Za-z0-9_.-]*$`), MASK],
];

function redact(text) {
  return REDACTIONS.reduce((acc, [re, replacement]) => acc.replace(re, replacement), String(text));
}

class UsageError extends Error {}

function isCalendarDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [y, m, d] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function parseArgs(argv) {
  const opts = { excludeProjects: [], maxExcerpt: DEFAULT_MAX_EXCERPT };
  const takesValue = new Set(['--since', '--until', '--session', '--out', '--project', '--claude-root', '--codex-root', '--exclude-project', '--max-excerpt']);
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
  if (!opts.out) throw new UsageError('--out is required');
  if (opts.session) {
    if (opts.since || opts.until) throw new UsageError('--session cannot be combined with --since or --until');
    if (opts.session === 'current') throw new UsageError('--session current is inspected from the active conversation without extract.js');
  } else {
    for (const key of ['since', 'until']) {
      if (!opts[key]) throw new UsageError(`--${key} is required`);
      if (!isCalendarDate(opts[key])) throw new UsageError(`--${key} must be a valid YYYY-MM-DD date`);
    }
    if (opts.since > opts.until) throw new UsageError('--since must not be after --until');
  }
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

function candidatesFor(item, events, maxExcerpt, select) {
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
    const fields = select(event);
    if (fields === null) continue;
    out.push({
      ...base,
      ts: event.ts,
      kind: event.kind,
      text: redact(event.text).slice(0, maxExcerpt),
      signals,
      prevAgentCalls: agentCalls,
      ...fields,
    });
  }
  return out;
}

// --project matches the stored project name, or a Claude dir whose encoded
// name ends with "-<project>" (Claude encodes a path as dash-joined segments).
function matchesProject(item, project) {
  if (item.project === project) return true;
  return item.host === 'claude-code' && item.project.endsWith(`-${project}`);
}

function matchesSession(item, sessionQuery) {
  const id = sessionIdOf(item.file);
  if (id === sessionQuery) return true;
  return sessionQuery.length >= 6 && (id.startsWith(sessionQuery) || id.endsWith(sessionQuery));
}

function isExcluded(item, opts) {
  if (opts.project && !matchesProject(item, opts.project)) return true;
  if (opts.session && !matchesSession(item, opts.session)) return true;
  if (opts.excludeProjects.includes(item.project)) return true;
  return item.host === 'claude-code' && item.project.includes(OBSERVER_MARKER);
}

function writePrivate(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function run(opts) {
  const hasSession = Boolean(opts.session);
  const from = hasSession ? null : parseWindowBound(opts.since, false);
  const to = hasSession ? null : parseWindowBound(opts.until, true);
  const files = listSessionFiles({
    claudeRoot: opts.claudeRoot,
    codexRoot: opts.codexRoot,
    ...(hasSession ? {} : { since: opts.since, until: opts.until }),
    excludeProjects: opts.excludeProjects,
    includeAllClaude: true,
  }).filter((item) => !isExcluded(item, opts));

  fs.mkdirSync(opts.out, { recursive: true });
  const firstByCall = new Map();
  const sessions = [];
  const candidates = [];
  for (const item of files) {
    const includeOrdinary = hasSession ? true : (item.mtimeMs >= from && item.mtimeMs <= to);
    const tracker = item.host === 'claude-code' ? trackGuardBlocks() : null;
    const read = tracker ? readClaudeSession(item.file, tracker.observe) : readCodexRollout(item.file);
    const blocks = tracker?.blocks();
    const rows = candidatesFor(item, read.events, opts.maxExcerpt, (event) => {
      const block = blocks?.events.get(event);
      if (!block || !Number.isFinite(block.timestamp)) return includeOrdinary ? {} : null;
      const first = firstByCall.get(block.callId);
      if ((to !== null && block.timestamp > to) || (first !== undefined && first <= block.timestamp)) return null;
      // Files arrive in existing session order. Keep the first event at a tie.
      firstByCall.set(block.callId, block.timestamp);
      if (from !== null && block.timestamp < from) return null;
      return { guardBlock: {
        callId: block.callId,
        reason: block.reason,
        target: block.target === null ? null : redact(block.target).slice(0, opts.maxExcerpt),
        ...blocks.outcomeFor(block),
      } };
    });
    for (const candidate of rows) candidates.push({ file: item.file, candidate });
    if (includeOrdinary || rows.length > 0) {
      sessions.push({
        includeOrdinary,
        records: read.records,
        line: {
          host: item.host,
          project: item.project,
          sessionId: sessionIdOf(item.file),
          file: item.file,
          counts: countKinds(read.events),
          skipped: read.skipped,
          ...(read.error ? { error: read.error } : {}),
        },
      });
    }
  }
  const guardSessions = new Set();
  const retained = [];
  for (const { file, candidate } of candidates) {
    if (candidate.guardBlock) {
      if (Date.parse(candidate.ts) !== firstByCall.get(candidate.guardBlock.callId)) continue;
      guardSessions.add(file);
    }
    retained.push(candidate);
  }
  const sessionLines = [];
  const skipped = { corruptJson: 0, unknown: 0, unreadable: 0 };
  let totalRecords = 0;
  for (const { includeOrdinary, records, line } of sessions) {
    if (!includeOrdinary && !guardSessions.has(line.file)) continue;
    totalRecords += records;
    skipped.corruptJson += line.skipped.corruptJson;
    skipped.unknown += line.skipped.unknown;
    if (line.error) skipped.unreadable += 1;
    sessionLines.push(JSON.stringify(line));
  }
  const join = (lines) => (lines.length ? `${lines.join('\n')}\n` : '');
  writePrivate(path.join(opts.out, 'sessions.jsonl'), join(sessionLines));
  writePrivate(path.join(opts.out, 'candidates.jsonl'), join(retained.map(candidate => JSON.stringify(candidate))));
  return {
    sessions: sessionLines.length,
    records: totalRecords,
    candidates: retained.length,
    ratio: totalRecords === 0 ? 0 : Number((retained.length / totalRecords).toFixed(4)),
    skipped,
    guardBlocks: summarizeGuardBlocks(retained),
  };
}

function main(argv) {
  let opts;
  let summary;
  try {
    opts = parseArgs(argv);
    summary = run(opts);
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof TypeError)) throw error;
    process.stderr.write(`extract.js: ${error.message}\nusage: extract.js (--since D --until D | --session ID) --out DIR [--project NAME] [--claude-root DIR] [--codex-root DIR] [--exclude-project NAME] [--max-excerpt N]\n`);
    return 2;
  }
  if (opts.project && summary.sessions === 0) {
    process.stderr.write(`extract.js: warning: no sessions matched --project "${opts.project}"\n`);
  }
  if (opts.session && summary.sessions === 0) {
    process.stderr.write(`extract.js: warning: no sessions matched --session "${opts.session}"\n`);
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { SIGNALS, redact, parseArgs, run };
