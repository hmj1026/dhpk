'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { HOSTS } = require('./codex');
const {
  executeInstallerEnv, installerEnv, looksLikeProjectRoot, resolveInstallerAction,
  inspectClaudeSkillsDirectoryAlias,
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

function runInstaller(env = process.env, io = {}) {
  const stdout = io.stdout || ((text) => fs.writeSync(1, text));
  const stderr = io.stderr || ((text) => fs.writeSync(2, text));
  const host = env.DHPK_HARNESS_KIND === 'cursor' ? 'cursor' : 'codex';
  const destRel = env.DHPK_DEST_REL || HOSTS[host].destRel;
  const action = resolveInstallerAction(env);
  const projectRoot = env.DHPK_PROJECT_ROOT || null;
  const pluginRoot = env.DHPK_PLUGIN_ROOT || env.DHPK_INSTALLER_ROOT || path.resolve(__dirname, '..', '..', '..');
  const summary = () => projectRoot ? readHostReceiptSummary(projectRoot, destRel) : { version: null, state: 'absent' };
  const before = summary();
  const result = executeInstallerEnv(env, installerHooks(env, io));
  const beforeVersion = { ...before, version: before.version || result.plan?.receiptVersion || null };
  const afterVersion = action === 'plan' ? beforeVersion : summary();
  stdout(result.stdout);
  stderr(result.stderr);
  appendInstallHistory({
    surface: host === 'cursor' ? 'cursor' : 'codex-sync',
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
