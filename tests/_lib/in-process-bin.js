'use strict';

// Preload for a CLI under test (node --require). A command with a Node script in the directory
// DHPK_TEST_IN_PROCESS_BIN runs inside this process instead of in a new one, which saves a Node
// start for each call. The script itself does not change: without the preload the same file runs
// as a program from PATH.

const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const real = { spawnSync: childProcess.spawnSync, execFileSync: childProcess.execFileSync };
const EXIT = Symbol('exit');

function scriptFor(command) {
  const file = path.join(process.env.DHPK_TEST_IN_PROCESS_BIN, command);
  return !command.includes('/') && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/^#!.*/, '') : null;
}

function runScript(script, args, options) {
  const output = { stdout: [], stderr: [] };
  const sink = (name) => ({ write: (chunk) => output[name].push(Buffer.from(chunk)) });
  const fake = {
    argv: [process.execPath, 'stub', ...args], env: { ...options.env || process.env }, exitCode: 0,
    stdout: sink('stdout'), stderr: sink('stderr'),
    exit(code = 0) { fake.exitCode = code; throw EXIT; },
  };
  // A program started by the script writes to the output of the script.
  const spawnSync = (command, childArgs, childOptions) => {
    const result = real.spawnSync(command, childArgs, { maxBuffer: options.maxBuffer, ...childOptions, input: options.input, cwd: options.cwd, stdio: 'pipe', encoding: 'buffer' });
    for (const name of ['stdout', 'stderr']) if (result[name]) output[name].push(result[name]);
    return result;
  };
  // execFileSync is the one patched below, so a stub that a stub starts also stays in this process.
  const load = (id) => (id === 'node:child_process' ? { spawnSync, execFileSync: childProcess.execFileSync } : require(id));
  try { vm.compileFunction(script, ['require', 'process'])(load, fake); }
  catch (error) { if (error !== EXIT) { fake.exitCode = 1; output.stderr.push(Buffer.from(String(error.stack))); } }
  const decode = (chunks) => {
    const bytes = Buffer.concat(chunks);
    return options.encoding && options.encoding !== 'buffer' ? bytes.toString(options.encoding) : bytes;
  };
  return { status: fake.exitCode, signal: null, stdout: decode(output.stdout), stderr: decode(output.stderr) };
}

childProcess.spawnSync = (command, args, options = {}) => {
  const script = scriptFor(command);
  return script === null ? real.spawnSync(command, args, options) : runScript(script, args, options);
};
childProcess.execFileSync = (command, args, options = {}) => {
  const script = scriptFor(command);
  if (script === null) return real.execFileSync(command, args, options);
  const result = runScript(script, args, options);
  if (result.status !== 0) throw Object.assign(new Error(`Command failed: ${command} ${args.join(' ')}\n${result.stderr}`), result);
  return result.stdout;
};
