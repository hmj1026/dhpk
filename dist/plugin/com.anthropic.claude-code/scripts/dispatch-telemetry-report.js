#!/usr/bin/env node
'use strict';

// Read-only report over local Claude Code session logs: which model@effort each
// subAgent dispatch actually ran on, what it cost, and where that differs from
// the agent definition frontmatter. Part of #1295 Phase 0 (issue #1296).
//
//   node scripts/dispatch-telemetry-report.js [--root DIR] [--since T] [--until T]
//        [--project SUBSTR] [--agents-dir DIR] [--host LABEL] [--json]
//   node scripts/dispatch-telemetry-report.js --merge FILE [--merge FILE ...] [--json]
//   node scripts/dispatch-telemetry-report.js --dispatch TOOL_USE_ID [--root DIR] [--project SUBSTR] [--json]
//   node scripts/dispatch-telemetry-report.js --help
//
// Single dispatch (#1659): `--dispatch` looks up the subagent whose meta
// toolUseId equals the parent Agent call id and prints the Host-recorded
// `Model/effort: <model|UNKNOWN> / <effort|UNKNOWN>` (first value in its
// transcript) plus the `Requested (Agent call)` model/effort from the meta
// (`omitted` when absent). Not found: stderr message, exit 1. It cannot be
// combined with --merge, --since, --until or --host (exit 64).
//
// Multi-host merge (#1335): transcripts never leave a host. Each host runs the
// report with `--json --host LABEL` (pass absolute times with a zone, e.g.
// `--since 2026-11-12T07:33Z`, so every host reports the same window) and the
// per-host JSON files are combined with repeatable `--merge FILE`.
//   * --host LABEL names the host in the JSON (`host`). It must match
//     ^[A-Za-z0-9._@:-]{1,64}$; os.hostname() is never read. Without --host the
//     JSON carries `host: null` and cannot be merged. A report also carries
//     `schemaVersion: 2` and `declaredTiersDigest`, the sha256 of the sorted
//     declared tiers (agent, model, effort) loaded from --agents-dir; no path.
//   * --merge cannot be combined with --root, --since, --until, --project or
//     --agents-dir (usage error, exit 64); --host and --json are accepted, and
//     --host is ignored because a merged report has no single host.
//   * Rejected with exit 1: an input that is unreadable, not a JSON object, or
//     lacks schemaVersion 2 or a valid host; a repeated host; differing
//     window.since, window.until, window.timezone, or pricing (compared deeply).
//   * byAgent groups by agentType+model+effort and sums count, every usage
//     field, estimatedCost and each estimatedCostBreakdown field. Cost is never
//     recomputed (the JSON has no per-turn data, and the Haiku long-prompt rate
//     depends on single-turn size); one unknown contributor makes the merged
//     group "unknown". costTotals.unpricedGroups is recounted on merged groups.
//     costTotals (other fields), callOverrides, skipped, noDeclaredTier and every
//     generalPurpose counter (buckets, byModel, byTrigger included) are summed.
//   * Every input must be structurally complete, else exit 1: `window` owns
//     since, until and timezone (string or null); costTotals and every priced
//     byAgent estimatedCostBreakdown carry finite input, output, cacheRead,
//     cacheWrite5m, cacheWrite1h and total; every byAgent group carries finite
//     values for all six usage fields. Error messages never echo input key names.
//   * Merged costTotals and byAgent costs sum each host's already-rounded (6 dp)
//     values, so a merged total can differ from a single-host total by at most
//     hosts x 5e-7.
//   * Every mismatch gains `host` (agentId is unique only per host); only the
//     known mismatch fields are kept, any other key is dropped.
//   * Output adds `sources[]` ({host, declaredTiersDigest, skippedTotal}, in
//     input order) and `declaredTiers`: "consistent" when every digest is equal,
//     "mixed" when they differ (the merge still happens). Text output adds one
//     `sources:` line.
//
// Oversized dispatches (#1336): a dispatch is flagged when its assistant turn
// count (de-duplicated by message id) exceeds 120 or its peak prompt proxy
// (largest input + cache read + cache write of any turn with usage; not the
// context window) exceeds 200000 tokens. A turn whose message.usage is missing
// or lacks any of those three numeric fields counts in `usageMissingTurns`;
// such a dispatch has `complete: false` and is listed even below the thresholds,
// so missing measurement never reads as 0. `peakPromptTokens` is null when no
// turn was measured, and a lower bound when the dispatch is incomplete. The `oversized` section carries
// `thresholds`, `metric` (a constant string naming the measure) and `dispatches`
// ({agentType, agentId, model, effort, turns, peakPromptTokens, reasons,
// complete, usageMissingTurns}, reasons from `turns`/`context`, possibly empty),
// sorted by peak desc. --merge requires the section on every input, refuses
// differing thresholds or metric, requires complete to equal usageMissingTurns 0
// (a null peak only when incomplete), and adds
// `host`. Text output adds an `oversized dispatches` line plus one line per
// dispatch, with ` UNKNOWN: N turn(s) without usage` when incomplete.
//
// Main sessions (#1762): for every parent session that has sub-agent dispatches
// and at least one parent turn in the window, the `mainSessions` section
// measures the orchestrator's own assistant turns, read in the same pass as the
// Agent calls. Parent turns are windowed per turn (by the turn's own
// timestamp) while dispatches are windowed per dispatch (by its first
// transcript entry), so a dispatch that straddles a window boundary can make
// the share differ slightly. An undated parent turn under a window is left out
// of the entry; it adds one to `skipped.undated` per session unless it is an
// Agent call turn, which the call loop already counts. Turns are de-duplicated
// by message id like sub-agent turns. It carries `metric` (same string as
// `oversized`), `totals` and `sessions`. A session entry has {session, turns,
// promptTokens (sum of input + cache read + cache creation), outputTokens,
// peakPromptTokens, models, estimatedCost, subagentPromptTokens,
// orchestratorShare, complete, usageMissingTurns, corruptLines,
// subagentUsageMissingTurns, subagentSkippedDispatches, subagentCorruptLines,
// shareComplete}. orchestratorShare is promptTokens
// / (promptTokens + subagentPromptTokens), where the sub-agent side is the
// prompt volume of that session's dispatches counted in the report; null when
// both are 0. The share is exact only when `shareComplete` is true: `complete`
// (parent turns only) holds, no counted sub-agent turn lacks usage
// (`subagentUsageMissingTurns`), no dispatch of the session was skipped for
// a reason other than the window (`subagentSkippedDispatches`: corrupt or
// unreadable meta, missing or unreadable transcript, no assistant turn,
// undated under a window), and no corrupt JSON line was dropped from a counted
// dispatch transcript (`subagentCorruptLines`). `corruptLines` counts corrupt
// lines dropped from the entire parent transcript, independent of the time
// window. It is measured as the delta of `skipped.corruptJson` around the
// scan, so the global skipped count is unchanged. A parent
// with `corruptLines` above 0 has `complete: false` (a lost line may be a lost
// turn), while `usageMissingTurns` keeps counting only turns without usage.
// Otherwise the share is an estimate that may be too high or too low.
// estimatedCost uses the same price table per turn model and is "unknown" when
// any turn model is unpriced or unnamed. A turn whose usage is missing or lacks
// a prompt field counts in `usageMissingTurns`: the session is `complete:
// false`, `peakPromptTokens` is null when no turn was measured, and the sums
// are lower bounds, so missing usage never reads as 0. A session whose parent
// transcript is missing keeps `skipped.missingParent` and has no entry.
// A session with no surviving parent turn in the window has no `mainSessions`
// entry; its corrupt lines appear only in `skipped.corruptJson`.
// `totals` holds {sessions, turns, promptTokens, outputTokens,
// peakPromptTokens (max, null when none), estimatedCost (sum of priced
// sessions), unpricedSessions, subagentPromptTokens, orchestratorShare (from
// the summed counters), usageMissingTurns, corruptLines, incompleteSessions,
// subagentUsageMissingTurns, subagentSkippedDispatches, subagentCorruptLines,
// shareComplete (true only when every session's is)}. Sessions are sorted by
// promptTokens desc.
// --merge requires the section on every input, validates it structurally
// (complete and shareComplete must agree with the entry's counters, and
// orchestratorShare must equal the share recomputed from promptTokens and
// subagentPromptTokens, null where the report yields null), refuses a
// differing metric, keeps only the known entry fields plus `host`, and
// recomputes totals (share and shareComplete included) from the merged entries
// instead of averaging. Text output adds a `main sessions` totals line and one
// line per session. A session line ends with ` UNKNOWN: N turn(s) without
// usage` when usageMissingTurns is above 0 and explains the incomplete
// measurement after the share when shareComplete is false; the totals line
// carries the same markers from `totals`. `--help` documents that reports
// missing current main-session completeness counters cannot be merged and
// must be regenerated.
//
// Log layout read (never written):
//   <root>/<project>/<session>.jsonl                      parent transcript
//   <root>/<project>/<session>/subagents/agent-<id>.meta.json
//   <root>/<project>/<session>/subagents/agent-<id>.jsonl  subAgent transcript
//
// Time window semantics (--since / --until):
//   * `YYYY-MM-DD` is a calendar day in the LOCAL timezone of the process
//     (set TZ to change it). --since is the start of that day; --until is the
//     whole day, i.e. the window ends before the next local midnight.
//   * A datetime without an offset (`YYYY-MM-DDTHH:mm[:ss]`) is local time.
//   * A datetime with `Z` or `+HH:MM` is an absolute instant, independent of TZ.
//   * --since is inclusive; a datetime --until is inclusive of that instant.
//   * A dispatch is placed by the timestamp of its first transcript entry; an
//     `Agent` call is placed by the timestamp of its tool_use entry.
//   * --since later than or equal to the end of --until is a usage error (exit 64).
//   * With --since set, transcript files whose mtime is older than --since are
//     not opened: a file cannot contain entries newer than its last write.
//
// Skipped accounting (never silent): missingRoot, corruptJson (bad meta or JSONL
// line), missingTranscript (meta without its jsonl), noAssistantTurn (transcript
// with no assistant turn), missingParent (subagents without a parent session
// jsonl), unreadable (any non-ENOENT read/readdir error), undated (entry or
// Agent call without a usable timestamp while a window is set).
//
// Mismatch & escalation rules (#1412):
//   * A declared model matches when the actual id equals it or contains it as a
//     whole `-`/`:`/`.`/`_`/`@`-separated token (declared `opus` matches
//     `claude-opus-5-5`, not `claude-opusplus-1`). The effort comparison is
//     skipped when the actual effort is null (the log did not record one), so an
//     unrecorded effort is never a mismatch.
//   * For agents with declared frontmatter tiers: deviating fields explained by
//     an explicit call-time upgrade (call param present, matches actual, and
//     higher rank than declared) are recorded in `escalations` instead of
//     `mismatches`, with per-session counts flagging > 2 escalations/session
//     (model-economics "Raise effort before changing roles"). Unoverridden or non-upgrade deviations remain in `mismatches`.
//   * Built-in agents without frontmatter count in `noDeclaredTier`. When
//     called without `model`, `Explore` (haiku), `Plan` (opus), and
//     `general-purpose` (sonnet for edits, haiku otherwise) are checked against
//     those rules and deviations are recorded in `mismatches`.
//
// Trigger source: the most recent `Skill` tool_use, or a user record written by
// the harness for a slash command, before the Agent call. A command record
// counts only when its message content is a plain string that starts with
// `<command-message>` or `<command-name>` (the harness's own invocation format)
// and is not marked isMeta; `<command-name>` text embedded later in an ordinary
// prompt or in tool results is ignored. A meta without a toolUseId, or whose
// parent call is not found, has trigger `unknown`. For `general-purpose`,
// triggers from built-in Claude Code slash commands (such as `/simplify`) are
// separated into `generalPurpose.builtinCommand`, while all other triggers stay
// in `generalPurpose.roleCandidates`.
//
// Names taken from logs (agentType, model, effort, skill, command) must match
// ^[A-Za-z0-9:_./@-]{1,80}$; anything else is reported as `other`.
//
// The report never prints prompt text, descriptions, or file contents: only
// agent types, model ids, efforts, skill/command names, counts and tokens.
//
// Cost estimate (#1331): every turn is priced per token class at the declared
// per-model rate: input, output, cache read, 5-minute cache write and 1-hour
// cache write. Cache writes are split by usage.cache_creation
// (ephemeral_1h_input_tokens / ephemeral_5m_input_tokens); a write without
// that breakdown, or the part the breakdown does not cover, is priced as a
// 5-minute write (the default TTL). The Haiku long-prompt rate applies when a
// turn's prompt (input + cache read + cache write) exceeds the threshold.
// Not modelled: the inference_geo 1.1x multiplier, fast mode, and batch pricing.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sha256Hex } = require('./lib/content-fingerprint');
const { forEachLine, parseLine, isRecord, toolUses, commandNameOf } = require('./lib/transcript-reader');

// Single declared price table, USD per million tokens, one rate per token
// class. Cache read is not a fixed multiple of input: 0.025x on Fable 5.1/5.2,
// 0.05x on Opus 5.6, Opus 5.5 and Sonnet 5.5, 0.1x on Haiku 5.5. Cache writes are 1.25x
// (5-minute TTL) and 2x (1-hour TTL) of input. Models not listed here are
// reported as "unknown", never as 0.
const PRICE_TABLE = Object.freeze({
  verifiedOn: '2026-11-12',
  currency: 'USD',
  unit: 'per-million-tokens',
  basis: 'input+output+cacheRead+cacheWrite5m+cacheWrite1h',
  source: 'https://platform.claude.com/docs/en/about-claude/pricing',
  models: Object.freeze({
    'claude-fable-5-1': Object.freeze({ input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 }),
    'claude-fable-5-2': Object.freeze({ input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 }),
    'claude-opus-5-5': Object.freeze({ input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 }),
    'claude-opus-5-6': Object.freeze({ input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 }),
    'claude-sonnet-5-5': Object.freeze({ input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 }),
    'claude-haiku-5-5': Object.freeze({
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite5m: 0.125,
      cacheWrite1h: 0.2,
      // Prompts above the threshold (cache read and write included) bill at
      // the long-prompt rate.
      longPrompt: Object.freeze({
        threshold: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1,
      }),
    }),
  }),
});

const COST_CLASSES = Object.freeze(['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']);
const COST_KEYS = Object.freeze([...COST_CLASSES, 'total']);
const USAGE_FIELDS = Object.freeze([
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens',
]);
const MISMATCH_TEXT_FIELDS = Object.freeze([
  'declaredModel', 'declaredEffort', 'actualModel', 'actualEffort', 'callModel', 'callEffort',
]);
const MODEL_RANK = Object.freeze({ haiku: 1, sonnet: 2, opus: 3, fable: 4 });
const EFFORT_RANK = Object.freeze({ low: 1, medium: 2, high: 3, xhigh: 4, max: 5 });
const ESCALATION_CAP_PER_SESSION = 2;
const ESCALATION_FIELDS = Object.freeze(['model', 'effort']);
const BUILTIN_COMMANDS = new Set([
  'add-dir', 'batch', 'bug', 'clear', 'compact', 'config', 'context', 'cost',
  'doctor', 'effort', 'exit', 'export', 'fast', 'help', 'hooks', 'ide',
  'init', 'insights', 'login', 'logout', 'loop', 'mcp', 'memory', 'model',
  'permissions', 'plugin', 'pr-comments', 'release-notes', 'reload-plugins',
  'reload-skills', 'rename', 'resume', 'review', 'rewind', 'sandbox',
  'security-review', 'simplify', 'stats', 'status', 'tasks', 'terminal-setup',
  'theme', 'todos', 'upgrade', 'usage', 'vim',
]);

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
const ABSOLUTE_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

const SAFE_NAME = /^[A-Za-z0-9:_./@-]{1,80}$/;

const SCHEMA_VERSION = 2;
const OVERSIZE_TURNS = 120;
const OVERSIZE_PROMPT_TOKENS = 200000;
const OVERSIZE_METRIC = 'peak per-message input + cache read + cache creation tokens (prompt proxy, not the context window)';
const USAGE_PROMPT_FIELDS = Object.freeze(['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']);
const OVERSIZE_REASONS = Object.freeze(['turns', 'context']);
const HOST_LABEL = /^[A-Za-z0-9._@:-]{1,64}$/;

class UsageError extends Error {}
class MergeError extends Error {}

function parseHost(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !HOST_LABEL.test(value)) {
    throw new UsageError('invalid --host value: use 1-64 characters from A-Z a-z 0-9 . _ @ : -');
  }
  return value;
}

// sha256 over the sorted declared tiers only; the agents directory path and
// file names never enter the digest or the output.
function declaredTiersDigest(tiers) {
  const rows = [...tiers.entries()]
    .map(([agent, tier]) => [agent, tier.model, tier.effort])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256Hex(JSON.stringify(rows));
}

function safeName(value) {
  return typeof value === 'string' && SAFE_NAME.test(value) ? value : 'other';
}

function parseBound(value, kind) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (DATE_ONLY.test(text)) {
    const [y, m, d] = text.split('-').map(Number);
    const day = new Date(y, m - 1, d);
    if (Number.isNaN(day.getTime()) || day.getMonth() !== m - 1) throw new UsageError(`invalid --${kind} value "${text}"`);
    if (kind === 'since') return day.getTime();
    return new Date(y, m - 1, d + 1).getTime(); // exclusive end: next local midnight
  }
  if (LOCAL_DATETIME.test(text) || ABSOLUTE_DATETIME.test(text)) {
    const ms = new Date(text).getTime();
    if (Number.isNaN(ms)) throw new UsageError(`invalid --${kind} value "${text}"`);
    return kind === 'since' ? ms : ms + 1; // inclusive instant
  }
  throw new UsageError(`invalid --${kind} value "${text}": use YYYY-MM-DD, local YYYY-MM-DDTHH:mm[:ss], or an ISO time with Z/offset`);
}

function readFrontmatter(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*?)\s*$/.exec(line);
    if (!kv) continue;
    fields[kv[1]] = kv[2].replace(/^['"]|['"]$/g, '');
  }
  return fields;
}

function loadDeclaredTiers(agentsDir) {
  const tiers = new Map();
  let names = [];
  try {
    names = fs.readdirSync(agentsDir).filter((n) => n.endsWith('.md')).sort();
  } catch {
    return tiers;
  }
  for (const name of names) {
    const fields = readFrontmatter(path.join(agentsDir, name));
    if (!fields) continue;
    const agent = fields.name || name.replace(/\.md$/, '');
    const model = fields.model && fields.model !== 'inherit' ? fields.model : null;
    const effort = fields.effort || null;
    if (model || effort) tiers.set(agent, { model, effort });
  }
  return tiers;
}

function declaredFor(tiers, agentType) {
  if (tiers.has(agentType)) return tiers.get(agentType);
  const bare = agentType.includes(':') ? agentType.slice(agentType.lastIndexOf(':') + 1) : agentType;
  return tiers.get(bare) || null;
}

function modelMatches(declared, actual) {
  const d = String(declared).toLowerCase();
  const a = String(actual).toLowerCase();
  if (a === d) return true;
  return a.split(/[-:._@/]/).includes(d);
}

function modelTierRank(model) {
  if (typeof model !== 'string' || !model) return null;
  for (const token of model.toLowerCase().split(/[-:._@/]/)) {
    if (hasOwn(MODEL_RANK, token)) return MODEL_RANK[token];
  }
  return null;
}

function effortRank(effort) {
  if (typeof effort !== 'string' || !effort) return null;
  const key = effort.toLowerCase();
  return hasOwn(EFFORT_RANK, key) ? EFFORT_RANK[key] : null;
}

function builtinExpectedModel(agentType, bucket) {
  if (agentType === 'Explore') return 'haiku';
  if (agentType === 'Plan') return 'opus';
  if (agentType === 'general-purpose') return bucket === 'edits' ? 'sonnet' : 'haiku';
  return null;
}

function isBuiltinCommandTrigger(trigger) {
  if (typeof trigger !== 'string' || !trigger.startsWith('command:/')) return false;
  return BUILTIN_COMMANDS.has(trigger.slice('command:/'.length));
}

function emptyGpGroup() {
  return { total: 0, buckets: { edits: 0, commandsOnly: 0, readOnly: 0 }, byModel: {}, byTrigger: {} };
}

function classifyDispatchDeviation({
  session, agentType, agentId, declared, model, effort, callModel, callEffort, bucket,
}) {
  if (!declared) {
    if (callModel) return { noDeclared: true, mismatch: null, escalation: null };
    const expectedModel = builtinExpectedModel(agentType, bucket);
    if (!expectedModel || modelMatches(expectedModel, model)) {
      return { noDeclared: true, mismatch: null, escalation: null };
    }
    return {
      noDeclared: true,
      mismatch: {
        agentType,
        agentId,
        fields: ['model'],
        declaredModel: expectedModel,
        declaredEffort: null,
        actualModel: model,
        actualEffort: effort,
        callModel: null,
        callEffort,
      },
      escalation: null,
    };
  }

  const modelDiff = Boolean(declared.model && !modelMatches(declared.model, model));
  const effortDiff = Boolean(declared.effort && effort && declared.effort !== effort);
  if (!modelDiff && !effortDiff) return { noDeclared: false, mismatch: null, escalation: null };

  const callModelRank = modelTierRank(callModel);
  const declaredModelRank = modelTierRank(declared.model);
  const modelUpgrade = Boolean(
    modelDiff && callModel && modelMatches(callModel, model)
    && callModelRank !== null && declaredModelRank !== null && callModelRank > declaredModelRank,
  );

  const callEffortRank = effortRank(callEffort);
  const declaredEffortRank = effortRank(declared.effort);
  const effortUpgrade = Boolean(
    effortDiff && callEffort && callEffort === effort
    && callEffortRank !== null && declaredEffortRank !== null && callEffortRank > declaredEffortRank,
  );

  const mismatchFields = [];
  if (modelDiff && !modelUpgrade) mismatchFields.push('model');
  if (effortDiff && !effortUpgrade) mismatchFields.push('effort');

  const escalationFields = [];
  if (modelUpgrade) escalationFields.push('model');
  if (effortUpgrade) escalationFields.push('effort');

  const base = {
    agentType,
    agentId,
    declaredModel: declared.model,
    declaredEffort: declared.effort,
    actualModel: model,
    actualEffort: effort,
    callModel,
    callEffort,
  };
  return {
    noDeclared: false,
    mismatch: mismatchFields.length > 0 ? { ...base, fields: mismatchFields } : null,
    escalation: escalationFields.length > 0 ? { session, ...base, fields: escalationFields } : null,
  };
}

function summarizeEscalations(dispatches, capPerSession, byHost = false) {
  const counts = new Map();
  for (const entry of dispatches) {
    const key = byHost ? JSON.stringify([entry.host, entry.session]) : entry.session;
    if (!counts.has(key)) {
      counts.set(key, byHost
        ? { host: entry.host, session: entry.session, count: 0 }
        : { session: entry.session, count: 0 });
    }
    counts.get(key).count += 1;
  }
  const bySession = [...counts.values()]
    .map((row) => ({ ...row, overCap: row.count > capPerSession }))
    .sort((a, b) => b.count - a.count
      || a.session.localeCompare(b.session)
      || (byHost ? a.host.localeCompare(b.host) : 0));
  return {
    capPerSession,
    dispatches,
    bySession,
    overCapSessions: bySession.filter((row) => row.overCap),
  };
}

// One pass over the parent transcript: Agent calls, the trigger, and the main
// session's own assistant turns (de-duplicated by message id, last copy wins).
function scanParent(file, skipped) {
  const calls = new Map();
  const byMessage = new Map();
  let trigger = 'unknown';
  let sequence = 0;
  const error = forEachLine(file, (line) => {
    const record = parseLine(line, skipped);
    if (!record) return;
    if (record.type === 'assistant' && isRecord(record.message)) {
      const agentCall = toolUses(record).some((use) => use.name === 'Agent' && isRecord(use.input) && typeof use.id === 'string');
      byMessage.set(typeof record.message.id === 'string' ? record.message.id : `#${sequence}`, {
        ...turnOf(record), ts: Date.parse(record.timestamp), agentCall,
      });
      sequence += 1;
    }
    const command = commandNameOf(record);
    if (command) {
      const bare = command.startsWith('/') ? command.slice(1) : command;
      trigger = `command:/${safeName(bare)}`;
    }
    for (const use of toolUses(record)) {
      if (use.name === 'Skill' && isRecord(use.input) && typeof use.input.skill === 'string') {
        trigger = `skill:${safeName(use.input.skill)}`;
      } else if (use.name === 'Agent' && isRecord(use.input) && typeof use.id === 'string') {
        calls.set(use.id, {
          ts: Date.parse(record.timestamp),
          model: typeof use.input.model === 'string' && use.input.model ? safeName(use.input.model) : null,
          effort: typeof use.input.effort === 'string' && use.input.effort ? safeName(use.input.effort) : null,
          trigger,
        });
      }
    }
  });
  return { calls, error, turns: [...byMessage.values()] };
}

// Returns the cost per token class plus the total, or null for an unpriced model.
function priceUsage(model, turns) {
  const price = PRICE_TABLE.models[model];
  if (!price) return null;
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, total: 0 };
  for (const turn of turns) {
    const rate = price.longPrompt
      && turn.promptTokens > price.longPrompt.threshold ? price.longPrompt : price;
    for (const cls of COST_CLASSES) cost[cls] += (turn[cls] * rate[cls]) / 1e6;
  }
  for (const cls of COST_CLASSES) cost.total += cost[cls];
  return cost;
}

function roundCost(cost) {
  const out = {};
  for (const [key, value] of Object.entries(cost)) out[key] = Number(value.toFixed(6));
  return out;
}

// Only unambiguous descendants of known temporary directories are excluded.
function isScratchWrite(input) {
  if (!isRecord(input)) return false;
  const target = input.file_path ?? input.notebook_path;
  if (typeof target !== 'string' || !target.trim() || target.includes('\0')) return false;
  const normalized = path.posix.normalize(target);
  if (/^\/(?:tmp|var\/tmp|\.scratch)\/.+/.test(normalized) || /^\.scratch\/.+/.test(normalized)) return true;
  return /^(?:~|\/[^/]+(?:\/[^/]+)*)\/\.claude\/(?:[^/]+\/)*scratchpad[^/]*\/.+/.test(normalized);
}

// One assistant turn's usage summary. A turn whose usage lacks any prompt
// field has hasUsage false; its counters are 0 placeholders, never a measurement.
function turnOf(record) {
  const usage = isRecord(record.message.usage) ? record.message.usage : {};
  const hasUsage = USAGE_PROMPT_FIELDS.every((field) => isFiniteNumber(usage[field]));
  const input = Number(usage.input_tokens) || 0;
  const cacheRead = Number(usage.cache_read_input_tokens) || 0;
  const cacheCreate = Number(usage.cache_creation_input_tokens) || 0;
  const ttl = isRecord(usage.cache_creation) ? usage.cache_creation : {};
  const cacheWrite1h = Math.min(Math.max(Number(ttl.ephemeral_1h_input_tokens) || 0, 0), cacheCreate);
  return {
    model: typeof record.message.model === 'string' ? record.message.model : null,
    effort: typeof record.effort === 'string' && record.effort ? record.effort : null,
    input,
    output: Number(usage.output_tokens) || 0,
    cacheRead,
    cacheCreate,
    cacheWrite5m: cacheCreate - cacheWrite1h,
    cacheWrite1h,
    promptTokens: input + cacheRead + cacheCreate,
    hasUsage,
  };
}

// Streaming writes the same message more than once; the last copy is final.
function scanSubagent(file, skipped) {
  const byMessage = new Map();
  const tools = new Set();
  let firstTs = null;
  let sequence = 0;
  const error = forEachLine(file, (line) => {
    const record = parseLine(line, skipped);
    if (!record) return;
    const ts = Date.parse(record.timestamp);
    if (!Number.isNaN(ts) && (firstTs === null || ts < firstTs)) firstTs = ts;
    if (record.type !== 'assistant' || !isRecord(record.message)) return;
    for (const use of toolUses(record)) {
      if (typeof use.name === 'string' && (!EDIT_TOOLS.has(use.name) || !isScratchWrite(use.input))) tools.add(use.name);
    }
    const key = typeof record.message.id === 'string' ? record.message.id : `#${sequence}`;
    sequence += 1;
    byMessage.set(key, turnOf(record));
  });
  const turns = [...byMessage.values()];
  const model = (turns.find((t) => t.model !== null) || {}).model || null;
  const effort = (turns.find((t) => t.effort !== null) || {}).effort || null;
  const usageMissingTurns = turns.filter((t) => !t.hasUsage).length;
  return { error, firstTs, tools, turns, model, effort, usageMissingTurns };
}

function bucketOf(tools) {
  for (const tool of tools) if (EDIT_TOOLS.has(tool)) return 'edits';
  for (const tool of tools) if (COMMAND_TOOLS.has(tool)) return 'commandsOnly';
  return 'readOnly';
}

const round6 = (value) => Number(value.toFixed(6));

// Main-session prompt share; null when there is no prompt volume to divide.
function orchestratorShare(mainPrompt, subagentPrompt) {
  const total = mainPrompt + subagentPrompt;
  return total === 0 ? null : round6(mainPrompt / total);
}

// Cost of the main session's turns per model; one unpriced or unnamed model
// makes the whole session "unknown", as for an unpriced sub-agent group.
function mainSessionCost(turns) {
  const byModel = new Map();
  for (const turn of turns) {
    if (!byModel.has(turn.model)) byModel.set(turn.model, []);
    byModel.get(turn.model).push(turn);
  }
  let total = 0;
  for (const [model, modelTurns] of byModel) {
    const cost = model === null ? null : priceUsage(model, modelTurns);
    if (cost === null) return 'unknown';
    total += cost.total;
  }
  return round6(total);
}

// A share is exact only when parent turns and the whole denominator were measured.
function isShareComplete(entry) {
  return entry.complete === true && entry.subagentUsageMissingTurns === 0
    && entry.subagentSkippedDispatches === 0 && entry.subagentCorruptLines === 0;
}

// Keeps the parent turns that fall in the window. `undated` counts undated
// turns that carry no Agent call (an undated Agent call is already counted by
// the call loop), so skipped.undated never counts one entry twice.
function windowParentTurns(turns, windowed, inWindow) {
  if (!windowed) return { kept: turns, undated: 0 };
  return {
    kept: turns.filter((turn) => !Number.isNaN(turn.ts) && inWindow(turn.ts)),
    undated: turns.filter((turn) => Number.isNaN(turn.ts) && !turn.agentCall).length,
  };
}

// One parent session's own measurement, against its sub-agents (`sub`: prompt
// tokens, turns without usage, dispatches skipped for a reason other than the
// window, and corrupt lines dropped from counted dispatches). `corruptLines`
// is the number of corrupt lines dropped from the parent transcript.
function mainSessionEntry(session, turns, sub, corruptLines) {
  const measured = turns.filter((turn) => turn.hasUsage);
  const usageMissingTurns = turns.length - measured.length;
  const promptTokens = turns.reduce((sum, turn) => sum + turn.promptTokens, 0);
  return {
    session,
    turns: turns.length,
    promptTokens,
    outputTokens: turns.reduce((sum, turn) => sum + turn.output, 0),
    peakPromptTokens: measured.length === 0 ? null : measured.reduce((max, turn) => Math.max(max, turn.promptTokens), 0),
    models: [...new Set(turns.filter((turn) => turn.model !== null).map((turn) => safeName(turn.model)))].sort(),
    estimatedCost: mainSessionCost(turns),
    subagentPromptTokens: sub.promptTokens,
    orchestratorShare: orchestratorShare(promptTokens, sub.promptTokens),
    complete: usageMissingTurns === 0 && corruptLines === 0,
    usageMissingTurns,
    corruptLines,
    subagentUsageMissingTurns: sub.usageMissingTurns,
    subagentSkippedDispatches: sub.skippedDispatches,
    subagentCorruptLines: sub.corruptLines,
    shareComplete: usageMissingTurns === 0 && corruptLines === 0
      && sub.usageMissingTurns === 0 && sub.skippedDispatches === 0 && sub.corruptLines === 0,
  };
}

// Window totals over session entries (also used by --merge on the merged list).
function mainSessionTotals(entries) {
  const sum = (key) => entries.reduce((acc, entry) => acc + entry[key], 0);
  const peaks = entries.map((entry) => entry.peakPromptTokens).filter((peak) => peak !== null);
  const promptTokens = sum('promptTokens');
  const subagentPromptTokens = sum('subagentPromptTokens');
  const priced = entries.filter((entry) => entry.estimatedCost !== 'unknown');
  return {
    sessions: entries.length,
    turns: sum('turns'),
    promptTokens,
    outputTokens: sum('outputTokens'),
    peakPromptTokens: peaks.length === 0 ? null : Math.max(...peaks),
    estimatedCost: round6(priced.reduce((acc, entry) => acc + entry.estimatedCost, 0)),
    unpricedSessions: entries.length - priced.length,
    subagentPromptTokens,
    orchestratorShare: orchestratorShare(promptTokens, subagentPromptTokens),
    usageMissingTurns: sum('usageMissingTurns'),
    corruptLines: sum('corruptLines'),
    incompleteSessions: entries.filter((entry) => !entry.complete).length,
    subagentUsageMissingTurns: sum('subagentUsageMissingTurns'),
    subagentSkippedDispatches: sum('subagentSkippedDispatches'),
    subagentCorruptLines: sum('subagentCorruptLines'),
    shareComplete: entries.every((entry) => entry.shareComplete),
  };
}

function sortMainSessions(entries) {
  return entries.sort((a, b) => b.promptTokens - a.promptTokens
    || a.session.localeCompare(b.session)
    || String(a.host).localeCompare(String(b.host)));
}

function mainSessionsSection(entries) {
  sortMainSessions(entries);
  return { metric: OVERSIZE_METRIC, totals: mainSessionTotals(entries), sessions: entries };
}

function buildReport(options = {}) {
  const root = options.root || path.join(os.homedir(), '.claude', 'projects');
  const agentsDir = options.agentsDir || path.join(__dirname, '..', 'agents');
  const since = parseBound(options.since, 'since');
  const until = parseBound(options.until, 'until');
  const host = parseHost(options.host);
  if (since !== null && until !== null && since >= until) {
    throw new UsageError(`--since "${options.since}" is later than --until "${options.until}"`);
  }
  const windowed = since !== null || until !== null;
  const inWindow = (ms) => {
    if (!windowed) return true;
    if (ms === null || ms === undefined || Number.isNaN(ms)) return false;
    return (since === null || ms >= since) && (until === null || ms < until);
  };
  // A file last written before --since cannot hold an entry at or after it.
  const staleFile = (file) => {
    if (since === null) return false;
    try {
      return fs.statSync(file).mtimeMs < since;
    } catch {
      return false;
    }
  };
  const skipped = {
    missingRoot: 0,
    corruptJson: 0,
    missingTranscript: 0,
    noAssistantTurn: 0,
    missingParent: 0,
    unreadable: 0,
    undated: 0,
    total: 0,
  };
  const groups = new Map();
  const mismatches = [];
  const escalationDispatches = [];
  const oversized = [];
  const mainEntries = [];
  const callOverrides = { total: 0, withModel: 0, withEffort: 0 };
  const gp = {
    ...emptyGpGroup(),
    haikuEdits: 0,
    builtinCommand: emptyGpGroup(),
    roleCandidates: emptyGpGroup(),
  };
  let noDeclaredTier = 0;
  const tiers = loadDeclaredTiers(agentsDir);

  const readDir = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return { error: error && error.code };
    }
  };

  let rootStat = null;
  try {
    rootStat = fs.statSync(root);
  } catch (error) {
    if (error && error.code === 'ENOENT') skipped.missingRoot = 1;
    else skipped.unreadable += 1;
  }
  if (rootStat && !rootStat.isDirectory()) {
    rootStat = null;
    skipped.unreadable += 1;
  }

  if (rootStat) {
    const filter = options.project ? String(options.project) : '';
    const rootEntries = readDir(root);
    if (!Array.isArray(rootEntries)) skipped.unreadable += 1;
    const projects = (Array.isArray(rootEntries) ? rootEntries : [])
      .filter((e) => e.isDirectory() && (filter === '' || e.name.includes(filter)))
      .map((e) => e.name)
      .sort();
    for (const project of projects) {
      const projectDir = path.join(root, project);
      const entries = readDir(projectDir);
      if (!Array.isArray(entries)) {
        skipped.unreadable += 1;
        continue;
      }
      const sessions = new Set();
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.jsonl')) sessions.add(entry.name.slice(0, -'.jsonl'.length));
        if (entry.isDirectory()) sessions.add(entry.name);
      }
      for (const session of [...sessions].sort()) {
        const parentFile = path.join(projectDir, `${session}.jsonl`);
        let calls = new Map();
        let parentMissing = false;
        let parent = null;
        let parentCorruptLines = 0;
        if (!staleFile(parentFile)) {
          const corruptBefore = skipped.corruptJson;
          const parsed = scanParent(parentFile, skipped);
          parentCorruptLines = skipped.corruptJson - corruptBefore;
          if (parsed.error === 'ENOENT') parentMissing = true;
          else if (parsed.error) skipped.unreadable += 1;
          else parent = parsed;
          calls = parsed.calls;
        }
        for (const call of calls.values()) {
          if (windowed && Number.isNaN(call.ts)) {
            skipped.undated += 1;
            continue;
          }
          if (!inWindow(call.ts)) continue;
          callOverrides.total += 1;
          if (call.model) callOverrides.withModel += 1;
          if (call.effort) callOverrides.withEffort += 1;
        }

        const subDir = path.join(projectDir, session, 'subagents');
        const subEntries = readDir(subDir);
        if (!Array.isArray(subEntries)) {
          if (subEntries.error !== 'ENOENT' && subEntries.error !== 'ENOTDIR') skipped.unreadable += 1;
          continue;
        }
        const files = subEntries.filter((e) => e.name.endsWith('.meta.json')).map((e) => e.name).sort();
        if (parentMissing && files.length > 0) skipped.missingParent += 1;
        const sub = { promptTokens: 0, usageMissingTurns: 0, skippedDispatches: 0, corruptLines: 0 };
        for (const metaName of files) {
          const agentId = safeName(metaName.slice('agent-'.length, -'.meta.json'.length));
          let meta;
          try {
            meta = JSON.parse(fs.readFileSync(path.join(subDir, metaName), 'utf8'));
            if (!isRecord(meta) || typeof meta.agentType !== 'string') throw new SyntaxError('invalid meta');
          } catch (error) {
            if (error instanceof SyntaxError) skipped.corruptJson += 1;
            else skipped.unreadable += 1;
            sub.skippedDispatches += 1;
            continue;
          }
          const transcript = path.join(subDir, metaName.replace(/\.meta\.json$/, '.jsonl'));
          if (staleFile(transcript)) continue;
          const corruptBefore = skipped.corruptJson;
          const summary = scanSubagent(transcript, skipped);
          const corruptLines = skipped.corruptJson - corruptBefore;
          if (summary.error === 'ENOENT') {
            skipped.missingTranscript += 1;
            sub.skippedDispatches += 1;
            continue;
          }
          if (summary.error) {
            skipped.unreadable += 1;
            sub.skippedDispatches += 1;
            continue;
          }
          if (!inWindow(summary.firstTs)) {
            if (windowed && summary.firstTs === null) {
              skipped.undated += 1;
              sub.skippedDispatches += 1;
            }
            continue;
          }
          if (summary.model === null) {
            skipped.noAssistantTurn += 1;
            sub.skippedDispatches += 1;
            continue;
          }
          const agentType = safeName(meta.agentType);
          const model = safeName(summary.model);
          const effort = summary.effort === null ? null : safeName(summary.effort);
          const call = (typeof meta.toolUseId === 'string' && calls.get(meta.toolUseId)) || null;
          const callModel = (typeof meta.model === 'string' && meta.model ? safeName(meta.model) : null)
            || (call && call.model) || null;
          const callEffort = (call && call.effort) || null;
          const measured = summary.turns.filter((turn) => turn.hasUsage);
          const peakPromptTokens = measured.length === 0
            ? null
            : measured.reduce((max, turn) => Math.max(max, turn.promptTokens), 0);
          const { usageMissingTurns } = summary;
          const complete = usageMissingTurns === 0;
          const reasons = [];
          if (summary.turns.length > OVERSIZE_TURNS) reasons.push('turns');
          if (peakPromptTokens !== null && peakPromptTokens > OVERSIZE_PROMPT_TOKENS) reasons.push('context');
          if (reasons.length > 0 || !complete) {
            oversized.push({
              agentType, agentId, model, effort, turns: summary.turns.length, peakPromptTokens, reasons, complete, usageMissingTurns,
            });
          }
          const key = `${agentType}\u0000${model}\u0000${effort}`;
          if (!groups.has(key)) {
            groups.set(key, {
              agentType,
              model,
              effort,
              count: 0,
              usage: {
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
                cacheWrite5mTokens: 0,
                cacheWrite1hTokens: 0,
              },
              turns: [],
            });
          }
          const group = groups.get(key);
          group.count += 1;
          for (const turn of summary.turns) {
            group.usage.inputTokens += turn.input;
            group.usage.outputTokens += turn.output;
            group.usage.cacheReadTokens += turn.cacheRead;
            group.usage.cacheCreationTokens += turn.cacheCreate;
            group.usage.cacheWrite5mTokens += turn.cacheWrite5m;
            group.usage.cacheWrite1hTokens += turn.cacheWrite1h;
            group.turns.push(turn);
            sub.promptTokens += turn.promptTokens;
          }
          sub.usageMissingTurns += summary.usageMissingTurns;
          sub.corruptLines += corruptLines;

          const gpBucket = agentType === 'general-purpose' ? bucketOf(summary.tools) : null;
          const declared = declaredFor(tiers, agentType);
          const deviation = classifyDispatchDeviation({
            session: safeName(session),
            agentType,
            agentId,
            declared,
            model,
            effort,
            callModel,
            callEffort,
            bucket: gpBucket,
          });
          if (deviation.noDeclared) noDeclaredTier += 1;
          if (deviation.mismatch) mismatches.push(deviation.mismatch);
          if (deviation.escalation) escalationDispatches.push(deviation.escalation);

          if (agentType === 'general-purpose') {
            const trigger = call ? call.trigger : 'unknown';
            const sub = isBuiltinCommandTrigger(trigger) ? gp.builtinCommand : gp.roleCandidates;
            for (const target of [gp, sub]) {
              target.total += 1;
              target.buckets[gpBucket] += 1;
              target.byModel[model] = (target.byModel[model] || 0) + 1;
              target.byTrigger[trigger] = (target.byTrigger[trigger] || 0) + 1;
            }
            if (gpBucket === 'edits' && /haiku/i.test(model)) gp.haikuEdits += 1;
          }
        }
        if (parent && files.length > 0) {
          const { kept, undated } = windowParentTurns(parent.turns, windowed, inWindow);
          if (undated > 0) skipped.undated += 1;
          if (kept.length > 0) mainEntries.push(mainSessionEntry(safeName(session), kept, sub, parentCorruptLines));
        }
      }
    }
  }
  skipped.total = skipped.missingRoot + skipped.corruptJson + skipped.missingTranscript
    + skipped.noAssistantTurn + skipped.missingParent + skipped.unreadable + skipped.undated;

  const costSums = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, total: 0 };
  let unpricedGroups = 0;
  const byAgent = [...groups.values()]
    .map(({ turns, ...group }) => {
      const cost = priceUsage(group.model, turns);
      if (cost === null) {
        unpricedGroups += 1;
        return { ...group, estimatedCost: 'unknown', estimatedCostBreakdown: 'unknown' };
      }
      for (const key of Object.keys(costSums)) costSums[key] += cost[key];
      const rounded = roundCost(cost);
      return { ...group, estimatedCost: rounded.total, estimatedCostBreakdown: rounded };
    })
    .sort((a, b) => b.count - a.count
      || a.agentType.localeCompare(b.agentType)
      || a.model.localeCompare(b.model)
      || String(a.effort).localeCompare(String(b.effort)));
  mismatches.sort((a, b) => a.agentType.localeCompare(b.agentType) || a.agentId.localeCompare(b.agentId));
  escalationDispatches.sort((a, b) => a.session.localeCompare(b.session)
    || a.agentType.localeCompare(b.agentType)
    || a.agentId.localeCompare(b.agentId));
  oversized.sort((a, b) => peakOrder(b) - peakOrder(a)
    || a.agentType.localeCompare(b.agentType)
    || a.agentId.localeCompare(b.agentId));

  return {
    schemaVersion: SCHEMA_VERSION,
    host,
    declaredTiersDigest: declaredTiersDigest(tiers),
    window: {
      since: options.since || null,
      until: options.until || null,
      timezone: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    pricing: { ...PRICE_TABLE, models: PRICE_TABLE.models },
    byAgent,
    costTotals: { ...roundCost(costSums), unpricedGroups },
    callOverrides,
    mismatches,
    escalations: summarizeEscalations(escalationDispatches, ESCALATION_CAP_PER_SESSION, false),
    noDeclaredTier,
    generalPurpose: gp,
    oversized: {
      thresholds: { turns: OVERSIZE_TURNS, promptTokens: OVERSIZE_PROMPT_TOKENS },
      metric: OVERSIZE_METRIC,
      dispatches: oversized,
    },
    mainSessions: mainSessionsSection(mainEntries),
    skipped,
  };
}

// Sort key for oversized entries: an unmeasured peak (null) sorts last.
function peakOrder(entry) {
  return entry.peakPromptTokens === null ? -1 : entry.peakPromptTokens;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// Key order never changes the comparison: window and pricing are compared as
// their canonical JSON.
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Adds every numeric leaf of `source` into `target`, recursing into nested
// maps (generalPurpose.byModel, ...). Anything but a finite number is rejected,
// so a malformed input fails the merge instead of becoming NaN or 0. Messages
// carry only `label`, never an input key name.
function addCounters(target, source, label) {
  if (!isRecord(source)) throw new MergeError(`${label} must be an object`);
  for (const key of Object.keys(source)) {
    if (key === '__proto__') throw new MergeError(`${label} has an invalid key`);
    const value = source[key];
    if (isRecord(value)) {
      if (!hasOwn(target, key)) target[key] = {};
      if (!isRecord(target[key])) throw new MergeError(`${label} mixes numbers and objects`);
      addCounters(target[key], value, label);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      if (hasOwn(target, key) && typeof target[key] !== 'number') throw new MergeError(`${label} mixes numbers and objects`);
      target[key] = (hasOwn(target, key) ? target[key] : 0) + value;
    } else {
      throw new MergeError(`${label} has an invalid value`);
    }
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function zeros(keys) {
  const out = {};
  for (const key of keys) out[key] = 0;
  return out;
}

// Reads exactly `keys` from `source` (each must be an own finite number) and
// adds them into `target`; any other key in `source` is ignored.
function addKnown(target, source, keys, label) {
  if (!isRecord(source)) throw new MergeError(`${label} must be an object`);
  for (const key of keys) {
    if (!hasOwn(source, key) || !isFiniteNumber(source[key])) throw new MergeError(`${label} is missing a numeric field`);
  }
  for (const key of keys) target[key] += source[key];
}

function requireSection(input, key, label) {
  if (!isRecord(input[key])) throw new MergeError(`${label}: "${key}" must be an object`);
  return input[key];
}

function isUnknownCost(group) {
  const bare = (value) => value === 'unknown' || value === null;
  return bare(group.estimatedCost) || bare(group.estimatedCostBreakdown);
}

const MAIN_COUNT_KEYS = Object.freeze(['turns', 'promptTokens', 'outputTokens', 'subagentPromptTokens', 'usageMissingTurns']);
// Integer counters beyond MAIN_COUNT_KEYS: the sub-agent side plus the parent's own corrupt lines.
const MAIN_SUB_KEYS = Object.freeze(['corruptLines', 'subagentUsageMissingTurns', 'subagentSkippedDispatches', 'subagentCorruptLines']);
const MAIN_TOTAL_KEYS = Object.freeze(['sessions', 'estimatedCost', 'unpricedSessions', 'incompleteSessions', ...MAIN_COUNT_KEYS, ...MAIN_SUB_KEYS]);

const isNonNegative = (value) => isFiniteNumber(value) && value >= 0;
const isNullOrNonNegative = (value) => value === null || isNonNegative(value);

function isValidMainEntry(entry) {
  return isRecord(entry) && typeof entry.session === 'string'
    && MAIN_COUNT_KEYS.every((key) => isNonNegative(entry[key]))
    && Number.isInteger(entry.usageMissingTurns) && entry.usageMissingTurns <= entry.turns
    && MAIN_SUB_KEYS.every((key) => Number.isInteger(entry[key]) && entry[key] >= 0)
    && typeof entry.shareComplete === 'boolean' && entry.shareComplete === isShareComplete(entry)
    && typeof entry.complete === 'boolean' && entry.complete === (entry.usageMissingTurns === 0 && entry.corruptLines === 0)
    && (entry.peakPromptTokens === null ? entry.complete === false : isNonNegative(entry.peakPromptTokens))
    && Array.isArray(entry.models) && entry.models.every((m) => typeof m === 'string')
    && (entry.estimatedCost === 'unknown' || isNonNegative(entry.estimatedCost))
    && isNullOrNonNegative(entry.orchestratorShare) && (entry.orchestratorShare === null || entry.orchestratorShare <= 1)
    && entry.orchestratorShare === orchestratorShare(entry.promptTokens, entry.subagentPromptTokens);
}

// Structural checks for one input's mainSessions; the metric is compared across
// inputs by the caller. Totals are only checked here: the merge recomputes them.
function validateMainSessions(input, label) {
  const section = requireSection(input, 'mainSessions', label);
  const { totals } = section;
  if (typeof section.metric !== 'string' || !Array.isArray(section.sessions) || !isRecord(totals)
    || !MAIN_TOTAL_KEYS.every((key) => isNonNegative(totals[key]))
    || typeof totals.shareComplete !== 'boolean'
    || !isNullOrNonNegative(totals.peakPromptTokens) || !isNullOrNonNegative(totals.orchestratorShare)) {
    throw new MergeError(`${label}: mainSessions must carry a metric string, numeric totals and a sessions array`);
  }
  if (!section.sessions.every(isValidMainEntry)) throw new MergeError(`${label}: malformed mainSessions entry`);
}

// Only the known fields survive; the host is always the input's own.
function copyMainEntry(entry, host) {
  return {
    session: entry.session,
    turns: entry.turns,
    promptTokens: entry.promptTokens,
    outputTokens: entry.outputTokens,
    peakPromptTokens: entry.peakPromptTokens,
    models: [...entry.models],
    estimatedCost: entry.estimatedCost,
    subagentPromptTokens: entry.subagentPromptTokens,
    orchestratorShare: entry.orchestratorShare,
    complete: entry.complete,
    usageMissingTurns: entry.usageMissingTurns,
    corruptLines: entry.corruptLines,
    subagentUsageMissingTurns: entry.subagentUsageMissingTurns,
    subagentSkippedDispatches: entry.subagentSkippedDispatches,
    subagentCorruptLines: entry.subagentCorruptLines,
    shareComplete: entry.shareComplete,
    host,
  };
}

function copyMismatchTextFields(entry) {
  const out = {};
  for (const f of MISMATCH_TEXT_FIELDS) out[f] = hasOwn(entry, f) ? entry[f] : null;
  return out;
}

// Combines per-host `--json` reports (see the header). Throws MergeError for an
// input that cannot be merged; cost is summed, never recomputed.
function mergeReports(inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new MergeError('no reports to merge');
  const hosts = new Set();
  inputs.forEach((input, index) => {
    const label = `--merge input #${index + 1}`;
    if (!isRecord(input)) throw new MergeError(`${label}: not a JSON object`);
    if (input.schemaVersion !== SCHEMA_VERSION) {
      throw new MergeError(`${label}: missing or unsupported schemaVersion (expected ${SCHEMA_VERSION})`);
    }
    if (typeof input.host !== 'string' || !HOST_LABEL.test(input.host)) {
      throw new MergeError(`${label}: missing or invalid host (run the report with --host LABEL)`);
    }
    if (hosts.has(input.host)) throw new MergeError(`${label}: host "${input.host}" appears more than once`);
    hosts.add(input.host);
    for (const key of ['window', 'pricing', 'costTotals', 'callOverrides', 'skipped', 'generalPurpose']) requireSection(input, key, label);
    for (const subKey of ['builtinCommand', 'roleCandidates']) {
      const sub = requireSection(input.generalPurpose, subKey, `${label}: generalPurpose`);
      if (!isFiniteNumber(sub.total)) throw new MergeError(`${label}: generalPurpose.${subKey} must carry numeric total`);
      for (const nested of ['buckets', 'byModel', 'byTrigger']) {
        requireSection(sub, nested, `${label}: generalPurpose.${subKey}`);
      }
    }
    for (const field of ['since', 'until', 'timezone']) {
      if (!hasOwn(input.window, field) || (input.window[field] !== null && typeof input.window[field] !== 'string')) {
        throw new MergeError(`${label}: window must carry since, until and timezone as string or null`);
      }
    }
    requireSection(input, 'escalations', label);
    const esc = input.escalations;
    if (!Number.isInteger(esc.capPerSession) || esc.capPerSession < 1
      || !Array.isArray(esc.dispatches) || !Array.isArray(esc.bySession) || !Array.isArray(esc.overCapSessions)) {
      throw new MergeError(`${label}: escalations must carry integer capPerSession and dispatches, bySession, overCapSessions arrays`);
    }
    requireSection(input, 'oversized', label);
    const { thresholds } = input.oversized;
    if (!isRecord(thresholds) || !isFiniteNumber(thresholds.turns) || !isFiniteNumber(thresholds.promptTokens)
      || typeof input.oversized.metric !== 'string' || !Array.isArray(input.oversized.dispatches)) {
      throw new MergeError(`${label}: oversized must carry numeric thresholds, a metric string and a dispatches array`);
    }
    validateMainSessions(input, label);
    if (!Array.isArray(input.byAgent) || !Array.isArray(input.mismatches)) {
      throw new MergeError(`${label}: byAgent and mismatches must be arrays`);
    }
    if (typeof input.noDeclaredTier !== 'number' || !Number.isFinite(input.noDeclaredTier)) {
      throw new MergeError(`${label}: noDeclaredTier must be a number`);
    }
  });

  const first = inputs[0];
  for (const field of ['since', 'until', 'timezone']) {
    const expected = stableStringify(first.window[field]);
    if (inputs.some((input) => stableStringify(input.window[field]) !== expected)) {
      throw new MergeError(`window.${field} differs across inputs`);
    }
  }
  const pricing = stableStringify(first.pricing);
  if (inputs.some((input) => stableStringify(input.pricing) !== pricing)) {
    throw new MergeError('pricing differs across inputs');
  }

  if (inputs.some((input) => input.escalations.capPerSession !== first.escalations.capPerSession)) {
    throw new MergeError('escalations capPerSession differs across inputs');
  }

  for (const field of ['turns', 'promptTokens']) {
    if (inputs.some((input) => input.oversized.thresholds[field] !== first.oversized.thresholds[field])) {
      throw new MergeError('oversized thresholds differ across inputs');
    }
  }

  if (inputs.some((input) => input.oversized.metric !== first.oversized.metric)) {
    throw new MergeError('oversized metric differs across inputs');
  }

  if (inputs.some((input) => input.mainSessions.metric !== first.mainSessions.metric)) {
    throw new MergeError('mainSessions metric differs across inputs');
  }

  const groups = new Map();
  const costTotals = zeros(COST_KEYS);
  const callOverrides = { total: 0, withModel: 0, withEffort: 0 };
  const skipped = {
    missingRoot: 0, corruptJson: 0, missingTranscript: 0, noAssistantTurn: 0, missingParent: 0, unreadable: 0, undated: 0, total: 0,
  };
  const generalPurpose = {
    ...emptyGpGroup(),
    haikuEdits: 0,
    builtinCommand: emptyGpGroup(),
    roleCandidates: emptyGpGroup(),
  };
  const mismatches = [];
  const escalationDispatches = [];
  const oversized = [];
  const mainEntries = [];
  let noDeclaredTier = 0;
  const sources = [];

  inputs.forEach((input, index) => {
    const label = `--merge input #${index + 1}`;
    addKnown(costTotals, input.costTotals, COST_KEYS, `${label} costTotals`);
    addCounters(callOverrides, input.callOverrides, `${label} callOverrides`);
    addCounters(skipped, input.skipped, `${label} skipped`);
    addCounters(generalPurpose, input.generalPurpose, `${label} generalPurpose`);
    noDeclaredTier += input.noDeclaredTier;
    if (typeof input.skipped.total !== 'number') throw new MergeError(`${label}: skipped.total must be a number`);
    sources.push({
      host: input.host,
      declaredTiersDigest: typeof input.declaredTiersDigest === 'string' ? input.declaredTiersDigest : null,
      skippedTotal: input.skipped.total,
    });

    for (const group of input.byAgent) {
      if (!isRecord(group) || typeof group.agentType !== 'string' || typeof group.model !== 'string'
        || (group.effort !== null && typeof group.effort !== 'string')
        || typeof group.count !== 'number' || !Number.isFinite(group.count)) {
        throw new MergeError(`${label}: malformed byAgent entry`);
      }
      const key = JSON.stringify([group.agentType, group.model, group.effort]);
      if (!groups.has(key)) {
        groups.set(key, {
          agentType: group.agentType,
          model: group.model,
          effort: group.effort,
          count: 0,
          usage: zeros(USAGE_FIELDS),
          cost: 0,
          breakdown: zeros(COST_KEYS),
          unknown: false,
        });
      }
      const merged = groups.get(key);
      merged.count += group.count;
      addKnown(merged.usage, group.usage, USAGE_FIELDS, `${label} byAgent usage`);
      if (isUnknownCost(group)) {
        merged.unknown = true;
      } else {
        if (typeof group.estimatedCost !== 'number' || !Number.isFinite(group.estimatedCost)) {
          throw new MergeError(`${label}: malformed byAgent estimatedCost`);
        }
        merged.cost += group.estimatedCost;
        addKnown(merged.breakdown, group.estimatedCostBreakdown, COST_KEYS, `${label} byAgent estimatedCostBreakdown`);
      }
    }

    for (const mismatch of input.mismatches) {
      if (!isRecord(mismatch) || typeof mismatch.agentType !== 'string' || typeof mismatch.agentId !== 'string'
        || !Array.isArray(mismatch.fields) || mismatch.fields.some((f) => typeof f !== 'string')
        || MISMATCH_TEXT_FIELDS.some((f) => hasOwn(mismatch, f) && mismatch[f] !== null && typeof mismatch[f] !== 'string')) {
        throw new MergeError(`${label}: malformed mismatch entry`);
      }
      mismatches.push({
        agentType: mismatch.agentType,
        agentId: mismatch.agentId,
        fields: [...mismatch.fields],
        ...copyMismatchTextFields(mismatch),
        host: input.host,
      });
    }

    const sessionCounts = new Map();
    for (const entry of input.escalations.dispatches) {
      if (!isRecord(entry) || typeof entry.session !== 'string'
        || typeof entry.agentType !== 'string' || typeof entry.agentId !== 'string'
        || !Array.isArray(entry.fields) || entry.fields.length === 0
        || entry.fields.some((f) => !ESCALATION_FIELDS.includes(f))
        || MISMATCH_TEXT_FIELDS.some((f) => hasOwn(entry, f) && entry[f] !== null && typeof entry[f] !== 'string')) {
        throw new MergeError(`${label}: malformed escalation entry`);
      }
      sessionCounts.set(entry.session, (sessionCounts.get(entry.session) || 0) + 1);
      escalationDispatches.push({
        session: entry.session,
        agentType: entry.agentType,
        agentId: entry.agentId,
        fields: [...entry.fields],
        ...copyMismatchTextFields(entry),
        host: input.host,
      });
    }
    const seenSessions = new Set();
    const expectedOverCap = new Map();
    for (const row of input.escalations.bySession) {
      if (!isRecord(row) || typeof row.session !== 'string'
        || seenSessions.has(row.session)
        || !Number.isInteger(row.count) || row.count < 1
        || row.count !== sessionCounts.get(row.session)
        || typeof row.overCap !== 'boolean'
        || row.overCap !== (row.count > input.escalations.capPerSession)) {
        throw new MergeError(`${label}: malformed escalation bySession entry`);
      }
      seenSessions.add(row.session);
      if (row.overCap) expectedOverCap.set(row.session, row.count);
    }
    if (seenSessions.size !== sessionCounts.size) {
      throw new MergeError(`${label}: escalation bySession does not match dispatches`);
    }
    const seenOverCap = new Set();
    for (const row of input.escalations.overCapSessions) {
      if (!isRecord(row) || typeof row.session !== 'string'
        || seenOverCap.has(row.session)
        || !Number.isInteger(row.count) || row.count < 1
        || row.overCap !== true
        || row.count <= input.escalations.capPerSession
        || row.count !== expectedOverCap.get(row.session)) {
        throw new MergeError(`${label}: malformed escalation overCapSessions entry`);
      }
      seenOverCap.add(row.session);
    }
    if (seenOverCap.size !== expectedOverCap.size) {
      throw new MergeError(`${label}: escalation overCapSessions does not match bySession`);
    }

    for (const entry of input.oversized.dispatches) {
      if (!isRecord(entry) || typeof entry.agentType !== 'string' || typeof entry.agentId !== 'string'
        || typeof entry.model !== 'string' || (entry.effort !== null && typeof entry.effort !== 'string')
        || !isFiniteNumber(entry.turns) || entry.turns < 0
        || (entry.peakPromptTokens === null ? entry.complete !== false
          : !isFiniteNumber(entry.peakPromptTokens) || entry.peakPromptTokens < 0)
        || typeof entry.complete !== 'boolean'
        || !Number.isInteger(entry.usageMissingTurns) || entry.usageMissingTurns < 0
        || entry.complete !== (entry.usageMissingTurns === 0)
        || !Array.isArray(entry.reasons) || entry.reasons.some((r) => !OVERSIZE_REASONS.includes(r))) {
        throw new MergeError(`${label}: malformed oversized entry`);
      }
      oversized.push({
        agentType: entry.agentType,
        agentId: entry.agentId,
        model: entry.model,
        effort: entry.effort,
        turns: entry.turns,
        peakPromptTokens: entry.peakPromptTokens,
        reasons: [...entry.reasons],
        complete: entry.complete,
        usageMissingTurns: entry.usageMissingTurns,
        host: input.host,
      });
    }
    for (const entry of input.mainSessions.sessions) mainEntries.push(copyMainEntry(entry, input.host));
  });

  let unpriced = 0;
  const byAgent = [...groups.values()]
    .map((g) => {
      const base = { agentType: g.agentType, model: g.model, effort: g.effort, count: g.count, usage: g.usage };
      if (g.unknown) {
        unpriced += 1;
        return { ...base, estimatedCost: 'unknown', estimatedCostBreakdown: 'unknown' };
      }
      return { ...base, estimatedCost: Number(g.cost.toFixed(6)), estimatedCostBreakdown: roundCost(g.breakdown) };
    })
    .sort((a, b) => b.count - a.count
      || a.agentType.localeCompare(b.agentType)
      || a.model.localeCompare(b.model)
      || String(a.effort).localeCompare(String(b.effort)));
  mismatches.sort((a, b) => String(a.agentType).localeCompare(String(b.agentType))
    || String(a.agentId).localeCompare(String(b.agentId))
    || a.host.localeCompare(b.host));
  escalationDispatches.sort((a, b) => a.session.localeCompare(b.session)
    || a.agentType.localeCompare(b.agentType)
    || a.agentId.localeCompare(b.agentId)
    || a.host.localeCompare(b.host));
  oversized.sort((a, b) => peakOrder(b) - peakOrder(a)
    || a.agentType.localeCompare(b.agentType)
    || a.agentId.localeCompare(b.agentId)
    || a.host.localeCompare(b.host));

  const digests = new Set(sources.map((s) => s.declaredTiersDigest));
  return {
    schemaVersion: SCHEMA_VERSION,
    sources,
    declaredTiers: digests.size > 1 ? 'mixed' : 'consistent',
    window: { since: first.window.since, until: first.window.until, timezone: first.window.timezone },
    pricing: first.pricing,
    byAgent,
    costTotals: { ...roundCost(costTotals), unpricedGroups: unpriced },
    callOverrides,
    mismatches,
    escalations: summarizeEscalations(escalationDispatches, first.escalations.capPerSession, true),
    noDeclaredTier,
    generalPurpose,
    oversized: { thresholds: { ...first.oversized.thresholds }, metric: first.oversized.metric, dispatches: oversized },
    mainSessions: mainSessionsSection(mainEntries),
    skipped,
  };
}

function readMergeInput(file, index) {
  const label = `--merge input #${index + 1}`;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new MergeError(`${label}: cannot be read (${(error && error.code) || 'error'})`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new MergeError(`${label}: not valid JSON`);
  }
}

function buildMergedReport(files) {
  return mergeReports(files.map(readMergeInput));
}

function formatCost(cost) {
  if (cost === 'unknown') return 'unknown';
  const usd = (value) => `$${value.toFixed(4)}`;
  return `${usd(cost.total)} (input ${usd(cost.input)}, output ${usd(cost.output)}, cache read ${usd(cost.cacheRead)}, cache write 5m ${usd(cost.cacheWrite5m)}, 1h ${usd(cost.cacheWrite1h)})`;
}

function formatCountMap(map) {
  return Object.entries(map).map(([k, v]) => `${k} x${v}`).join(', ') || '-';
}

function formatDeviationLine(entry, prefix = '') {
  const host = entry.host ? `${entry.host} ` : '';
  const call = entry.callModel || entry.callEffort ? ` call=${entry.callModel || '-'}@${entry.callEffort || '-'}` : '';
  return `  ${host}${prefix}${entry.agentType} ${entry.agentId}: declared ${entry.declaredModel || '-'}@${entry.declaredEffort || '-'} actual ${entry.actualModel}@${entry.actualEffort || 'default'} [${entry.fields.join(',')}]${call}`;
}

function formatGpSubGroup(lines, label, sub) {
  lines.push(`  ${label}: ${sub.total} dispatches; edits ${sub.buckets.edits}, commands-only ${sub.buckets.commandsOnly}, read-only ${sub.buckets.readOnly}`);
  lines.push(`    models: ${formatCountMap(sub.byModel)}`);
  lines.push(`    triggers: ${formatCountMap(sub.byTrigger)}`);
}

const formatShare = (share) => (share === null ? 'UNKNOWN' : share.toFixed(4));
const formatPeak = (peak) => (peak === null ? 'UNKNOWN' : String(peak));

const HELP_TEXT = [
  'usage: node scripts/dispatch-telemetry-report.js [options]',
  '       node scripts/dispatch-telemetry-report.js --merge FILE [--merge FILE ...] [--json]',
  '       node scripts/dispatch-telemetry-report.js --dispatch TOOL_USE_ID [options]',
  'options: --root DIR --since TIME --until TIME --project SUBSTR --agents-dir DIR --host LABEL --json --help',
  '--merge requires mainSessions entries and totals with the current completeness counters:',
  '  corruptLines, subagentUsageMissingTurns, subagentSkippedDispatches, subagentCorruptLines.',
  'Reports missing these counters cannot be merged; regenerate them with this version first.',
].join('\n') + '\n';

function shareUnknownNote(entry) {
  const reasons = [];
  if (entry.corruptLines > 0) reasons.push('parent transcript has corrupt lines');
  if (entry.usageMissingTurns > 0) reasons.push('parent turns are missing usage');
  if (entry.subagentUsageMissingTurns > 0) reasons.push('sub-agent turns are missing usage');
  if (entry.subagentSkippedDispatches > 0) reasons.push('sub-agent dispatches were skipped');
  if (entry.subagentCorruptLines > 0) reasons.push('sub-agent transcripts have corrupt lines');
  return ` (share UNKNOWN: ${reasons.join('; ') || 'measurement completeness could not be established'})`;
}

function formatMainSessionLine(entry) {
  const shareNote = entry.shareComplete ? '' : shareUnknownNote(entry);
  const cost = entry.estimatedCost === 'unknown' ? 'unknown' : `$${entry.estimatedCost.toFixed(4)}`;
  const unknown = entry.usageMissingTurns === 0 ? '' : ` UNKNOWN: ${entry.usageMissingTurns} turn(s) without usage`;
  return `  ${entry.host ? `${entry.host} ` : ''}${entry.session}: turns ${entry.turns}, prompt ${entry.promptTokens}, output ${entry.outputTokens}, peak ${formatPeak(entry.peakPromptTokens)}, share ${formatShare(entry.orchestratorShare)}${shareNote}, cost ${cost}${unknown}`;
}

function formatMainSessions(main) {
  const t = main.totals;
  const unknown = t.usageMissingTurns > 0 ? ` UNKNOWN: ${t.usageMissingTurns} turn(s) without usage` : '';
  return [
    `main sessions (orchestrator; prompt proxy): ${t.sessions} session${t.sessions === 1 ? '' : 's'}, ${t.turns} turns, prompt ${t.promptTokens}, output ${t.outputTokens}, peak ${formatPeak(t.peakPromptTokens)}, share ${formatShare(t.orchestratorShare)}${unknown}${t.shareComplete ? '' : shareUnknownNote(t)}`,
    ...main.sessions.map(formatMainSessionLine),
  ];
}

function formatText(report) {
  const lines = [];
  const w = report.window;
  lines.push(`dispatch telemetry (since ${w.since || '-'} until ${w.until || '-'}, tz ${w.timezone})`);
  if (Array.isArray(report.sources)) {
    lines.push(`sources: ${report.sources.map((src) => `${src.host} (skipped ${src.skippedTotal})`).join(', ')}; declared tiers ${report.declaredTiers}`);
  }
  lines.push('');
  lines.push('agentType x model@effort: count, tokens (in/out/cache read/cache write), estimated cost');
  if (report.byAgent.length === 0) lines.push('  (no dispatches)');
  for (const e of report.byAgent) {
    const u = e.usage;
    lines.push(`  ${e.agentType}  ${e.model}@${e.effort || 'default'}  x${e.count}  ${u.inputTokens}/${u.outputTokens}/${u.cacheReadTokens}/${u.cacheCreationTokens}  ${formatCost(e.estimatedCostBreakdown)}`);
  }
  const t = report.costTotals;
  lines.push(`  estimated cost total ${formatCost(t)}; ${t.unpricedGroups} unpriced group${t.unpricedGroups === 1 ? '' : 's'}`);
  lines.push(`  price table verified ${report.pricing.verifiedOn} (${report.pricing.basis}); unlisted models are "unknown"`);
  lines.push('');
  const o = report.callOverrides;
  lines.push(`Agent calls: ${o.total} total, ${o.withModel} with model, ${o.withEffort} with effort`);
  lines.push('');
  lines.push(`mismatches vs role defaults & built-in rules: ${report.mismatches.length} (${report.noDeclaredTier} dispatches have no declared tier)`);
  for (const m of report.mismatches) lines.push(formatDeviationLine(m));
  lines.push('');
  const esc = report.escalations;
  lines.push(`escalations (explicit call upgrades; cap ${esc.capPerSession}/session): ${esc.dispatches.length} dispatch${esc.dispatches.length === 1 ? '' : 'es'}, ${esc.bySession.length} session${esc.bySession.length === 1 ? '' : 's'}, ${esc.overCapSessions.length} over cap (>${esc.capPerSession})`);
  for (const s of esc.bySession) {
    lines.push(`  session ${s.host ? `${s.host} ` : ''}${s.session}: ${s.count} escalation${s.count === 1 ? '' : 's'}${s.overCap ? ` [OVER CAP >${esc.capPerSession}]` : ''}`);
  }
  for (const e of esc.dispatches) lines.push(formatDeviationLine(e, `${e.session} `));
  lines.push('');
  const g = report.generalPurpose;
  lines.push(`general-purpose: ${g.total} dispatches; edits ${g.buckets.edits}, commands-only ${g.buckets.commandsOnly}, read-only ${g.buckets.readOnly}; haiku edits ${g.haikuEdits}`);
  lines.push(`  models: ${formatCountMap(g.byModel)}`);
  lines.push(`  triggers: ${formatCountMap(g.byTrigger)}`);
  formatGpSubGroup(lines, 'built-in command triggers', g.builtinCommand);
  formatGpSubGroup(lines, 'role-candidate triggers', g.roleCandidates);
  lines.push('');
  const ov = report.oversized;
  lines.push(`oversized dispatches (>${ov.thresholds.turns} turns or >${Math.round(ov.thresholds.promptTokens / 1000)}k prompt tokens; prompt proxy): ${ov.dispatches.length}`);
  for (const d of ov.dispatches) {
    lines.push(`  ${d.host ? `${d.host} ` : ''}${d.agentType} ${d.agentId}: turns ${d.turns}, peak ${d.peakPromptTokens === null ? 'UNKNOWN' : `${Math.round(d.peakPromptTokens / 1000)}k`} [${d.reasons.join(',') || '-'}]${d.complete ? '' : ` UNKNOWN: ${d.usageMissingTurns} turn(s) without usage`}`);
  }
  lines.push('');
  lines.push(...formatMainSessions(report.mainSessions));
  lines.push('');
  const s = report.skipped;
  lines.push(`skipped: ${s.total} (missing root ${s.missingRoot}, corrupt JSON ${s.corruptJson}, missing transcript ${s.missingTranscript}, no assistant turn ${s.noAssistantTurn}, missing parent ${s.missingParent}, unreadable ${s.unreadable}, undated ${s.undated})`);
  return `${lines.join('\n')}\n`;
}

function readMetaFile(file) {
  try {
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isRecord(meta) ? meta : null;
  } catch {
    return null;
  }
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

function listMetaFiles(subDir) {
  try {
    return fs.readdirSync(subDir).filter((n) => /^agent-.+\.meta\.json$/.test(n)).sort().map((n) => path.join(subDir, n));
  } catch {
    return [];
  }
}

function findDispatchMeta(root, project, toolUseId) {
  const filter = project ? String(project) : '';
  for (const projectName of listDirs(root).filter((n) => filter === '' || n.includes(filter)).sort()) {
    for (const session of listDirs(path.join(root, projectName)).sort()) {
      for (const file of listMetaFiles(path.join(root, projectName, session, 'subagents'))) {
        const meta = readMetaFile(file);
        if (meta && meta.toolUseId === toolUseId) return { file, meta };
      }
    }
  }
  return null;
}

// A value that fails safeName is unknown here, never the generic `other`.
function nameOrNull(value) {
  if (typeof value !== 'string' || !value) return null;
  const name = safeName(value);
  return name === 'other' ? null : name;
}

function evidenceOf(error) {
  if (error === null) return 'ok';
  return error === 'ENOENT' ? 'missing' : 'unreadable';
}

// Requested values: the meta wins, the parent Agent call input fills the gaps.
function requestedFor(found, toolUseId) {
  const sessionDir = path.dirname(path.dirname(found.file));
  const needsParent = !nameOrNull(found.meta.model) || !nameOrNull(found.meta.effort);
  const parent = needsParent ? scanParent(`${sessionDir}.jsonl`, { corruptJson: 0 }) : { calls: new Map() };
  const call = parent.calls.get(toolUseId) || {};
  return {
    model: nameOrNull(found.meta.model) || nameOrNull(call.model),
    effort: nameOrNull(found.meta.effort) || nameOrNull(call.effort),
  };
}

// Effective model/effort recorded by the Host for ONE dispatch, keyed by the
// parent Agent call's toolUseId. Returns null when no subagent matches.
function resolveDispatch(options = {}) {
  const root = options.root || path.join(os.homedir(), '.claude', 'projects');
  const toolUseId = String(options.dispatch);
  const found = findDispatchMeta(root, options.project, toolUseId);
  if (!found) return null;
  const transcript = found.file.replace(/\.meta\.json$/, '.jsonl');
  const scan = scanSubagent(transcript, { corruptJson: 0, unreadable: 0, total: 0 });
  const requested = requestedFor(found, toolUseId);
  return {
    toolUseId,
    agentType: nameOrNull(found.meta.agentType),
    model: nameOrNull(scan.model),
    effort: nameOrNull(scan.effort),
    requestedModel: requested.model,
    requestedEffort: requested.effort,
    evidence: evidenceOf(scan.error),
  };
}

function formatDispatch(result) {
  const lines = [
    `Model/effort: ${result.model || 'UNKNOWN'} / ${result.effort || 'UNKNOWN'}`,
    `Requested (Agent call): ${result.requestedModel || 'omitted'} / ${result.requestedEffort || 'omitted'}`,
  ];
  if (result.evidence !== 'ok') lines.push(`Evidence: ${result.evidence} transcript`);
  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const options = {};
  const valued = { '--dispatch': 'dispatch', '--root': 'root', '--since': 'since', '--until': 'until', '--project': 'project', '--agents-dir': 'agentsDir', '--host': 'host' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--merge') {
      if (i + 1 >= argv.length) throw new UsageError('--merge requires a value');
      options.merge = [...(options.merge || []), argv[i + 1]];
      i += 1;
    } else if (Object.prototype.hasOwnProperty.call(valued, arg)) {
      if (i + 1 >= argv.length) throw new UsageError(`${arg} requires a value`);
      options[valued[arg]] = argv[i + 1];
      i += 1;
    } else {
      throw new UsageError(`unknown argument "${arg}"`);
    }
  }
  if (options.merge) {
    const clash = ['root', 'since', 'until', 'project', 'agentsDir'].find((key) => options[key] !== undefined);
    if (clash) {
      const flag = Object.keys(valued).find((name) => valued[name] === clash);
      throw new UsageError(`--merge cannot be combined with ${flag}`);
    }
  }
  if (options.dispatch !== undefined) {
    const clash = ['merge', 'since', 'until', 'host'].find((key) => options[key] !== undefined);
    if (clash) throw new UsageError(`--dispatch cannot be combined with --${clash}`);
  }
  return options;
}

function runDispatch(options, stdout, stderr) {
  const result = resolveDispatch(options);
  if (!result) {
    stderr.write(`dispatch-telemetry-report: no subagent dispatch with toolUseId ${JSON.stringify(String(options.dispatch))}\n`);
    return 1;
  }
  stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatDispatch(result));
  return 0;
}

function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let options;
  let report;
  let output;
  try {
    options = parseArgs(argv);
    if (options.help) {
      stdout.write(HELP_TEXT);
      return 0;
    }
    if (options.dispatch !== undefined) return runDispatch(options, stdout, stderr);
    report = options.merge ? buildMergedReport(options.merge) : buildReport(options);
    output = options.json ? `${JSON.stringify(report, null, 2)}\n` : formatText(report);
  } catch (error) {
    const message = String((error && error.message) || 'unexpected error').split('\n')[0];
    stderr.write(`dispatch-telemetry-report: ${message}\n`);
    return error instanceof UsageError ? 64 : 1;
  }
  stdout.write(output);
  return 0;
}

module.exports = Object.freeze({
  PRICE_TABLE, UsageError, MergeError, buildMergedReport, buildReport, formatText, main, mergeReports, modelMatches, parseArgs, parseBound, resolveDispatch,
});

if (require.main === module) process.exitCode = main();
