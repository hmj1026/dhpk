'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync: defaultExecFileSync } = require('node:child_process');
const { parseJsonLines, emptyTrace } = require('../transcript');
const sandbox = require('../sandbox');

// cursor-agent stream-json: tool_call events (started/completed) and one result event.
function parseTranscript(text) {
  const events = parseJsonLines(text);
  const trace = emptyTrace();
  const open = new Map();
  for (const e of events) {
    if (e.type !== 'tool_call' || !e.tool_call) continue;
    const key = e.call_id || JSON.stringify(e.tool_call);
    if (e.subtype === 'started') {
      const shell = e.tool_call.shellToolCall;
      const kind = Object.keys(e.tool_call)[0] || 'tool';
      const args = shell ? { command: shell.args && shell.args.command } : (e.tool_call[kind] || {}).args || {};
      const call = { name: shell ? 'Bash' : kind, input: JSON.stringify(args), output: '', isError: false };
      open.set(key, call);
      trace.calls.push(call);
    } else if (e.subtype === 'completed' && open.has(key)) {
      open.get(key).output = JSON.stringify(e.tool_call);
    }
  }
  const result = events.find((e) => e.type === 'result');
  if (result) {
    trace.finalText = String(result.result || '');
    trace.result = {
      costUSD: 0, durationMs: result.duration_ms || null,
      isError: result.is_error === true || (typeof result.subtype === 'string' && result.subtype !== 'success'),
    };
  }
  return trace;
}

function findCursorBin(dataDir, deps = {}) {
  const fileSystem = deps.fs || fs;
  const versionsDir = path.join(dataDir, 'versions');
  let entries;
  try {
    entries = fileSystem.readdirSync(versionsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new Error(`Cursor CLI versions directory not found at ${versionsDir}; pass --cursor-bin or install the legacy Cursor CLI`);
    }
    throw error;
  }

  const versions = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => ({
      name: entry.name,
      mtimeMs: fileSystem.statSync(path.join(versionsDir, entry.name)).mtimeMs,
    }));
  if (versions.length === 0) {
    throw new Error(`no Cursor CLI versions found under ${versionsDir}; pass --cursor-bin or install the legacy Cursor CLI`);
  }

  versions.sort((left, right) => {
    if (left.name.slice(0, 10) === right.name.slice(0, 10) && left.mtimeMs !== right.mtimeMs) {
      return right.mtimeMs - left.mtimeMs;
    }
    return left.name < right.name ? 1 : left.name > right.name ? -1 : 0;
  });
  const bin = path.join(versionsDir, versions[0].name, 'cursor-agent');
  try {
    if (fileSystem.statSync(bin).isFile()) return bin;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  throw new Error(`Cursor CLI binary not found at ${bin}; pass --cursor-bin`);
}

function runProbe(bin, flag, homeDir, execFileSync) {
  try {
    return execFileSync(bin, [flag], {
      timeout: 10000,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: homeDir },
    });
  } catch (error) {
    const reason = error.code === 'ETIMEDOUT' ? 'timed out' : 'failed';
    const detail = error.code || 'execution error';
    throw new Error(`cursor binary ${bin} ${reason} ${flag} probe (${detail})`);
  }
}

function preflight(opts, deps = {}) {
  const data = opts.cursorData || path.join(opts.homeDir, '.local', 'share', 'cursor-agent');
  const detectSystem = deps.detectSystem || sandbox.detectSystem;
  const execFileSync = deps.execFileSync || defaultExecFileSync;
  const env = {
    ...detectSystem(opts),
    homeDir: opts.homeDir,
    cursorBin: sandbox.requireFile(opts.cursorBin || findCursorBin(data, deps), '--cursor-bin'),
    cursorData: sandbox.requireFile(data, '--cursor-data'),
    cursorAuth: sandbox.requireFile(opts.cursorAuth || path.join(opts.homeDir, '.config', 'cursor', 'auth.json'), '--cursor-auth'),
  };

  const versionOutput = runProbe(env.cursorBin, '--version', opts.homeDir, execFileSync);
  const firstLine = String(versionOutput).split(/\r?\n/, 1)[0].trim();
  if (!firstLine) {
    throw new Error(`cursor binary ${env.cursorBin} returned an empty --version first line ""; pass --cursor-bin or --cursor-data`);
  }
  if (firstLine.toLowerCase().startsWith('grok')) {
    throw new Error(`cursor binary ${env.cursorBin} reported "${firstLine}" and is the Grok Build CLI; --host cursor needs the legacy Cursor CLI; pass --cursor-bin or --cursor-data`);
  }

  const helpOutput = runProbe(env.cursorBin, '--help', opts.homeDir, execFileSync);
  const helpText = String(helpOutput);
  for (const token of ['--print', '--output-format', 'stream-json', '--model', '--force', '--trust', '--workspace']) {
    if (!helpText.includes(token)) {
      throw new Error(`cursor binary ${env.cursorBin} --help is missing required token ${token}`);
    }
  }

  if (!env.cursorBin.startsWith(`${env.cursorData}${path.sep}`)) {
    throw new Error(`cursor binary ${env.cursorBin} is not under ${env.cursorData}; pass --cursor-data or --cursor-bin consistently`);
  }
  return env;
}

// Empty mount points for the read-only auth and data binds.
function prepareHome(home) {
  sandbox.touchStub(home, '.config/cursor/auth.json');
  sandbox.touchStub(home, '.local/share/cursor-agent', { dir: true });
}

// Consumer install: the arm's generated Cursor rules (kernel is alwaysApply) become the project rules.
function installRules(armTree, work) {
  fs.mkdirSync(path.join(work, '.cursor'), { recursive: true });
  fs.cpSync(path.join(armTree, 'dist', 'plugin', 'com.cursor', 'rules'), path.join(work, '.cursor', 'rules'), { recursive: true });
}

function buildInvocation(cell, env) {
  const home = env.homeDir;
  const dataMount = path.join(home, '.local/share/cursor-agent');
  const bin = path.join(dataMount, path.relative(env.cursorData, env.cursorBin));
  const argv = [
    ...sandbox.bwrapArgs({
      env, home: cell.home, work: cell.work, resolvConf: cell.resolvConf,
      roBinds: [[env.cursorAuth, path.join(home, '.config/cursor/auth.json')], [env.cursorData, dataMount]],
      path: sandbox.sandboxPath(env),
    }),
    bin, '-p', cell.prompt, '--model', cell.model, '--output-format', 'stream-json',
    '--force', '--trust', '--workspace', sandbox.SANDBOX_WORK,
  ];
  return { argv, env: {} };
}

module.exports = { id: 'cursor', installsSkills: false, parseTranscript, findCursorBin, preflight, prepareHome, installRules, buildInvocation, credentialFiles: (env) => [env.cursorAuth] };
