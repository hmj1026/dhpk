'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseJsonLines, emptyTrace } = require('../transcript');
const sandbox = require('../sandbox');

const PLUGIN_RELATIVE = '.gemini/antigravity-cli/plugins/dhpk';
// Google auth files bound read-only into the fake home (relative to the gemini dir).
const AUTH_FILES = ['oauth_creds.json', 'google_accounts.json', 'installation_id', 'antigravity-cli/antigravity-oauth-token', 'antigravity-cli/installation_id'];

function parseTranscript(text) {
  const events = parseJsonLines(text);
  const trace = emptyTrace();
  const seen = new Set();
  for (const e of events) {
    const step = e.event === 'step_update' ? e.step_update : null;
    if (!step || step.step_type !== 'tool' || step.state !== 'ACTIVE') continue;
    const id = step.step_id || step.id;
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const info = step.tool_info || {};
    const params = info.parameters || {};
    const shell = typeof params.CommandLine === 'string';
    trace.calls.push({ name: shell ? 'Bash' : (info.name || 'tool'), input: JSON.stringify(shell ? { command: params.CommandLine } : params), output: '', isError: false });
  }
  const result = events.find((e) => e.event === 'result');
  // An exhausted quota says nothing about the task: leave no result, so the runner records an infrastructure failure.
  const quotaError = /quota reached|RESOURCE_EXHAUSTED/i.test(result?.result?.error || '');
  if (result && result.result && !quotaError) {
    const ok = result.result.status === 'SUCCESS';
    trace.finalText = ok ? String(result.result.response || '') : '';
    trace.result = { costUSD: 0, durationMs: null, isError: !ok };
  }
  return trace;
}

function preflight(opts) {
  const gemini = opts.geminiDir || path.join(opts.homeDir, '.gemini');
  const bin = opts.agyBin || sandbox.detectBinary('agy');
  sandbox.requireFile(gemini, '--gemini-dir');
  for (const f of AUTH_FILES) sandbox.requireFile(path.join(gemini, f), '--gemini-dir');
  return { ...sandbox.detectSystem(opts), homeDir: opts.homeDir, agyBin: sandbox.requireFile(bin, '--agy-bin'), geminiDir: gemini };
}

// Build the arm's AGY plugin with the arm's own generator and installer into a home template.
// The generator checks git cleanliness, so a throwaway repo is made around a COPY of the arm
// tree; the arm tree itself (what the agent sees) never gets a .git.
function prepareArm(armTree, destHome) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reach-agy-'));
  try {
    const copy = path.join(scratch, 'tree');
    fs.cpSync(armTree, copy, { recursive: true, verbatimSymlinks: true });
    const git = (...a) => execFileSync('git', ['-C', copy, '-c', 'user.name=reach', '-c', 'user.email=reach@example.invalid', ...a], { stdio: 'pipe' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'arm');
    const pkg = path.join(scratch, 'pkg', 'out');
    execFileSync('bash', [path.join(copy, 'bin', 'dhpk'), 'distribution', 'build', 'agy-plugin', '--output', pkg], { cwd: copy, stdio: 'pipe' });
    const target = path.join(destHome, PLUGIN_RELATIVE);
    fs.mkdirSync(target, { recursive: true });
    execFileSync('node', [path.join(copy, 'scripts', 'ci', 'install-agy-plugin.js'), 'install', '--source', pkg, '--target', target], { cwd: copy, stdio: 'pipe' });
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

function prepareHome(home) {
  for (const f of AUTH_FILES) sandbox.touchStub(home, path.join('.gemini', f));
  sandbox.touchStub(home, '.local/bin/agy');
}

function buildInvocation(cell, env) {
  const home = env.homeDir;
  const binMount = path.join(home, '.local/bin/agy');
  const auth = AUTH_FILES.map((f) => [path.join(env.geminiDir, f), path.join(home, '.gemini', f)]);
  const argv = [
    ...sandbox.bwrapArgs({
      env, home: cell.home, work: cell.work, resolvConf: cell.resolvConf,
      roBinds: [...auth, [env.agyBin, binMount]],
      path: sandbox.sandboxPath(env, [path.join(home, '.local/bin')]), devTty: true,
    }),
    // AGY's shell tool needs a PTY. The outer --dev breaks slirp4netns, so a nested bwrap makes a private /dev
    // (own devpts) inside the ready sandbox; the host /dev/pts stays invisible.
    'bwrap', '--die-with-parent', '--dev-bind', '/', '/', '--dev', '/dev', '--',
    binMount, '-p', cell.prompt, '--model', cell.model, '--output-format', 'stream-json',
    '--dangerously-skip-permissions', '--add-dir', sandbox.SANDBOX_WORK, '--print-timeout', `${env.timeoutSec || 240}s`,
  ];
  return { argv, env: {} };
}

module.exports = { id: 'agy', installsSkills: true, parseTranscript, preflight, prepareArm, prepareHome, buildInvocation, PLUGIN_RELATIVE, credentialFiles: (env) => AUTH_FILES.map((f) => path.join(env.geminiDir, f)) };
