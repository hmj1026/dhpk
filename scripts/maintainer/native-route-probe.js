#!/usr/bin/env node
'use strict';

// Installs dist/plugin through the native route of one Host into a disposable
// home, asks the client for the names it lists, and compares them with the
// package. Codex and AGY answer in one read-only session of a logged-in client;
// Grok Build answers `inspect` without a login. CI does not run it.

const fs = require('node:fs');
const path = require('node:path');
const { HOST_IDS } = require('../lib/native-hosts');
const { writeRecord } = require('./native-route/evidence');
const { ADAPTERS } = require('./native-route/hosts');
const { packageVersion } = require('./native-route/names');
const { Stop, createWorkspace, runClient } = require('./native-route/session');

const EXIT = { PASS: 0, FAIL: 1, UNAVAILABLE: 2, NOT_RUN: 2 };
const EXIT_USAGE = 64;
const DEFAULT_TIMEOUT_MS = 180000;
const USAGE = `usage: native-route-probe.js --host <${HOST_IDS.join('|')}> [--write] [--cli <path>] [--root <checkout>] [--timeout-ms <n>]`;
const HOST_CHOICE = `${HOST_IDS.slice(0, -1).join(', ')} or ${HOST_IDS.at(-1)}`;

class UsageError extends Error {}

function parseArgs(argv) {
  const options = { write: false, root: path.resolve(__dirname, '..', '..'), timeoutMs: DEFAULT_TIMEOUT_MS };
  const valued = { '--host': 'host', '--cli': 'cli', '--root': 'root', '--timeout-ms': 'timeoutMs' };
  for (let index = 0; index < argv.length; index += 1) {
    const key = valued[argv[index]];
    if (argv[index] === '--write') options.write = true;
    else if (key && argv[index + 1]) options[key] = argv[++index];
    else throw new UsageError(`unknown or incomplete argument: ${argv[index]}`);
  }
  if (!HOST_IDS.includes(options.host)) throw new UsageError(`--host must be ${HOST_CHOICE}`);
  options.root = path.resolve(options.root);
  options.timeoutMs = Number(options.timeoutMs);
  if (!(options.timeoutMs > 0)) throw new UsageError('--timeout-ms must be a positive number');
  // A relative --cli path must stay valid after the client gets another cwd.
  if (options.cli?.includes(path.sep)) options.cli = path.resolve(options.cli);
  return options;
}

function createContext(options, workspace, env) {
  const adapter = ADAPTERS[options.host];
  const run = (command, args, settings) => runClient(workspace, command, args, { timeoutMs: options.timeoutMs, ...settings });
  const client = (args, settings) => run(options.cli || adapter.cli, args, settings);
  const newProject = async (label) => {
    const project = workspace.directory(label);
    await run('git', ['init', '-q'], { env, cwd: project });
    return project;
  };
  return {
    adapter, workspace, env, run, client, newProject,
    root: options.root,
    plugin: path.join(options.root, 'dist', 'plugin'),
    login: adapter.login?.(env),
  };
}

async function identify(ctx) {
  const home = ctx.workspace.directory('identity');
  const env = { ...ctx.env, HOME: home, CODEX_HOME: home, GROK_HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') };
  const done = await ctx.client(['--version'], { env, cwd: home });
  const version = done.status === 0 ? ctx.adapter.version.exec(done.output)?.[1] : null;
  if (!version) throw new Stop('UNAVAILABLE', ctx.adapter.foreign);
  return version;
}

async function probe(ctx, outcome) {
  outcome.clientVersion = await identify(ctx);
  if (ctx.login && !fs.existsSync(ctx.login)) throw new Stop('UNAVAILABLE', 'NO_LOGIN');
  ctx.project = await ctx.newProject('project');
  outcome.checks = await ctx.adapter.run(ctx);
  const failed = outcome.checks.filter((item) => item.result !== 'PASS');
  outcome.result = failed.length ? 'FAIL' : 'PASS';
  if (failed.length) outcome.reason = 'CHECK_FAILED';
}

// Removes the login links also when the run is interrupted.
function guardSignals(workspace) {
  const stop = () => {
    workspace.remove();
    process.exit(130);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
}

async function probeHost(options, env = process.env) {
  const outcome = {
    result: 'NOT_RUN',
    clientVersion: null,
    date: new Date().toISOString().slice(0, 10),
    packageVersion: packageVersion(path.join(options.root, 'dist', 'plugin')),
    checks: [],
  };
  const workspace = createWorkspace();
  guardSignals(workspace);
  try {
    await probe(createContext(options, workspace, env), outcome);
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    Object.assign(outcome, { result: error.result, reason: error.reason });
  } finally {
    workspace.remove();
  }
  return outcome;
}

// Missing names are package names, so printing them shows no session text.
function report(host, outcome) {
  const lines = [`${host}: ${outcome.result}${outcome.reason ? `: ${outcome.reason}` : ''}`];
  if (outcome.clientVersion) lines.push(`client version: ${outcome.clientVersion}`);
  for (const item of outcome.checks) {
    lines.push(`  ${item.name}: ${item.result}${item.missing ? ` (${item.missing.join(', ')})` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

function stored(outcome) {
  const { result, reason, clientVersion, date, packageVersion: version, checks } = outcome;
  return {
    result,
    ...(reason ? { reason } : {}),
    clientVersion,
    date,
    packageVersion: version,
    checks: checks.map((item) => ({ name: item.name, result: item.result })),
  };
}

async function main(argv) {
  if (argv.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  const outcome = await probeHost(options);
  process.stdout.write(report(options.host, outcome));
  if (options.write && !writeRecord(options.root, options.host, stored(outcome))) {
    process.stdout.write('The recorded PASS was kept.\n');
  }
  return EXIT[outcome.result];
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main };
