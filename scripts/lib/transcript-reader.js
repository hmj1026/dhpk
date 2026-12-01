'use strict';

// Shared, read-only transcript readers for Claude Code and Codex session logs.
// The low-level helpers (forEachLine, parseLine, isRecord, toolUses,
// commandNameOf) are shared with scripts/dispatch-telemetry-report.js; the
// session readers normalize both hosts into one event shape for lesson mining.

const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const CHUNK_BYTES = 64 * 1024;
const ERROR_TEXT_MAX = 4000;
const FIRST_LINE_MAX_BYTES = 1024 * 1024;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Reads a file in fixed-size chunks and calls onLine for every non-empty line,
// so a large transcript is never held in memory. Returns null on success or the
// fs error code (ENOENT, EACCES, ...) when the file could not be read.
function forEachLine(file, onLine) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (error) {
    return (error && error.code) || 'EUNKNOWN';
  }
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let pending = '';
    for (;;) {
      const bytes = fs.readSync(fd, buffer, 0, CHUNK_BYTES, null);
      if (bytes === 0) break;
      pending += decoder.write(buffer.subarray(0, bytes));
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.trim() !== '') onLine(line);
        newline = pending.indexOf('\n');
      }
    }
    pending += decoder.end();
    if (pending.trim() !== '') onLine(pending);
    return null;
  } catch (error) {
    return (error && error.code) || 'EUNKNOWN';
  } finally {
    fs.closeSync(fd);
  }
}

function parseLine(line, skipped) {
  try {
    const parsed = JSON.parse(line);
    if (isRecord(parsed)) return parsed;
  } catch {
    // fall through to the counted skip
  }
  skipped.corruptJson += 1;
  return null;
}

function toolUses(record) {
  const content = record && record.message && record.message.content;
  if (record.type !== 'assistant' || !Array.isArray(content)) return [];
  return content.filter((c) => isRecord(c) && c.type === 'tool_use');
}

// Only the harness's own slash-command record qualifies: plain-string content
// that starts with <command-message> or <command-name>, not isMeta.
function commandNameOf(record) {
  if (record.type !== 'user' || record.isMeta === true || !isRecord(record.message)) return null;
  const content = record.message.content;
  if (typeof content !== 'string') return null;
  if (!/^\s*<command-(?:message|name)>/.test(content)) return null;
  const match = /<command-name>\s*([^<\s]+)\s*<\/command-name>/.exec(content);
  return match ? match[1] : null;
}

// ---- normalized session readers -------------------------------------------

const CLAUDE_SYSTEM_PREFIXES = ['<command-', '<local-command-', '<system-reminder>', '<task-notification>'];
const CODEX_SYSTEM_PREFIXES = ['<environment_context>', '<user_instructions>', '# AGENTS.md'];
const CODEX_KNOWN_TYPES = new Set([
  'session_meta',
  'response_item',
  'event_msg',
  'turn_context',
  'token_usage_record',
  'world_state',
]);
const CODEX_ERROR_PATTERN = /exit code:? [1-9]|error|failed/i;

function newSkipped() {
  return { corruptJson: 0, unknown: 0 };
}

function stringOrEmpty(value) {
  return typeof value === 'string' ? value : '';
}

function startsWithAny(text, prefixes) {
  const trimmed = text.trimStart();
  return prefixes.some((prefix) => trimmed.startsWith(prefix));
}

function truncate(text, max) {
  return text.length > max ? text.slice(0, max) : text;
}

function claudePromptText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => isRecord(part) && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function claudeUserEvents(record, ts) {
  if (record.isMeta === true || !isRecord(record.message)) return [];
  const content = record.message.content;
  const events = [];
  if (Array.isArray(content)) {
    for (const item of content) {
      if (isRecord(item) && item.type === 'tool_result' && item.is_error === true) {
        events.push({
          kind: 'tool_error',
          ts,
          tool_use_id: stringOrEmpty(item.tool_use_id),
          text: truncate(toolResultText(item.content), ERROR_TEXT_MAX),
        });
      }
    }
  }
  const text = claudePromptText(content);
  if (text.trim() !== '' && !startsWithAny(text, CLAUDE_SYSTEM_PREFIXES)) {
    events.push({ kind: 'user_prompt', ts, text });
  }
  return events;
}

function claudeToolEvents(record, ts) {
  const events = [];
  for (const use of toolUses(record)) {
    const input = isRecord(use.input) ? use.input : {};
    if (use.name === 'Agent') {
      events.push({
        kind: 'agent_call',
        ts,
        subagent_type: stringOrEmpty(input.subagent_type) || 'unknown',
        model: stringOrEmpty(input.model) || null,
        effort: stringOrEmpty(input.effort) || null,
        description: stringOrEmpty(input.description),
      });
    } else if (use.name === 'Skill' && typeof input.skill === 'string') {
      events.push({ kind: 'skill_call', ts, skill: input.skill });
    }
  }
  return events;
}

function claudeRecordEvents(record) {
  const ts = stringOrEmpty(record.timestamp) || null;
  const command = commandNameOf(record);
  if (command) return [{ kind: 'command', ts, name: command }];
  if (record.type === 'user') return claudeUserEvents(record, ts);
  if (record.type === 'assistant') return claudeToolEvents(record, ts);
  return [];
}

function readClaudeSession(file, observeRecord) {
  const events = [];
  const skipped = newSkipped();
  let records = 0;
  const error = forEachLine(file, (line) => {
    records += 1;
    const record = parseLine(line, skipped);
    if (record === null) return;
    if (typeof record.type !== 'string') {
      skipped.unknown += 1;
      return;
    }
    const recordEvents = claudeRecordEvents(record);
    observeRecord?.(record, recordEvents);
    for (const event of recordEvents) events.push(event);
  });
  return { events, skipped, error, records };
}

function codexUserText(payload) {
  if (!Array.isArray(payload.content)) return '';
  return payload.content
    .filter((part) => isRecord(part) && part.type === 'input_text' && typeof part.text === 'string')
    .filter((part) => !startsWithAny(part.text, CODEX_SYSTEM_PREFIXES))
    .map((part) => part.text)
    .join('\n');
}

function codexOutputText(output) {
  if (typeof output === 'string') return output;
  if (!isRecord(output)) return '';
  if (typeof output.output === 'string') return output.output;
  if (typeof output.content === 'string') return output.content;
  return '';
}

function codexResponseEvents(payload, ts) {
  if (payload.type === 'message' && payload.role === 'user') {
    const text = codexUserText(payload);
    return text.trim() === '' ? [] : [{ kind: 'user_prompt', ts, text }];
  }
  if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
    const text = codexOutputText(payload.output);
    if (!CODEX_ERROR_PATTERN.test(text)) return [];
    return [{
      kind: 'tool_error',
      ts,
      tool_use_id: stringOrEmpty(payload.call_id),
      text: truncate(text, ERROR_TEXT_MAX),
      heuristic: true,
    }];
  }
  return [];
}

function codexMetaEvents(payload, ts) {
  const source = payload.source;
  if (!isRecord(source) || !isRecord(source.subagent)) return [];
  const spawn = source.subagent.thread_spawn;
  const role = isRecord(spawn) && typeof spawn.agent_role === 'string' && spawn.agent_role ? spawn.agent_role : 'unknown';
  return [{ kind: 'agent_call', ts, subagent_type: role }];
}

function codexRecordEvents(record) {
  const ts = stringOrEmpty(record.timestamp) || null;
  const payload = isRecord(record.payload) ? record.payload : {};
  if (record.type === 'response_item') return codexResponseEvents(payload, ts);
  if (record.type === 'session_meta') return codexMetaEvents(payload, ts);
  return [];
}

function readCodexRollout(file) {
  const events = [];
  const skipped = newSkipped();
  let records = 0;
  const error = forEachLine(file, (line) => {
    records += 1;
    const record = parseLine(line, skipped);
    if (record === null) return;
    if (!CODEX_KNOWN_TYPES.has(record.type)) {
      skipped.unknown += 1;
      return;
    }
    for (const event of codexRecordEvents(record)) events.push(event);
  });
  return { events, skipped, error, records };
}

// ---- session file discovery -----------------------------------------------

function parseWindowBound(value, endOfDay) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const [y, m, d] = dateOnly.slice(1).map(Number);
    return endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999).getTime() : new Date(y, m - 1, d).getTime();
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) throw new TypeError(`invalid date "${text}"`);
  return parsed;
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeMtimeMs(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function inWindow(mtimeMs, from, to) {
  if (mtimeMs === null) return false;
  if (from !== null && mtimeMs < from) return false;
  return to === null || mtimeMs <= to;
}

function readFirstLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let text = '';
    let total = 0;
    while (total < FIRST_LINE_MAX_BYTES) {
      const bytes = fs.readSync(fd, buffer, 0, CHUNK_BYTES, null);
      if (bytes === 0) break;
      total += bytes;
      text += buffer.subarray(0, bytes).toString('utf8');
      const newline = text.indexOf('\n');
      if (newline !== -1) return text.slice(0, newline);
    }
    return text;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function codexProjectOf(file) {
  const first = readFirstLine(file);
  if (first === null) return 'codex';
  try {
    const record = JSON.parse(first);
    const cwd = isRecord(record) && isRecord(record.payload) ? record.payload.cwd : null;
    return typeof cwd === 'string' && cwd !== '' ? path.basename(cwd) || 'codex' : 'codex';
  } catch {
    return 'codex';
  }
}

function listClaudeFiles(root, excluded, from, to) {
  const out = [];
  for (const dirent of safeReaddir(root)) {
    if (!dirent.isDirectory() || excluded.has(dirent.name)) continue;
    const dir = path.join(root, dirent.name);
    for (const entry of safeReaddir(dir)) {
      if (!entry.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, entry.name);
      const mtimeMs = safeMtimeMs(file);
      if (inWindow(mtimeMs, from, to)) out.push({ host: 'claude-code', project: dirent.name, file, mtimeMs });
    }
  }
  return out;
}

function listCodexFiles(root, from, to) {
  const out = [];
  const subdirs = (dir) => safeReaddir(dir).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  for (const year of subdirs(root)) {
    for (const month of subdirs(year)) {
      for (const day of subdirs(month)) {
        for (const entry of safeReaddir(day)) {
          if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue;
          const file = path.join(day, entry.name);
          const mtimeMs = safeMtimeMs(file);
          if (inWindow(mtimeMs, from, to)) out.push({ host: 'codex', project: codexProjectOf(file), file, mtimeMs });
        }
      }
    }
  }
  return out;
}

function listSessionFiles(options) {
  const opts = options || {};
  const from = parseWindowBound(opts.since, false);
  const to = parseWindowBound(opts.until, true);
  const excluded = new Set(Array.isArray(opts.excludeProjects) ? opts.excludeProjects : []);
  const files = [];
  if (opts.claudeRoot) {
    files.push(...listClaudeFiles(opts.claudeRoot, excluded,
      opts.includeAllClaude ? null : from, opts.includeAllClaude ? null : to));
  }
  if (opts.codexRoot) {
    for (const item of listCodexFiles(opts.codexRoot, from, to)) {
      if (!excluded.has(item.project)) files.push(item);
    }
  }
  return files.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.file < b.file ? -1 : 1));
}

module.exports = {
  forEachLine,
  parseLine,
  isRecord,
  toolUses,
  commandNameOf,
  readClaudeSession,
  readCodexRollout,
  listSessionFiles,
  parseWindowBound,
};
