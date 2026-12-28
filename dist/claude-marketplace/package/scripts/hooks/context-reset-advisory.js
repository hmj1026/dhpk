'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_THRESHOLD_TOKENS = 400000;
const ADVISORY_INTERVAL_TOKENS = 100000;
const MAX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_READ_BYTES = 4 * 1024 * 1024;
const MAX_PROJECT_CONFIG_BYTES = 1024 * 1024;
const LEDGER_SCRIPT = path.join(__dirname, '..', 'batch-ledger.js');
const LOCK_ATTEMPTS = 20;
const LOCK_WAIT_MS = 10;
const LOCK_STALE_MS = 10000;

function projectOf(input) {
  const declared = input.project_dir || input.projectDir || process.env.CLAUDE_PROJECT_DIR;
  const candidate = typeof declared === 'string' && declared.trim()
    ? declared.trim()
    : (typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : process.cwd());
  try {
    const result = spawnSync('git', ['-C', candidate, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 250,
    });
    if (result.status === 0 && result.stdout.trim()) return fs.realpathSync(result.stdout.trim());
  } catch (_) { /* use the declared directory when it is not in a Git worktree */ }
  try { return fs.realpathSync(candidate); } catch (_) { return null; }
}

function safeReadFile(file, maxBytes) {
  let descriptor;
  try {
    const flags = fs.constants.O_RDONLY
      | (Number.isInteger(fs.constants.O_NOFOLLOW) ? fs.constants.O_NOFOLLOW : 0)
      | (Number.isInteger(fs.constants.O_NONBLOCK) ? fs.constants.O_NONBLOCK : 0);
    descriptor = fs.openSync(file, flags);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maxBytes || fs.realpathSync(file) !== file) return null;
    const current = fs.lstatSync(file);
    if (current.dev !== stat.dev || current.ino !== stat.ino) return null;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    return offset === bytes.length ? bytes.toString('utf8') : null;
  } catch (_) {
    return null;
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch (_) { /* already closed */ }
    }
  }
}

function projectOption(project, key) {
  if (!project) return { found: false };
  const candidates = ['.claude/settings.local.json', '.claude/settings.json']
    .map((name) => path.join(project, name));
  let selected = null;
  for (const candidate of candidates) {
    try {
      fs.lstatSync(candidate);
      selected = candidate;
      break;
    } catch (_) { /* choose the next file only when this one is absent */ }
  }
  if (!selected) return { found: false };
  const contents = safeReadFile(selected, MAX_PROJECT_CONFIG_BYTES);
  if (contents === null) return { found: false };
  try {
    const config = JSON.parse(contents);
    const options = config.pluginConfigs?.['dhpk@dhpk']?.options;
    if (options && Object.hasOwn(options, key)) return { found: true, value: options[key] };
  } catch (_) { /* invalid advisory settings fall back to defaults */ }
  return { found: false };
}

function cleanProfile(value) {
  return value === 'minimal' || value === 'strict' || value === 'standard' ? value : 'standard';
}

function profileFor(project) {
  const projectValue = projectOption(project, 'hook_profile');
  if (process.env.DHPK_HOOK_PROFILE) return cleanProfile(process.env.DHPK_HOOK_PROFILE);
  if (projectValue.found) return cleanProfile(projectValue.value);
  return cleanProfile(process.env.CLAUDE_PLUGIN_OPTION_HOOK_PROFILE || 'standard');
}

function parseThreshold(value) {
  let numeric = value;
  if (typeof value === 'string' && /^\d+$/.test(value)) numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric < 0) return DEFAULT_THRESHOLD_TOKENS;
  return numeric;
}

function thresholdFor(project) {
  const projectValue = projectOption(project, 'context_reset_advisory_tokens');
  if (projectValue.found) return parseThreshold(projectValue.value);
  const envName = 'CLAUDE_PLUGIN_OPTION_CONTEXT_RESET_ADVISORY_TOKENS';
  if (Object.hasOwn(process.env, envName)) return parseThreshold(process.env[envName]);
  return DEFAULT_THRESHOLD_TOKENS;
}

function transcriptOf(input) {
  return input.transcript_path || input.transcript || null;
}

function sessionOf(input) {
  return input.session_id || input.sessionId || null;
}

function hasAgentId(input) {
  return [input.agent_id, input.agentId].some((value) => typeof value === 'string' && value.trim() !== '');
}

function promptUsage(record) {
  if (!record || record.type !== 'assistant' || record.isSidechain === true) return null;
  if (!record.message || typeof record.message !== 'object') return null;
  const usage = record.message.usage;
  if (!usage || typeof usage !== 'object') return null;
  const fields = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens];
  if (!fields.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) return null;
  const total = fields[0] + fields[1] + fields[2];
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

function latestPromptUsage(transcript) {
  if (typeof transcript !== 'string' || !transcript) return null;
  let descriptor;
  try {
    const flags = fs.constants.O_RDONLY
      | (Number.isInteger(fs.constants.O_NOFOLLOW) ? fs.constants.O_NOFOLLOW : 0)
      | (Number.isInteger(fs.constants.O_NONBLOCK) ? fs.constants.O_NONBLOCK : 0);
    descriptor = fs.openSync(transcript, flags);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size === 0) return null;
    return scanBackwards(descriptor, stat.size);
  } catch (_) {
    return null;
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch (_) { /* already closed */ }
    }
  }
}

function readChunk(descriptor, start, length) {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = fs.readSync(descriptor, bytes, offset, length - offset, start + offset);
    if (count === 0) return null;
    offset += count;
  }
  return bytes;
}

function usageInLines(text) {
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index]) continue;
    try {
      const usage = promptUsage(JSON.parse(lines[index]));
      if (usage !== null) return usage;
    } catch (_) { /* a malformed line does not hide earlier usage */ }
  }
  return null;
}

// Reads the transcript backwards in chunks. `pending` holds the incomplete
// leading fragment of the data read so far; it joins the next older chunk.
function scanBackwards(descriptor, size) {
  let position = size;
  let pending = Buffer.alloc(0);
  let totalRead = 0;
  while (position > 0 && totalRead < MAX_TRANSCRIPT_READ_BYTES) {
    const length = Math.min(position, MAX_TRANSCRIPT_TAIL_BYTES, MAX_TRANSCRIPT_READ_BYTES - totalRead);
    position -= length;
    const chunk = readChunk(descriptor, position, length);
    if (chunk === null) return null;
    totalRead += length;
    const data = Buffer.concat([chunk, pending]);
    const lineStart = position > 0 ? data.indexOf(10) + 1 : 0;
    if (position > 0 && lineStart === 0) {
      pending = data;
      continue;
    }
    pending = data.subarray(0, lineStart > 0 ? lineStart - 1 : 0);
    const usage = usageInLines(data.subarray(lineStart).toString('utf8'));
    if (usage !== null) return usage;
  }
  return null;
}

function sessionStatePath(sessionId, options = {}) {
  const stateDir = options.stateDir
    || process.env.DHPK_CONTEXT_RESET_ADVISORY_STATE_DIR
    || path.join(os.homedir(), '.claude', 'dhpk', 'context-reset-advisory');
  const name = crypto.createHash('sha256').update(String(sessionId)).digest('hex');
  return { dir: stateDir, state: path.join(stateDir, `${name}.json`), lock: path.join(stateDir, `${name}.lock`) };
}

function readState(file) {
  try {
    const raw = safeReadFile(file, 4096);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return Number.isSafeInteger(parsed.lastAdvised) && parsed.lastAdvised >= 0 ? parsed : null;
  } catch (_) { return null; }
}

function waitBriefly(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function withStateLock(paths, action) {
  try { fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 }); } catch (_) { return null; }
  try {
    const stat = fs.lstatSync(paths.dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  } catch (_) { return null; }

  let locked = false;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      fs.mkdirSync(paths.lock, { mode: 0o700 });
      fs.writeFileSync(path.join(paths.lock, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
      locked = true;
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') return null;
      try {
        if (Date.now() - fs.statSync(paths.lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(paths.lock, { recursive: true, force: true });
          continue;
        }
      } catch (_) { /* another process released the lock */ }
      waitBriefly(LOCK_WAIT_MS);
    }
  }
  if (!locked) return null;
  try { return action(); }
  catch (_) { return null; }
  finally {
    try { fs.rmSync(paths.lock, { recursive: true, force: true }); } catch (_) { /* cleanup is best effort */ }
  }
}

function writeState(file, value) {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
    return true;
  } catch (_) {
    try { fs.rmSync(temporary, { force: true }); } catch (_) { /* best effort */ }
    return false;
  }
}

function cleanupSession(input, options = {}) {
  const sessionId = sessionOf(input);
  if (!sessionId) return;
  const paths = sessionStatePath(sessionId, options);
  try { fs.rmSync(paths.state, { force: true }); } catch (_) { /* SessionEnd is best effort */ }
  try { fs.rmSync(paths.lock, { recursive: true, force: true }); } catch (_) { /* SessionEnd is best effort */ }
}

function formatTokens(value) {
  return value.toLocaleString('en-US');
}

function advisoryResult(measured, threshold) {
  const systemMessage = `Context Reset advisory: prompt size is ${formatTokens(measured)} tokens; threshold is ${formatTokens(threshold)}.`;
  const additionalContext = [
    `The latest prompt proxy is ${formatTokens(measured)} tokens, above the configured ${formatTokens(threshold)}-token threshold.`,
    'Do not interrupt the current step. Act at the next phase boundary.',
    'There, commit the current step and write the remaining work, also a single task, to .claude/artifacts/checkpoints/batch-ledger-<slug>.md, following the Batch Ledger and Context Reset rule.',
    `Then run \`node "${LEDGER_SCRIPT}" check <ledger>\`, correct each FAIL line, and ask the user for a Context Reset as it prints. Do not suggest compaction, because it loses detail.`,
  ].join(' ');
  return {
    systemMessage,
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext },
  };
}

function processEvent(input, options = {}) {
  try {
    if (!input || typeof input !== 'object') return null;
    if (hasAgentId(input)) return null;
    if (options.cleanup || input.hook_event_name === 'SessionEnd') {
      cleanupSession(input, options);
      return null;
    }
    if (input.hook_event_name && input.hook_event_name !== 'PostToolUse') return null;

    const project = projectOf(input);
    if (profileFor(project) === 'minimal') return null;
    const threshold = thresholdFor(project);
    if (threshold === 0) return null;
    const sessionId = sessionOf(input);
    if (!sessionId) return null;
    const measured = latestPromptUsage(transcriptOf(input));
    if (measured === null) return null;

    const paths = sessionStatePath(sessionId, options);
    return withStateLock(paths, () => {
      if (measured <= threshold) {
        try { fs.rmSync(paths.state, { force: true }); } catch (_) { /* best effort reset */ }
        return null;
      }
      const prior = readState(paths.state);
      if (prior && measured - prior.lastAdvised < ADVISORY_INTERVAL_TOKENS) return null;
      if (!writeState(paths.state, { lastAdvised: measured })) return null;
      return advisoryResult(measured, threshold);
    });
  } catch (_) {
    return null;
  }
}

function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (input.length < 1024 * 1024) input += chunk.slice(0, 1024 * 1024 - input.length);
  });
  process.stdin.on('end', () => {
    try {
      const payload = JSON.parse(input || '{}');
      const result = processEvent(payload, { cleanup: process.argv.includes('--cleanup') });
      if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (_) {
      // Hook measurement failures are advisory-only and never fail the tool call.
    }
  });
}

if (require.main === module) main();

module.exports = {
  MAX_TRANSCRIPT_READ_BYTES,
  latestPromptUsage,
  processEvent,
};
