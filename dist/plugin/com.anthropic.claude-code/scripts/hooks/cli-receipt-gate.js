#!/usr/bin/env node
'use strict';

// SubagentStart, SubagentStop and file-write PreToolUse hook of the four CLI
// roles (#2758). Such a role may not end without a receipt of its own CLI run.
// The start records the agent and gives it its id as the launcher task id. The
// stop looks for the receipt. One agent id is blocked at most two times (once
// per reason), also when the Host starts it again to continue. A file write tool of such a role is refused in a work tree,
// except below .claude/artifacts/. An error of this hook never blocks.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readBoundedJson } = require('../lib/bounded-filesystem');
const { ROLES } = require('../lib/cli-registry');

// The receipt and the context.json of its run agree on each of these.
const RUN_FIELDS = Object.freeze(['task_id', 'attempt_id', 'provider', 'requested_role', 'effective_role']);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_TAIL_BYTES = 1024 * 1024;
const MAX_NAMED_PATHS = 8;
const MAX_LINK_DEPTH = 40;
// File times have a coarser clock than Date.now().
const CLOCK_SKEW_MS = 100;
// A RESULT line. The template "DONE | PARTIAL | BLOCKED" is not a status.
const STATUS_LINE = /^[ \t>*_`#-]*RESULT:[ \t*_`]*(BLOCKED|PARTIAL|DONE)\b(?![ \t*_`]*\|)/m;
// A receipt path in a report: a plain word, between quotes, or after "receipt=".
const NAMED_RECEIPTS = Object.freeze([
  /(?:^|[\s=`'"([<])(?<file>\/[^\s`'"<>()[\];,]*receipt\.json)/g,
  /(?<quote>[`'"])(?<file>\/(?:(?!\k<quote>)[^\n])*receipt\.json)\k<quote>/g,
  /receipt=(?<file>\/[^\n]*?receipt\.json)/g,
]);
// The host notices that subagent-stop-verify.sh also knows. A test compares the two.
const INTERRUPTION_MAX_CHARS = 400;
const INTERRUPTIONS = Object.freeze([
  /^You.ve hit your (5-hour |weekly |session )?limit/,
  /^Please run \/login/,
  /^API Error: (401|403|429|5[0-9][0-9])/,
  /^Credit balance is too low/,
  /^Prompt is too long/,
]);

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function isInterruption(message) {
  const value = text(message);
  if (value.length > INTERRUPTION_MAX_CHARS) return false;
  return INTERRUPTIONS.some((pattern) => pattern.test(value));
}

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 2000 });
  return result.status === 0 ? result.stdout : '';
}

function projectRoot(input) {
  const declared = text(process.env.CLAUDE_PROJECT_DIR);
  if (declared) return declared;
  const cwd = text(input.cwd) || process.cwd();
  return git(cwd, ['rev-parse', '--show-toplevel']).trim() || cwd;
}

const sessionsDir = (root) => path.join(root, '.claude', 'artifacts', 'sessions');
const stateFile = (root, id) => path.join(sessionsDir(root), 'cli-receipt-gate', `${id}.json`);

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function readState(file) {
  const state = readBoundedJson(file, MAX_JSON_BYTES).data;
  return state && Number.isFinite(state.started_at) && Array.isArray(state.blocked) ? state : null;
}

// A Host starts the same id again when a stopped agent continues. The first
// start and the reasons already used stay, so an earlier receipt stays valid.
function onStart(agent) {
  if (!agent.id) return null;
  const now = Date.now();
  const earlier = readState(agent.file);
  writeState(agent.file, {
    agent_id: agent.id, agent_type: agent.role, started_at: now, blocked: [], ...earlier, continued_at: now,
  });
  const context = `dhpk: your agent id is ${agent.id}. Pass it to the CLI launcher as --task-id ${agent.id} `
    + `(run directory .claude/artifacts/cli-dispatch/${agent.id}-<attempt-id>/). `
    + 'Without a receipt of your own CLI run, the end of this agent is blocked.';
  return { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: context } };
}

function readTail(file) {
  if (!file) return '';
  let descriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  } catch (_) {
    return ''; // No transcript: only the last message is read.
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) return '';
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_TAIL_BYTES));
    const length = fs.readSync(descriptor, buffer, 0, buffer.length, stat.size - buffer.length);
    return buffer.toString('utf8', 0, length);
  } finally {
    fs.closeSync(descriptor);
  }
}

function assistantEntries(input) {
  const file = text(input.agent_transcript_path) || text(input.transcript_path);
  return readTail(file).split('\n').flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return entry && entry.type === 'assistant' && entry.message ? [entry] : [];
    } catch (_) {
      return []; // A cut or damaged line.
    }
  });
}

const blocksOf = (entry) => (Array.isArray(entry.message.content) ? entry.message.content.filter(Boolean) : []);

function syntheticInterruption(entries) {
  const last = entries[entries.length - 1];
  if (!last || last.message.model !== '<synthetic>') return false;
  const content = typeof last.message.content === 'string'
    ? last.message.content : blocksOf(last).map((block) => text(block.text)).join(' ');
  return isInterruption(content);
}

// The report that this run handed back through a tool call, if there is one.
function handback(entries, since) {
  const messages = entries
    .filter((entry) => !(Date.parse(entry.timestamp) < since))
    .flatMap(blocksOf)
    .filter((block) => block.type === 'tool_use' && block.name === 'SubagentHandback')
    .map((block) => text(block.input && block.input.message));
  return messages.length ? messages[messages.length - 1] : '';
}

// Regular file only; the content is data and is never executed.
function readRunFile(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (_) {
    return null; // Absent is the normal case.
  }
  if (!stat.isFile() || stat.size > MAX_JSON_BYTES) return null;
  const data = readBoundedJson(file, MAX_JSON_BYTES).data;
  return data && typeof data === 'object' ? { data, stat } : null;
}

// A run file of the user with mode 0600: the receipt and its context.
function readPrivateRunFile(file) {
  const found = readRunFile(file);
  if (!found) return null;
  const { stat } = found;
  const owned = typeof process.getuid !== 'function' || stat.uid === process.getuid();
  return owned && (stat.mode & 0o777) === 0o600 ? found : null;
}

// The CLI of a receipt comes from the context beside it, not from the role name.
function readReceipt(file, agent, since) {
  const found = readPrivateRunFile(file);
  if (!found || found.stat.mtimeMs < since - CLOCK_SKEW_MS) return null;
  const { data } = found;
  if (data.schema !== 'dhpk.cli.receipt.v1') return null;
  const context = readPrivateRunFile(path.join(path.dirname(file), 'context.json'))?.data;
  if (context?.schema !== 'dhpk.cli.context.v1') return null;
  if (!RUN_FIELDS.every((key) => text(context[key]) && context[key] === data[key])) return null;
  const { provider, requested_role: role, effective_role: effective } = context;
  const permitted = Object.hasOwn(ROLES, role) && ROLES[role].cli === provider;
  return role === agent.role && effective === role && permitted ? data : null;
}

function worktreeRoots(input, root) {
  const listed = git(root, ['worktree', 'list', '--porcelain']).split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  return [...new Set([root, text(input.cwd), ...listed].filter(Boolean))];
}

// Run directories of this task id: <task-id>-<attempt-id>.
function runDirectories(roots, id) {
  return roots.flatMap((root) => {
    const base = path.join(root, '.claude', 'artifacts', 'cli-dispatch');
    try {
      return fs.readdirSync(base).filter((name) => name.startsWith(`${id}-`)).map((name) => path.join(base, name));
    } catch (_) {
      return []; // This worktree has no CLI run.
    }
  });
}

function stillRunning(directory, id) {
  if (fs.existsSync(path.join(directory, 'receipt.json'))) return false;
  const context = readRunFile(path.join(directory, 'context.json'));
  if (!context || context.data.task_id !== id) return false;
  const limit = context.data.timeout_secs;
  if (!Number.isInteger(limit)) return false;
  return limit === 0 || context.stat.mtimeMs + limit * 1000 > Date.now();
}

const namedPaths = (reports) => [...new Set(
  reports.flatMap((report) => NAMED_RECEIPTS.flatMap((form) => [...report.matchAll(form)].map((match) => match.groups.file))),
)].slice(0, MAX_NAMED_PATHS);

// 'valid', 'unbound' (a context of the dispatcher), 'running' or 'missing'.
function judge(input, agent, state, reports, status) {
  const directories = runDirectories(worktreeRoots(input, agent.root), agent.id);
  const read = (file) => readReceipt(file, agent, state.started_at);
  const named = namedPaths(reports).map(read).filter(Boolean);
  const searched = directories.map((directory) => read(path.join(directory, 'receipt.json'))).filter(Boolean);
  const accepted = (data) => data.task_id === agent.id
    && (status === 'PARTIAL' || (data.status === 'SUCCEEDED' && data.exit_code === 0));
  if ([...searched, ...named].some(accepted)) return 'valid';
  if (named.some((data) => data.task_id !== agent.id)) return 'unbound';
  return directories.some((directory) => stillRunning(directory, agent.id)) ? 'running' : 'missing';
}

function blockReason(verdict, id) {
  if (verdict === 'running') {
    return `[cli-receipt-gate] The CLI still runs for task id ${id}. Wait for the launcher to end, then report from its result.`;
  }
  return '[cli-receipt-gate] There is no valid receipt of your CLI run. If the CLI already ran, do not run it again: '
    + 'name the absolute path of its receipt.json in the report as receipt=<path>; the context.json of that run '
    + 'must be beside it. When the run did not succeed, '
    + 'report the status that your role file gives, "RESULT: PARTIAL" or "RESULT: BLOCKED". '
    + `If it did not run, run the launcher of your role with --task-id ${id}, `
    + 'or return "RESULT: BLOCKED" with the reason. Do not do the task yourself.';
}

// The agent ends. The record goes to the dispatch log of subagent-stop-verify.sh.
function endWithoutReceipt(agent, receipt, why) {
  const record = {
    ts: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    agent_type: agent.type, agent_id: agent.id, cli_receipt: receipt, cli_receipt_reason: why,
  };
  fs.mkdirSync(sessionsDir(agent.root), { recursive: true });
  fs.appendFileSync(path.join(sessionsDir(agent.root), 'subagent-dispatch.jsonl'), `${JSON.stringify(record)}\n`);
  return {
    systemMessage: `dhpk: ${agent.type} (${agent.id || 'unknown'}) ended with no CLI receipt of its own (${why}); `
      + 'do not take its result as a verified CLI run.',
  };
}

// The last RESULT line of an agent id also holds for a later answer without one.
function lastStatus(agent, state, reported) {
  if (!state || !reported || state.status === reported) return reported || state?.status;
  try {
    writeState(agent.file, { ...state, status: reported });
  } catch (_) {
    // A later answer without a RESULT line is then checked like the first one.
  }
  return reported;
}

function onStop(input, agent) {
  const entries = assistantEntries(input);
  const earlier = agent.id ? readState(agent.file) : null;
  const last = text(input.last_assistant_message);
  const reports = [handback(entries, earlier ? earlier.continued_at : 0), last].filter(Boolean);
  const reported = reports.map((report) => STATUS_LINE.exec(report)).find(Boolean)?.[1];
  if (isInterruption(last) || syntheticInterruption(entries)) return null;
  const status = lastStatus(agent, earlier, reported);
  if (status === 'BLOCKED') return null;
  const state = earlier && { ...earlier, status };
  if (!state) return endWithoutReceipt(agent, 'none', 'no start record');
  const verdict = judge(input, agent, state, reports, status);
  if (verdict === 'valid') return null;
  if (verdict === 'unbound') return endWithoutReceipt(agent, 'unbound', 'the named receipt has another task id');
  if (state.blocked.includes(verdict)) return endWithoutReceipt(agent, 'none', 'still none after a block');
  // Record the reason first: if the write fails, the agent is not blocked.
  writeState(agent.file, { ...state, blocked: [...state.blocked, verdict] });
  return { decision: 'block', reason: blockReason(verdict, agent.id) };
}

function linkTarget(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink() ? fs.readlinkSync(file) : null;
  } catch (_) {
    return null; // Not there yet.
  }
}

// The file that a write reaches: each part is resolved before the next one, so
// ".." and links act as they do on disk. Parts that do not exist stay as named.
function physicalPath(base, file, depth = 0) {
  if (depth > MAX_LINK_DEPTH) throw new Error('too many links');
  let current = path.isAbsolute(file) ? path.parse(file).root : base;
  for (const part of file.split(path.sep)) {
    if (part === '' || part === '.') continue;
    const next = part === '..' ? path.dirname(current) : path.join(current, part);
    const link = linkTarget(next);
    current = link === null ? next : physicalPath(current, link, depth + 1);
  }
  return current;
}

function writesIntoWorkTree(target) {
  let directory = path.dirname(target);
  while (!fs.existsSync(directory)) directory = path.dirname(directory);
  const top = git(directory, ['rev-parse', '--show-toplevel']).trim();
  if (!top) return false;
  return !target.startsWith(path.join(fs.realpathSync(top), '.claude', 'artifacts') + path.sep);
}

// Judges each name of the target, also as a tool that drops ".." first reads it.
function onWrite(input, role) {
  const base = fs.realpathSync(text(input.cwd) || process.cwd());
  const named = [input.tool_input?.file_path, input.resolvedPath].filter((file) => typeof file === 'string' && file);
  const targets = named.flatMap((file) => [physicalPath(base, file), physicalPath(base, path.resolve(base, file))]);
  const refused = targets.find(writesIntoWorkTree);
  if (!refused) return null;
  return {
    deny: `[cli-receipt-gate] ${role} changes files only through its CLI launcher. A file write tool may write `
      + `below .claude/artifacts/ or outside a Git work tree only, not: ${refused}`,
  };
}

function processEvent(input) {
  const type = text(input.agent_type);
  const role = type.replace(/^dhpk:/, '');
  // Each file write of each session comes here: leave before any other work.
  if (!Object.hasOwn(ROLES, role)) return null;
  const event = text(input.hook_event_name);
  if (event === 'PreToolUse') return onWrite(input, role);
  if (event !== 'SubagentStart' && event !== 'SubagentStop') return null;
  const id = SAFE_ID.test(text(input.agent_id)) ? text(input.agent_id) : '';
  const root = projectRoot(input);
  const agent = { id, role, type, root, file: stateFile(root, id) };
  return event === 'SubagentStart' ? onStart(agent) : onStop(input, agent);
}

function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    try {
      const output = processEvent(JSON.parse(input || '{}'));
      if (output?.deny) {
        // The deny form of pre-edit-guard.sh, which both Hosts read.
        process.stderr.write(`${output.deny}\n`);
        process.exitCode = 2;
      } else if (output) {
        process.stdout.write(`${JSON.stringify(output)}\n`);
      }
    } catch (error) {
      // An error of this hook never blocks an agent.
      process.stderr.write(`[cli-receipt-gate] skipped: ${error.code || error.name}\n`);
    }
  });
}

module.exports = { processEvent };

if (require.main === module) main();
