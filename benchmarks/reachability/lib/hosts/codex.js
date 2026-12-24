'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync: defaultExecFileSync } = require('node:child_process');
const { parseJsonLines, emptyTrace } = require('../transcript');
const sandbox = require('../sandbox');
const native = require('../native-install');
const { renderPayload } = require('../../../../scripts/ci/gen-codex-agents-payload');
const { INSTALL_ROUTES } = require('../../../../scripts/maintainer/native-route/hosts');

const EXEC_FLAGS = ['--json', '--ephemeral', '--skip-git-repo-check', '--trust', '--dangerously-bypass-approvals-and-sandbox'];
const REQUIRED_FLAGS = [...EXEC_FLAGS, '-m'];
const PACKAGE_MOUNT = '.codex/packages/standalone/current';
const BINARY_MOUNT = '.codex/bin/codex';
const MANIFEST = 'dist/plugin/.codex-plugin/plugin.json';
const SETUP_SKILL = path.join(__dirname, '..', '..', '..', '..', 'skills', 'dhpk-setup');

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
    } else if (item.type === 'file_change' || item.type === 'mcp_tool_call' || item.type === 'web_search') {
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
    if (sandbox.under(realHome, codexPackage)) {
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

// The setup script of this checkout, from a scratch copy whose payload is that of the arm tree.
// So an arm of any revision is installed, and no script of the arm is run.
function installSubagents(armTree, projectRoot, { timeoutMs } = {}) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-codex-setup-'));
  try {
    const skill = path.join(scratch, 'dhpk-setup');
    fs.cpSync(SETUP_SKILL, skill, { recursive: true });
    fs.mkdirSync(path.join(skill, 'data'), { recursive: true });
    fs.writeFileSync(path.join(skill, 'data', 'codex-agents.json'), renderPayload(armTree));
    const args = [path.join(skill, 'scripts', 'codex-agents.js'), 'install', '--yes', '--scope', 'project', '--project-root', projectRoot];
    native.runStep(process.execPath, args, { env: native.templateEnv(scratch), cwd: scratch, timeoutMs });
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

function installRules(armTree, work, deps = {}) {
  installSubagents(armTree, work, deps);
  const exclude = path.join(work, '.git', 'info', 'exclude');
  const existing = fs.readFileSync(exclude, 'utf8');
  if (existing.split(/\r?\n/).includes('.codex/')) return;
  const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(exclude, `${prefix}.codex/\n`);
}

function installedPlugin(codexHome) {
  const cache = path.join(codexHome, 'plugins', 'cache', 'dhpk', 'dhpk');
  const versions = fs.existsSync(cache) ? fs.readdirSync(cache) : [];
  if (versions.length !== 1) throw new Error(`expected one installed plugin version in ${cache}, found ${versions.length}`);
  return path.join(cache, versions[0]);
}

// The skills of the installed plugin, which its manifest declares, the trap sheets that a skill
// names, and the subagents of a project.
function installedContent(armTree, codexHome, deps) {
  const project = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-codex-project-'));
  try {
    installSubagents(armTree, project, deps);
    return {
      ...native.hashFiles(installedPlugin(codexHome), ['agent-traps', 'skills']),
      ...native.hashFiles(project, ['.codex/agents', '.codex/dhpk']),
    };
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
}

// Install the plugin of the arm with the native route into the CODEX_HOME of a home template.
function prepareArm(armTree, destHome, env, deps = {}) {
  native.requireManifest(armTree, MANIFEST);
  const home = path.resolve(destHome);
  const codexHome = path.join(home, '.codex');
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(codexHome, { recursive: true });
  const stepEnv = native.templateEnv(home, { CODEX_HOME: codexHome });
  for (const args of INSTALL_ROUTES.codex(path.resolve(armTree))) {
    native.runStep(env.codexBin, args, { env: stepEnv, cwd: home, timeoutMs: deps.timeoutMs });
  }
  return installedContent(armTree, codexHome, deps);
}

function buildInvocation(cell, env) {
  const home = env.homeDir;
  const packageMount = env.codexPackage ? path.join(home, PACKAGE_MOUNT) : null;
  const binaryMount = packageMount ? path.join(packageMount, 'bin', 'codex') : path.join(home, BINARY_MOUNT);
  const roBinds = [[env.codexPackage || env.codexBin, packageMount || binaryMount]];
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
  id: 'codex', installsSkills: true, parseTranscript, preflight, prepareHome, buildInvocation, prepareArm, installRules,
  credentialFiles: (env) => [env.codexAuth], requiresCellCap: true,
};
