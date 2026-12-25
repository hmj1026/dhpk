'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const sandbox = require('../sandbox');
const { parseJsonLines, emptyTrace } = require('../transcript');

const BIN = '.grok/bin/grok';
const RUNTIME = '.grok/runtime';
// Web, connector, search and subagent tools bypass the sandbox network (or start their own research scripts), so every
// cell runs with a fixed tool set. The invocation and the preflight tokens both derive from this one list.
const TOOL_FLAGS = [
  '--no-subagents', '--disable-web-search',
  '--tools', 'Shell,Read,Grep,Glob,Write,StrReplace,Delete',
  '--disallowed-tools', 'use_tool,search_tool,CallMcpTool,GetMcpTools,FetchMcpResource,XSearch,Execute',
];
const TOOL_FLAG_TOKENS = TOOL_FLAGS.filter((flag) => flag.startsWith('--'));
const FLAGS = {
  GROK_DISABLE_AUTOUPDATER: '1',
  GROK_CLAUDE_HOOKS_ENABLED: '0',
  GROK_CURSOR_HOOKS_ENABLED: '0',
};

function parseTranscript(text) {
  const trace = emptyTrace();
  const open = new Map();
  for (const event of parseJsonLines(text)) {
    if (event?.type === 'result') {
      trace.finalText = String(event.result || '');
      trace.result = {
        costUSD: 0, durationMs: event.duration_ms ?? null,
        isError: event.is_error === true || event.subtype !== 'success',
      };
    }
    if (event?.type !== 'tool_call' || !event.call_id || !event.tool_call) continue;
    const { shellToolCall: shell, readToolCall: read, function: fn } = event.tool_call;
    const tool = shell || read || fn;
    if (!tool) continue;
    if (event.subtype === 'started') {
      const name = shell ? 'Bash' : read ? 'Read' : fn.name;
      const input = shell ? JSON.stringify({ command: shell.args?.command }) : read ? JSON.stringify(read.args || {}) : fn.arguments;
      const call = { name, input, output: '', isError: false };
      open.set(event.call_id, call);
      trace.calls.push(call);
    } else if (event.subtype === 'completed' && open.has(event.call_id)) {
      const call = open.get(event.call_id);
      const result = tool.result || {};
      call.output = JSON.stringify(result);
      call.isError = shell ? Object.hasOwn(result, 'failure') || Object.hasOwn(result, 'spawnError') : Object.hasOwn(result, 'error');
      open.delete(event.call_id);
    }
  }
  return trace;
}

function regularFile(file, option) {
  sandbox.requireFile(file, option);
  if (!fs.statSync(file).isFile()) throw new Error(`${option} requires a regular file: ${file}`);
  return fs.realpathSync(file);
}

function preflight(opts, deps = {}) {
  const grokBin = regularFile(opts.grokBin || sandbox.detectBinary('grok'), '--grok-bin');
  const system = (deps.detectSystem || sandbox.detectSystem)(opts);
  const scratch = fs.mkdtempSync(path.join(deps.workBase, 'grok-probe-'));
  function probe(args, home = scratch) {
    try {
      return String((deps.execFileSync || execFileSync)(grokBin, args, {
        encoding: 'utf8', timeout: 10000, env: { PATH: '/usr/bin:/bin', HOME: home },
        stdio: 'pipe',
      }));
    } catch {
      throw new Error(`${grokBin} ${args.join(' ')} probe failed`);
    }
  }
  const version = probe(['--version']).split(/\r?\n/, 1)[0];
  if (!version.startsWith('grok')) {
    throw new Error(`${grokBin} reported "${version}" and is not the Grok Build CLI`);
  }
  const help = new Set(probe(['--help']).split(/[^\w-]+/));
  for (const token of ['--single', '--model', '--output-format', 'stream-json', '--always-approve', '--cwd', '--no-memory', ...TOOL_FLAG_TOKENS]) {
    if (!help.has(token)) throw new Error(`${grokBin} --help is missing ${token}`);
  }
  probe(['--trust', '--version']);
  const grokAuth = regularFile(opts.grokAuth || path.join(opts.homeDir, '.grok/auth.json'), '--grok-auth');

  // Only the unpacked directory is shared. Each cell needs writable sibling locks.
  const home = fs.mkdtempSync(path.join(deps.workBase, 'grok-unpack-'));
  const start = Date.now();
  probe(['models'], home);
  const root = path.join(home, RUNTIME);
  const dirs = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()) : [];
  if (dirs.length !== 1) throw new Error(`expected one Grok runtime directory under ${root}, found ${dirs.length}`);
  const name = dirs[0].name;
  const grokRuntime = { name, path: path.join(root, name) };
  (deps.log || console.log)(`Grok runtime unpack: ${(Date.now() - start) / 1000}s`);
  return { ...system, homeDir: opts.homeDir, grokBin, grokAuth, grokRuntime };
}

function prepareHome(home, env) {
  sandbox.touchStub(home, BIN);
  sandbox.touchStub(home, path.join(RUNTIME, env.grokRuntime.name), { dir: true });
  const auth = path.join(home, '.grok/auth.json');
  fs.copyFileSync(env.grokAuth, auth);
  fs.chmodSync(auth, 0o600);
}

// Consumer install: the arm's generated Cursor rules (kernel is alwaysApply) become the project rules.
function installRules(armTree, work) {
  fs.mkdirSync(path.join(work, '.cursor'), { recursive: true });
  fs.cpSync(path.join(armTree, 'dist', 'plugin', 'com.cursor', 'rules'), path.join(work, '.cursor', 'rules'), { recursive: true });
}

function buildInvocation(cell, env) {
  if (cell.prompt.startsWith('-')) throw new Error(`invalid -p prompt: ${cell.prompt}`);
  const bin = path.join(env.homeDir, BIN);
  const runtime = path.join(env.homeDir, RUNTIME, env.grokRuntime.name);
  const argv = [
    ...sandbox.bwrapArgs({
      env, home: cell.home, work: cell.work, resolvConf: cell.resolvConf,
      roBinds: [[env.grokBin, bin], [env.grokRuntime.path, runtime]],
      path: sandbox.sandboxPath(env), setenv: FLAGS,
    }),
    bin, '-p', cell.prompt, '-m', cell.model, '--output-format', 'stream-json',
    '--always-approve', '--trust', '--cwd', sandbox.SANDBOX_WORK, '--no-memory',
    ...TOOL_FLAGS,
  ];
  return { argv, env: {} };
}

module.exports = {
  id: 'grok-build', installsSkills: false, requiresCellCap: true, parseTranscript, preflight, prepareHome, buildInvocation, installRules,
  credentialFiles: (env) => [env.grokAuth],
};
