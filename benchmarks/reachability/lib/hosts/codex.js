'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync: defaultExecFileSync } = require('node:child_process');
const { parseJsonLines, emptyTrace } = require('../transcript');
const sandbox = require('../sandbox');

const EXEC_FLAGS = ['--json', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--trust', '--dangerously-bypass-approvals-and-sandbox'];
const REQUIRED_FLAGS = [...EXEC_FLAGS, '-m'];
const PACKAGE_MOUNT = '.codex/packages/standalone/current';
const BINARY_MOUNT = '.codex/bin/codex';

function parseTranscript(text) {
  const trace = emptyTrace();
  for (const event of parseJsonLines(text)) {
    if (event.type === 'turn.completed' || event.type === 'turn.failed') {
      trace.result = { costUSD: 0, durationMs: event.duration_ms || null, isError: event.type === 'turn.failed' };
      continue;
    }
    if (event.type !== 'item.completed' || !event.item || typeof event.item !== 'object') continue;

    const item = event.item;
    if (item.type === 'agent_message') {
      trace.finalText = String(item.text || '');
    } else if (item.type === 'command_execution') {
      trace.calls.push({
        name: 'Bash',
        input: JSON.stringify({ command: item.command }),
        output: String(item.aggregated_output || ''),
        isError: item.exit_code !== 0 || item.status === 'failed',
      });
    } else if (item.type === 'file_change' || item.type === 'mcp_tool_call') {
      trace.calls.push({ name: item.type, input: JSON.stringify(item), output: '', isError: false });
    }
  }
  return trace;
}

function isExecutableFile(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || !(stat.mode & 0o111)) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(4);
    return fs.readSync(fd, header, 0, header.length, 0) === header.length
      && header[0] === 0x7f && header.toString('ascii', 1, 4) === 'ELF';
  } finally { fs.closeSync(fd); }
}

const contains = (parent, child) => child === parent || child.startsWith(`${parent}${path.sep}`);

function preflight(opts, deps = {}) {
  const detectSystem = deps.detectSystem || sandbox.detectSystem;
  const detectBinary = deps.detectBinary || sandbox.detectBinary;
  const execFileSync = deps.execFileSync || defaultExecFileSync;
  const system = detectSystem(opts);
  const binary = opts.codexBin || detectBinary('codex');
  const codexBin = fs.realpathSync(sandbox.requireFile(binary, '--codex-bin'));
  const codexAuth = sandbox.requireFile(opts.codexAuth || path.join(opts.homeDir, '.codex', 'auth.json'), '--codex-auth');
  const packageCandidate = path.dirname(path.dirname(codexBin));
  const codexPackage = fs.existsSync(path.join(packageCandidate, 'codex-package.json'))
    ? fs.realpathSync(packageCandidate)
    : null;

  if (!codexPackage && !isExecutableFile(codexBin)) {
    throw new Error(`Codex CLI at ${codexBin} is not a standalone executable or standalone package; pass a supported binary with --codex-bin`);
  }
  if (codexPackage) {
    const realHome = fs.realpathSync(opts.homeDir);
    if (codexPackage === realHome || contains(codexPackage, realHome)) {
      throw new Error(`Codex package directory ${codexPackage} is the real home or contains it (${realHome}); refusing to bind it`);
    }
  }

  let help;
  try {
    help = String(execFileSync(codexBin, ['exec', '--help'], { encoding: 'utf8' }));
  } catch (error) {
    throw new Error(`could not inspect Codex CLI at ${codexBin}: ${error.message}`);
  }
  for (const flag of REQUIRED_FLAGS) {
    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(?:^|\\s)${escaped}(?:[\\s,]|$)`).test(help)) {
      throw new Error(`Codex CLI at ${codexBin} does not support ${flag}; pass a compatible binary with --codex-bin`);
    }
  }

  return { ...system, homeDir: opts.homeDir, codexBin, codexAuth, codexPackage };
}

function prepareHome(home, env) {
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  const copy = path.join(codexHome, 'auth.json');
  fs.copyFileSync(env.codexAuth, copy);
  fs.chmodSync(copy, 0o600);
  if (env.codexPackage) sandbox.touchStub(home, PACKAGE_MOUNT, { dir: true });
  else sandbox.touchStub(home, BINARY_MOUNT);
}

function installRules(armTree, work, deps = {}) {
  const execFileSync = deps.execFileSync || defaultExecFileSync;
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-codex-installer-'));
  const installer = path.join(armTree, 'scripts', 'hooks', 'install-codex-skills.sh');
  const historyFile = path.join(home, 'install-history.json');
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: home,
    DHPK_INSTALLER_ROOT: armTree,
    DHPK_INSTALL_HISTORY_FILE: historyFile,
  };
  try {
    fs.chmodSync(home, 0o700);
    execFileSync('bash', [installer, '--copy'], { cwd: work, env });
    if (!fs.existsSync(path.join(work, '.agents', 'skills'))) {
      throw new Error(`Codex installer did not create .agents/skills in ${work}`);
    }
    const exclude = path.join(work, '.git', 'info', 'exclude');
    const existing = fs.readFileSync(exclude, 'utf8');
    const lines = new Set(existing.split(/\r?\n/));
    const missing = ['.agents/', '.codex/'].filter((line) => !lines.has(line));
    if (missing.length) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(exclude, `${prefix}${missing.join('\n')}\n`);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

function buildInvocation(cell, env) {
  const home = env.homeDir;
  const packageMount = path.join(home, PACKAGE_MOUNT);
  const binaryMount = env.codexPackage ? path.join(packageMount, 'bin', 'codex') : path.join(home, BINARY_MOUNT);
  const roBinds = env.codexPackage ? [[env.codexPackage, packageMount]] : [[env.codexBin, binaryMount]];
  const argv = [
    ...sandbox.bwrapArgs({
      env, home: cell.home, work: cell.work, resolvConf: cell.resolvConf,
      roBinds, path: sandbox.sandboxPath(env),
    }),
    binaryMount, 'exec', ...EXEC_FLAGS, '-m', cell.model, '-C', sandbox.SANDBOX_WORK, '--', cell.prompt,
  ];
  return { argv, env: {} };
}

module.exports = {
  id: 'codex', parseTranscript, preflight, prepareHome, buildInvocation, installRules,
  credentialFiles: (env) => [env.codexAuth], requiresCellCap: true,
};
