'use strict';

// hookbatch - run many hook invocations from one table in a single batch
// process (#1506, spec #1491 story 29).
//
// The bypass and credential suites are tables: hundreds of rows, each judged by
// a real bash hook. Spawning a Node child plus a shell wrapper per invocation,
// and building a throwaway git repo per row, dominated their run time. Here
// every invocation of a file is registered while the file loads, one driver
// process (bash + xargs) runs them all, and each row's test then reads its own
// result back. Case names, case counts and assertions stay per row, so a
// failure still names the row and the hook that failed.
//
// The hooks themselves still run unmodified under `bash <hook>` with the same
// environment contract as hookharness.runHook; only the process fan-out
// changes.
//
//   const batch = createHookBatch();
//   const call = batch.add({ hook, command, cwd, env });   // at load time
//   test('row', async () => { const res = await batch.result(call); ... });

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ROOT, hookPath } = require('./hookharness');
const { timeBatch } = require('./tinytest');

const BATCH_TIMEOUT_MS = 20 * 60 * 1000;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function defaultJobs() {
  const fromEnv = Number.parseInt(process.env.DHPK_HOOK_BATCH_JOBS || '', 10);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  return Math.max(1, Math.min(os.cpus().length, 4));
}

// One case script: the runHook environment contract, then the hook fed the
// payload on stdin. Exit status, stdout and stderr land in files named by index.
function caseScript(dir, index, call) {
  const { hook, payload, cwd = ROOT, env = {}, deleteEnv = [], pluginRoot = ROOT, projectDir, profile = 'standard', timeout = 10000 } = call;
  const hookFile = path.isAbsolute(hook) ? hook : hookPath(hook);
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const file = (ext) => shellQuote(path.join(dir, `${index}.${ext}`));
  fs.writeFileSync(path.join(dir, `${index}.in`), body);
  // Same environment contract as hookharness.runHook, applied in the same order.
  const lines = ['unset CLAUDE_PROJECT_DIR'];
  for (const name of deleteEnv) lines.push(`unset ${name}`);
  if (pluginRoot === null) lines.push('unset CLAUDE_PLUGIN_ROOT');
  else lines.push(`export CLAUDE_PLUGIN_ROOT=${shellQuote(pluginRoot)}`);
  if (projectDir !== undefined && projectDir !== null) lines.push(`export CLAUDE_PROJECT_DIR=${shellQuote(projectDir)}`);
  if (profile !== null) lines.push(`export CLAUDE_PLUGIN_OPTION_HOOK_PROFILE=${shellQuote(profile)}`);
  // A case that puts its own programs in front of PATH keeps the python3 of the batch behind them.
  const inherited = `${path.delimiter}${process.env.PATH}`;
  for (const [name, value] of Object.entries(env)) {
    const tail = name === 'PATH' && String(value).endsWith(inherited);
    lines.push(`export ${name}=${tail ? `${shellQuote(value.slice(0, 1 - inherited.length))}"$PATH"` : shellQuote(value)}`);
  }
  lines.push(`cd ${shellQuote(cwd)} || exit 97`);
  lines.push(`export DHPK_BATCH_REPLY=${file('reply')}`);
  const seconds = Math.max(1, Math.ceil(timeout / 1000));
  lines.push(`${'$'}{DHPK_BATCH_TIMEOUT:+$DHPK_BATCH_TIMEOUT ${seconds}} bash ${shellQuote(hookFile)} < ${file('in')} >> ${file('out')} 2>> ${file('err')}`);
  lines.push(`echo $? > ${file('rc')}`);
  fs.writeFileSync(path.join(dir, `${index}.sh`), `${lines.join('\n')}\n`);
}

function readResult(dir, index) {
  const read = (ext) => {
    try {
      return fs.readFileSync(path.join(dir, `${index}.${ext}`), 'utf8');
    } catch {
      return '';
    }
  };
  const rc = Number.parseInt(read('rc').trim(), 10);
  return { status: Number.isInteger(rc) ? rc : null, stdout: read('out'), stderr: read('err') };
}

// The gate takes about 36 ms to load and less than 1 ms to judge a command. On Linux a python3 that
// comes first on PATH hands the gate calls of the Bash hooks to one process that has the gate loaded
// (gate-server.py); it starts the real python3 for each other call. DHPK_BATCH_REAL_GATE=1 turns
// this off, to compare the two. The suites outside the batch lane always start the real gate.
const GATE = path.join(ROOT, 'scripts', 'hooks', '_lib', 'command_gate.py');
const GATE_SERVER = path.join(__dirname, 'gate-server.py');

const pythonShim = (python, requests, gate) => `#!/bin/bash
if [ "$#" -eq 5 ] && [ "$1 $2 $4" = "-I -S --mode" ] && [ "$3" -ef ${shellQuote(gate)} ]; then
  exec 7<&0 8>&1 9>&2
  printf '%s %s %s\\n' "$$" "$DHPK_BATCH_REPLY" "$5" > ${shellQuote(requests)}
  read -r status < "$DHPK_BATCH_REPLY"
  case "$status" in ''|*[!0-9]*) echo "no status for $DHPK_BATCH_REPLY" >> ${shellQuote(path.join(path.dirname(requests), 'broken'))} ;; esac
  exit "$status"
fi
exec ${shellQuote(python)} "$@"
`;

function startGateServer(dir, count, gate = GATE) {
  if (process.platform !== 'linux' || process.env.DHPK_BATCH_REAL_GATE === '1') return null;
  const python = spawnSync('bash', ['-c', 'type -P python3'], { encoding: 'utf8' }).stdout.trim();
  const requests = path.join(dir, 'requests');
  const shimDir = path.join(dir, 'bin');
  fs.mkdirSync(shimDir);
  fs.writeFileSync(path.join(shimDir, 'python3'), pythonShim(python, requests, gate), { mode: 0o755 });
  // One call makes all pipes, because mkfifo in each case would cost a process.
  const pipes = [requests, ...Array.from({ length: count }, (_, index) => path.join(dir, `${index}.reply`))];
  const made = spawnSync('xargs', ['-0', 'mkfifo'], { input: pipes.join('\0'), encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`mkfifo failed: ${made.stderr}`);
  const started = spawnSync(python, ['-I', '-S', GATE_SERVER, gate, requests, shimDir], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
  if (started.status !== 0) throw new Error(`the gate server did not start: ${started.error || `status ${started.status}`}`);
  const pid = Number(started.stdout);
  // The group: a call that its time limit has ended can still run in the server.
  return { pid, stop: () => process.kill(-pid), path: `${shimDir}${path.delimiter}${process.env.PATH}` };
}

function executeBatch(calls, jobs, gate) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-hookbatch-')));
  let server = null;
  try {
    calls.forEach((call, index) => caseScript(dir, index, call));
    server = startGateServer(dir, calls.length, gate);
    const driver = [
      'dir=$1; jobs=$2',
      'if command -v timeout >/dev/null 2>&1; then export DHPK_BATCH_TIMEOUT=timeout; fi',
      'i=0; while [ "$i" -lt "$3" ]; do printf "%s\\0" "$dir/$i.sh"; i=$((i + 1)); done |',
      '  xargs -0 -n 1 -P "$jobs" bash',
    ].join('\n');
    const res = spawnSync('bash', ['-c', driver, 'hookbatch', dir, String(jobs), String(calls.length)], {
      encoding: 'utf8',
      timeout: BATCH_TIMEOUT_MS,
      env: { ...process.env, ...(server && { PATH: server.path }) },
    });
    if (res.error) throw res.error;
    // A hook answers 2 (blocked) for each failed gate, so a fault of the server must not reach a case.
    const broken = path.join(dir, 'broken');
    if (fs.existsSync(broken)) throw new Error(`the gate server failed: ${fs.readFileSync(broken, 'utf8')}`);
    return calls.map((_, index) => readResult(dir, index));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (server) server.stop();
  }
}

function createHookBatch({ jobs = defaultJobs(), gate } = {}) {
  const calls = [];
  let results = null;
  return {
    add(call) {
      if (results) throw new Error('hookbatch: add() after the batch has run; register every call at load time');
      calls.push(call);
      return calls.length - 1;
    },
    get size() {
      return calls.length;
    },
    async result(handle) {
      if (!results) results = timeBatch(() => executeBatch(calls, jobs, gate));
      return results[handle];
    },
  };
}

module.exports = { createHookBatch, defaultJobs, startGateServer };
