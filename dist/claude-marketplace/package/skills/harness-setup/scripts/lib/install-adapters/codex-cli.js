'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { HOSTS } = require('./codex');
const {
  executeInstallerEnv, installerEnv, looksLikeProjectRoot, resolveInstallerAction,
  inspectClaudeSkillsDirectoryAlias, retiredProjectSync,
} = require('./project-sync');
const { appendInstallHistory, readPackageSourceVersion, readHostReceiptSummary } = require('../install-history');

function installerHooks(env, io = {}) {
  const hooks = { ...io };
  const host = env.DHPK_HARNESS_KIND === 'cursor' ? 'cursor' : 'codex';
  const action = resolveInstallerAction(env);
  const projectRoot = env.DHPK_PROJECT_ROOT || null;
  const pluginRoot = env.DHPK_PLUGIN_ROOT || env.DHPK_INSTALLER_ROOT || path.resolve(__dirname, '..', '..', '..');
  if (host === 'codex' && action !== 'uninstall' && action !== 'recover' && projectRoot) {
    hooks.claudeSkillsDirectoryAlias = inspectClaudeSkillsDirectoryAlias({
      projectRoot, env, root: pluginRoot,
    });
  }
  return hooks;
}

// The answer of a shell entry for a retired action: nothing is run or written.
function retiredRun(refusal, env) {
  const name = env.DHPK_INSTALLER_NAME || HOSTS[refusal.host].installerName;
  const steps = refusal.remediation.map((entry) => `  ${entry.summary}${entry.command ? `: ${entry.command}` : ''}`);
  const json = env.DHPK_PLAN === '1' && env.DHPK_JSON_OUTPUT === '1';
  return {
    stdout: json ? `${JSON.stringify(refusal.envelope, null, 2)}\n` : '',
    stderr: `[${name}] ${refusal.reasonCode}: ${refusal.message}\n${steps.join('\n')}\n`,
    exitCode: 2,
    verdict: 'BLOCKED',
    reasonCodes: [refusal.reasonCode],
    plan: null,
  };
}

function runInstaller(env = process.env, io = {}) {
  const stdout = io.stdout || ((text) => fs.writeSync(1, text));
  const stderr = io.stderr || ((text) => fs.writeSync(2, text));
  const host = env.DHPK_HARNESS_KIND === 'cursor' ? 'cursor' : 'codex';
  const destRel = env.DHPK_DEST_REL || HOSTS[host].destRel;
  const action = resolveInstallerAction(env);
  const projectRoot = env.DHPK_PROJECT_ROOT || null;
  const pluginRoot = env.DHPK_PLUGIN_ROOT || env.DHPK_INSTALLER_ROOT || path.resolve(__dirname, '..', '..', '..');
  const surface = host === 'cursor' ? 'cursor' : 'codex-sync';
  const summary = () => projectRoot ? readHostReceiptSummary(projectRoot, destRel) : { version: null, state: 'absent' };
  const before = summary();
  const refusal = retiredProjectSync(surface, action, projectRoot, env);
  const result = refusal ? retiredRun(refusal, env) : executeInstallerEnv(env, installerHooks(env, io));
  const beforeVersion = { ...before, version: before.version || result.plan?.receiptVersion || null };
  const afterVersion = action === 'plan' || refusal ? beforeVersion : summary();
  stdout(result.stdout);
  stderr(result.stderr);
  appendInstallHistory({
    surface,
    action,
    scope: 'project',
    projectRoot,
    sourceVersion: readPackageSourceVersion(pluginRoot),
    exitCode: result.exitCode,
    verdict: result.verdict,
    reasonCodes: result.reasonCodes,
    beforeVersion,
    afterVersion,
  }, { env, stderr });
  return result.exitCode;
}

// Keeps the journal's in-process crash hook available to fixture callers.
function runCaptured(env, { afterStep = null, rethrow = null } = {}) {
  const result = executeInstallerEnv(env, installerHooks(env, { afterStep, rethrow }));
  return { ...result, code: result.exitCode };
}

if (require.main === module) process.exitCode = runInstaller();

module.exports = { HOSTS, installerEnv, runInstaller, runCaptured, looksLikeProjectRoot };
