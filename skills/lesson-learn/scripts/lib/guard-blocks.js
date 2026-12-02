'use strict';

const { toolUses } = require('./transcript-reader');
const { resolveTarget, readTargets, matchesReadTarget } = require('./read-targets');

const RECOVERY_WINDOW = 5;
const GUARD_REFUSAL = /^(?:<tool_use_error>\s*)?(?:(PreToolUse:Bash hook error:)\s*(?:\[[^\]\r\n]{1,512}\]:\s*)?)?\[bash-guard\]\s*blocked:[ \t]*([^\r\n]+)/i;
const READERS = new Set(['Bash', 'Read', 'Grep', 'Glob']);
const OUTCOMES = ['recovered', 're-blocked', 'abandoned', 'unmatched'];
const REASONS = [
  [/^(?:recursive read without credential exclusions|git listing needs a known working directory)\b/, 'recursive read without credential exclusions'],
  [/^ambiguous read target\b/, 'ambiguous read target'],
  [/^credential (?:read or )?inspection (?:failure|unavailable)\b/, 'credential inspection failure'],
  [/^protected path\b/, 'protected path'],
  [/^unsupported reader syntax\b/, 'unsupported reader syntax'],
  [/^unsupported shell syntax\b/, 'unsupported shell syntax'],
];

const DERIVE_REASONS = new Set([
  'recursive read without credential exclusions',
  'credential inspection failure',
  'ambiguous read target',
  'unsupported reader syntax',
]);

function namedTarget(message) {
  const match = /\b(?:target|path|input file)(?:\s*:\s*|\s+)('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/.exec(message);
  const hint = message.indexOf(';');
  if (!match || (hint >= 0 && hint < match.index)) return null;

  // Historical credential verdicts use Python's ascii() for path operands.
  return match[1].slice(1, -1).replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([\\'"]))/g,
    (whole, short, unicode, wide, quoted) => {
      if (quoted) return quoted;
      const codePoint = Number.parseInt(short ?? unicode ?? wide, 16);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : whole;
    }) || null;
}

function trackGuardBlocks() {
  const turnByMessage = new Map();
  const turns = [];
  const calls = new Map();
  const errors = [];
  let cwd = '';

  function observe(record, events) {
    if (typeof record.cwd === 'string' && record.cwd.startsWith('/')) cwd = record.cwd;
    if (record.type === 'assistant') {
      const messageId = record.message?.id || record.uuid || Symbol();
      if (!turnByMessage.has(messageId)) {
        turnByMessage.set(messageId, turns.length);
        turns.push([]);
      }
      const index = turnByMessage.get(messageId);
      for (const use of toolUses(record)) {
        if (typeof use.id !== 'string' || calls.has(use.id)) continue;
        const call = { id: use.id, name: use.name, input: use.input ?? {}, cwd, index };
        calls.set(use.id, call);
        if (READERS.has(call.name)) turns[index].push(call);
      }
    } else if (record.type === 'user' && record.isMeta !== true && Array.isArray(record.message?.content)) {
      for (const result of record.message.content) {
        if (result?.type !== 'tool_result') continue;
        const call = calls.get(result.tool_use_id);
        if (call && call.success === undefined) call.success = result.is_error !== true;
      }
      for (const event of events) {
        if (event.kind !== 'tool_error' || !event.tool_use_id) continue;
        const refusal = GUARD_REFUSAL.exec(event.text.trimStart());
        if (refusal) errors.push({ event, refusal, cwd });
      }
    }
  }

  function blocks() {
    const result = new Map();
    for (const { event, refusal, cwd: resultCwd } of errors) {
      const call = calls.get(event.tool_use_id);
      // Old, partial transcripts can have a host-tagged Bash result alone.
      if (call ? call.name !== 'Bash' : !refusal[1]) continue;
      const message = refusal[2];
      const target = namedTarget(message);
      const workdir = call?.cwd || resultCwd;
      const targetPath = resolveTarget(target, workdir);
      const reason = REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? 'other bash guard block';
      // A read-related refusal without a named target falls back to the blocked call's own read targets.
      const derived = target || !call || !DERIVE_REASONS.has(reason)
        ? [] : [...new Set(readTargets(call).flatMap(read => read.path ?? []))].sort();
      result.set(event, {
        call,
        timestamp: Date.parse(event.ts),
        callId: event.tool_use_id,
        reason,
        target,
        paths: targetPath ? [targetPath] : derived,
        targetKey: targetPath ?? (target && JSON.stringify([workdir, target]))
          ?? (derived.length > 0 ? JSON.stringify(derived) : null),
      });
    }
    const firstByCall = new Map();
    for (const block of result.values()) {
      if (!block.call || !Number.isFinite(block.timestamp)) continue;
      const first = firstByCall.get(block.callId);
      if (!first || block.timestamp < first.timestamp) firstByCall.set(block.callId, block);
    }
    const blockedByTurn = new Map();
    for (const block of firstByCall.values()) {
      if (!block.targetKey) continue;
      const index = block.call.index;
      if (!blockedByTurn.has(index)) blockedByTurn.set(index, new Set());
      blockedByTurn.get(index).add(block.targetKey);
    }
    const readsByTurn = new Map();
    function outcomeFor(block) {
      if (!block.targetKey) return { outcome: 'unmatched', recoveryTurns: null };
      let reblocked = false;
      if (block.call) {
        const start = block.call.index + 1;
        const end = Math.min(start + RECOVERY_WINDOW, turns.length);
        for (let index = start; index < end; index += 1) {
          if (!readsByTurn.has(index)) {
            readsByTurn.set(index, turns[index].filter(call => call.success).flatMap(readTargets));
          }
          if (block.paths.some(target => readsByTurn.get(index).some(read => matchesReadTarget(target, read)))) {
            return { outcome: 'recovered', recoveryTurns: index - block.call.index };
          }
          reblocked ||= blockedByTurn.get(index)?.has(block.targetKey) === true;
        }
      }
      return { outcome: reblocked ? 're-blocked' : 'abandoned', recoveryTurns: null };
    }
    return { events: result, outcomeFor };
  }

  return { observe, blocks };
}

function summarizeGuardBlocks(candidates) {
  const sessions = new Set();
  const groups = new Map();
  let total = 0;
  for (const { project, sessionId, guardBlock } of candidates) {
    if (!guardBlock) continue;
    const { reason, outcome, recoveryTurns } = guardBlock;
    total += 1;
    sessions.add(JSON.stringify([project, sessionId]));
    if (!groups.has(reason)) {
      groups.set(reason, {
        counts: { total: 0, ...Object.fromEntries(OUTCOMES.map(outcome => [outcome, 0])) },
        turns: [],
      });
    }
    const group = groups.get(reason);
    group.counts.total += 1;
    group.counts[outcome] += 1;
    if (recoveryTurns !== null) group.turns.push(recoveryTurns);
  }
  const byReason = Object.fromEntries([...groups.keys()].sort().map(reason => {
    const { counts, turns } = groups.get(reason);
    turns.sort((a, b) => a - b);
    const middle = Math.floor(turns.length / 2);
    const median = turns.length % 2 === 1 ? turns[middle] : (turns[middle - 1] + turns[middle]) / 2;
    return [reason, {
      ...counts,
      recoveryTurnsTotal: turns.reduce((sum, value) => sum + value, 0),
      recoveryTurnsMedian: turns.length ? median : null,
    }];
  }));
  return { total, sessions: sessions.size, byReason };
}

module.exports = { summarizeGuardBlocks, trackGuardBlocks };
