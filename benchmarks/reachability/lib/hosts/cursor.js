'use strict';

const fs = require('node:fs');
const path = require('node:path');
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

function preflight(opts) {
  const data = opts.cursorData || path.join(opts.homeDir, '.local', 'share', 'cursor-agent');
  const bin = opts.cursorBin || sandbox.detectBinary('cursor-agent');
  const env = {
    ...sandbox.detectSystem(opts),
    homeDir: opts.homeDir,
    cursorBin: sandbox.requireFile(bin, '--cursor-bin'),
    cursorData: sandbox.requireFile(data, '--cursor-data'),
    cursorAuth: sandbox.requireFile(opts.cursorAuth || path.join(opts.homeDir, '.config', 'cursor', 'auth.json'), '--cursor-auth'),
  };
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
  fs.cpSync(path.join(armTree, 'cursor', 'rules'), path.join(work, '.cursor', 'rules'), { recursive: true });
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

module.exports = { id: 'cursor', parseTranscript, preflight, prepareHome, installRules, buildInvocation, credentialFiles: (env) => [env.cursorAuth] };
