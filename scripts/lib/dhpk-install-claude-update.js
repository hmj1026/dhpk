'use strict';

// The Claude surface of `dhpk-install update --all`.

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { compareStableVersions } = require('./dhpk-install-status');
const { environmentOutsideProject, resolveHostExecutable, shimRefusalText } = require('./host-executable');
const {
  readClaudePluginSettingsChain, recordAppliesToProject, resolveApplicableClaudePluginRecords,
} = require('./host-registry-state');

// Only these IDs and scopes may become `claude plugin update` arguments.
const CLAUDE_UPDATE_IDS = Object.freeze(['dhpk@dhpk', 'dhpk-stacks@dhpk']);
const CLAUDE_UPDATE_SCOPES = Object.freeze(['user', 'project', 'local']);

function runHostCommand(command, args, env, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    env,
    timeout: 120000,
    ...options,
  });
}

function commandFailureReason(result) {
  const text = `${result.stderr || ''}${result.stdout || ''}`.trim();
  if (result.error && result.error.code === 'ENOENT') return 'host CLI is not installed on PATH';
  if (result.error) return result.error.message;
  return text || `exit ${result.status}`;
}

const CLI_REFUSALS = Object.freeze({
  CLI_NOT_FOUND: 'claude CLI is not installed on PATH',
  CLI_INSIDE_PROJECT: 'claude on PATH is inside the project, so it was not run',
  CLI_VERSION_MANAGER_SHIM: shimRefusalText('claude'),
  CLI_NOT_EXECUTABLE: 'claude on PATH cannot be executed',
});

function unavailableClaudeCli(reasonCode = 'CLI_NOT_FOUND') {
  return { result: 'UNAVAILABLE', reasonCode, reason: CLI_REFUSALS[reasonCode] };
}

function claudeTargets(projectRoot, home) {
  // The casts cover option types that the checker infers from defaults only.
  const chain = readClaudePluginSettingsChain(/** @type {any} */ ({ home, projectRoot }));
  return resolveApplicableClaudePluginRecords(chain.registry.valid ? chain.registry.data : null, /** @type {any} */ ({
    projectRoot,
    pluginIds: CLAUDE_UPDATE_IDS,
    settingsChain: chain.layers,
  })).filter((record) => CLAUDE_UPDATE_SCOPES.includes(record.scope));
}

// An unknown source version makes every installation stale. A newer one is not:
// the host cannot downgrade.
function isStaleVersion(version, sourceVersion) {
  if (!sourceVersion) return true;
  const order = compareStableVersions(version, sourceVersion);
  return order === null ? version !== sourceVersion : order < 0;
}

function oldestVersion(records) {
  const versions = records.map((record) => record.version).filter((version) => typeof version === 'string' && version);
  return versions.reduce((oldest, version) => (compareStableVersions(version, oldest) === -1 ? version : oldest), versions[0] || null);
}

function targetKey(record) {
  return `${record.id} (${record.scope})`;
}

// Status drift of installations that are not merely newer than the source.
function versionDrift(report) {
  return (report?.diagnostics || []).filter((item) => item.code === 'VERSION_DRIFT' && item.driftKind !== 'NEWER_THAN_SOURCE');
}

// A stale copy that the host loads although the registry can be current.
function staleCopyKeys(report) {
  return versionDrift(report)
    .filter((item) => item.driftKind === 'STALE_CACHE')
    .map((item) => targetKey({ id: item.pluginId, scope: item.scope }));
}

function runClaudeUpdates(request, env, projectRoot, targets, claude) {
  const failures = new Map();
  for (const target of targets) {
    const args = ['plugin', 'update', target.id, '--scope', target.scope, '--json'];
    if (request.yes) args.push('-y');
    const updated = runHostCommand(claude, args, env, { cwd: projectRoot });
    if (updated.status !== 0) failures.set(targetKey(target), commandFailureReason(updated));
  }
  return failures;
}

function claudeUpdateOutcome({ targets, failures, before, after, sourceVersion }) {
  const behind = (key) => {
    const records = after.filter((record) => targetKey(record) === key);
    return records.length === 0 || records.some((record) => isStaleVersion(record.version, sourceVersion));
  };
  const keys = targets.map(targetKey);
  const affected = keys.flatMap((key) => {
    if (failures.has(key)) return [`${key}: ${failures.get(key)}`];
    return sourceVersion && behind(key) ? [`${key}: did not reach ${sourceVersion}`] : [];
  });
  const changed = !isDeepStrictEqual(before.map((record) => record.version), after.map((record) => record.version));
  const facts = { oldVersion: oldestVersion(before), newVersion: oldestVersion(after), changed, targets: keys };
  if (affected.length === 0) return { result: 'UPDATED', reasonCode: null, reason: null, ...facts };
  return {
    result: 'BLOCKED',
    reasonCode: failures.size > 0 ? 'PLUGIN_UPDATE_FAILED' : 'VERSION_NOT_REACHED',
    reason: affected.join('; '),
    ...facts,
  };
}

// The outcome when this command has no installation to update.
function idleClaudeOutcome(report) {
  const keys = [...new Set(versionDrift(report).map((item) => targetKey({ id: item.pluginId, scope: item.scope })))];
  if (keys.length === 0) return { result: 'CURRENT', reasonCode: null, reason: null };
  return {
    result: 'HOST_OWNED',
    reasonCode: 'VERSION_DRIFT',
    reason: `update --all does not update ${keys.join(', ')}; update it with the Claude plugin manager`,
  };
}

function updateClaudeSurface(request, env, { sourceVersion = null, report = null } = {}) {
  const projectRoot = path.resolve(request.projectRoot || process.cwd());
  // The project can hold untrusted files, so a `claude` inside it never runs.
  const { candidate: claude, reasonCode } = resolveHostExecutable('claude', { env, projectRoot });
  if (!claude) return unavailableClaudeCli(reasonCode);
  const childEnv = environmentOutsideProject(env, { projectRoot });
  /** @type {any} */
  const probe = spawnSync(claude, ['--version'], { encoding: 'utf8', env: childEnv, timeout: 10000 });
  if (probe.error && probe.error.code === 'ENOENT') return unavailableClaudeCli();
  const before = claudeTargets(projectRoot, env.HOME);
  const staleCopies = staleCopyKeys(report);
  const stale = before.filter((record) => isStaleVersion(record.version, sourceVersion) || staleCopies.includes(targetKey(record)));
  const targets = [...new Map(stale.map((record) => [targetKey(record), record])).values()];
  const oldest = oldestVersion(before);
  const versions = { oldVersion: oldest, newVersion: oldest };
  if (targets.length === 0) return { ...idleClaudeOutcome(report), ...versions };
  if (request.dryRun) {
    const keys = targets.map(targetKey);
    const isReplaced = (id, record) => keys.includes(targetKey({ id, scope: record.scope || 'user' }))
      && recordAppliesToProject(record, projectRoot);
    return { result: 'PLANNED', reasonCode: null, reason: null, ...versions, isReplaced };
  }
  const marketplace = runHostCommand(claude, ['plugin', 'marketplace', 'update', 'dhpk', '--json'], childEnv);
  if (marketplace.status !== 0) {
    return { result: 'BLOCKED', reasonCode: 'MARKETPLACE_UPDATE_FAILED', reason: commandFailureReason(marketplace) };
  }
  const failures = runClaudeUpdates(request, childEnv, projectRoot, targets, claude);
  const after = claudeTargets(projectRoot, env.HOME);
  return claudeUpdateOutcome({ targets, failures, before, after, sourceVersion });
}

// Row fields to replace when the status after the update still loads a stale copy.
function staleCopyBlocker(outcome, report) {
  if (outcome.result !== 'UPDATED') return null;
  const left = staleCopyKeys(report).filter((key) => outcome.targets.includes(key));
  if (left.length === 0) return null;
  return {
    result: 'BLOCKED',
    reasonCode: 'VERSION_NOT_REACHED',
    reason: [...new Set(left)].map((key) => `${key}: a stale copy is still loaded; run /plugin marketplace update dhpk`).join('; '),
  };
}

module.exports = {
  updateClaudeSurface, staleCopyBlocker,
};
