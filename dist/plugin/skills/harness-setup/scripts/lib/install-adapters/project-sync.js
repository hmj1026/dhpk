'use strict';

// In-process interface for Codex and Cursor project synchronization.
const path = require('node:path');
const { DELEGATED_ENV } = require('../install-history');
const fs = require('node:fs');
const boundedFilesystem = require('../bounded-filesystem');
const { readBoundedJson } = boundedFilesystem;
const skillsAlias = require('../claude-skills-alias');
const { resolveApplicableClaudePluginRecords, readClaudePluginSettingsChain } = require('../host-registry-state');
const planBoundary = require('../plan-boundary-envelope');
const { retiredRoute, retirementRemediation } = require('../retired-install-routes');
const { inspectProjectSyncReceipts } = require('./project-sync-receipts');
const { isDict, isDirFollow, pyJsonLoads, pySorted } = require('./python-compat');

const DRIFT_MESSAGE = 'Cursor marketplace hash cache is not SSOT; local packages '
  + 'and the project-local receipt are. Disable/remove the '
  + 'marketplace dhpk plugin in Cursor UI. Do not hand-delete '
  + 'the hash cache unless Cursor has already uninstalled that '
  + 'marketplace plugin.';

// posixpath.join: components are joined with "/" and never normalized, so a
// HOME with a trailing slash or dots is reported exactly as given.
function pyJoin(...parts) {
  let result = parts[0];
  for (const part of parts.slice(1)) {
    if (part.startsWith('/')) result = part;
    else if (result === '' || result.endsWith('/')) result += part;
    else result += `/${part}`;
  }
  return result;
}

// The manifest's non-empty string `version`, or null when the file is missing,
// unreadable, not JSON, not an object, or has no such version.
function readVersion(file) {
  try {
    const manifest = pyJsonLoads(fs.readFileSync(file, 'utf8'));
    return isDict(manifest) && typeof manifest.version === 'string' && manifest.version ? manifest.version : null;
  } catch (error) {
    if (error && (error.name === 'ValueError' || error.code)) return null;
    throw error;
  }
}

// glob(<cacheRoot>/*/.claude-plugin/plugin.json): `*` skips dot-names and the
// rest of the path only has to exist (a dangling link counts, as in glob).
function cacheManifests(cacheRoot) {
  let names;
  try {
    names = fs.readdirSync(cacheRoot);
  } catch (error) {
    return [];
  }
  const found = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const manifest = pyJoin(cacheRoot, name, '.claude-plugin', 'plugin.json');
    try {
      fs.lstatSync(manifest);
    } catch (error) {
      continue;
    }
    found.push(manifest);
  }
  return pySorted(found);
}

// Returns a copy of `report` whose `warnings` holds its object warnings plus a
// drift warning per cached marketplace plugin.json with an untrusted version.
function addCursorCacheDriftWarnings(report, env = process.env) {
  const home = env.HOME || '';
  const cacheRoot = pyJoin(home, '.cursor', 'plugins', 'cache', 'dhpk', 'dhpk');
  const localManifests = [
    pyJoin(home, '.cursor', 'plugins', 'local', 'dhpk-agent', 'plugin.json'),
    pyJoin(home, '.cursor', 'plugins', 'local', 'dhpk-cursor', '.cursor-plugin', 'plugin.json'),
  ];
  const ssot = new Set();
  if (typeof report.plugin_version === 'string' && report.plugin_version) ssot.add(report.plugin_version);
  for (const manifest of localManifests) {
    const version = readVersion(manifest);
    if (version) ssot.add(version);
  }
  const warnings = (Array.isArray(report.warnings) ? report.warnings : []).filter(isDict);
  if (ssot.size > 0 && isDirFollow(cacheRoot)) {
    for (const manifest of cacheManifests(cacheRoot)) {
      const cacheVersion = readVersion(manifest);
      if (cacheVersion && !ssot.has(cacheVersion)) {
        warnings.push({
          code: 'cursor_marketplace_hash_cache_drift',
          path: manifest,
          cache_version: cacheVersion,
          ssot_versions: pySorted(ssot),
          message: DRIFT_MESSAGE,
        });
      }
    }
  }
  return { ...report, warnings };
}


function installerEnv({
  host = 'codex',
  pluginRoot,
  installerRoot = pluginRoot,
  projectRoot,
  mode = 'symlink',
  modeExplicit = false,
  update = false,
  migrate = false,
  uninstall = false,
  plan = false,
  recover = false,
  json = false,
  adoptPaths = [],
  skillIds = [],
  historyDelegated = false,
  baseEnv = process.env,
}) {
  const { HOSTS } = require('./codex');
  const shape = Object.hasOwn(HOSTS, host) ? HOSTS[host] : null;
  if (!shape) throw new Error(`unsupported installer host: ${host}`);
  const env = {
    ...baseEnv,
    DHPK_HARNESS_KIND: host,
    DHPK_SRC_REL: shape.srcRel,
    DHPK_DEST_REL: shape.destRel,
    DHPK_SOURCE_KINDS: shape.sourceKinds,
    DHPK_INSTALLER_NAME: shape.installerName,
    DHPK_PLUGIN_ROOT: pluginRoot,
    DHPK_INSTALLER_ROOT: installerRoot,
    DHPK_PROJECT_ROOT: projectRoot,
    DHPK_MODE: mode,
    DHPK_MODE_EXPLICIT: modeExplicit ? '1' : '0',
    DHPK_UPDATE: update ? '1' : '0',
    DHPK_MIGRATE: migrate ? '1' : '0',
    DHPK_UNINSTALL: uninstall ? '1' : '0',
    DHPK_PLAN: plan ? '1' : '0',
    DHPK_RECOVER: recover ? '1' : '0',
    DHPK_JSON_OUTPUT: json ? '1' : '0',
    DHPK_ADOPT_PATHS: adoptPaths.map((value) => `${value}\n`).join(''),
    DHPK_SKILL_IDS: skillIds.map((value) => `${value}\n`).join(''),
  };
  if (historyDelegated) env[DELEGATED_ENV] = '1';
  return env;
}

function resolveInstallerAction(env) {
  if (env.DHPK_PLAN === '1') return 'plan';
  if (env.DHPK_RECOVER === '1') return 'recover';
  if (env.DHPK_UNINSTALL === '1') return 'uninstall';
  if (env.DHPK_MIGRATE === '1') return 'migrate';
  if (env.DHPK_UPDATE === '1') return 'update';
  return 'install';
}

function looksLikeProjectRoot(projectRoot) {
  return ['.git', '.claude', '.codex', '.cursor', 'package.json', 'composer.json'].some((name) => fs.existsSync(path.join(projectRoot, name)));
}


function executeInstallerEnv(env, hooks = {}) {
  const { createInstaller } = require('./codex');
  return createInstaller(env, hooks);
}

function planProjectSync(options, hooks) {
  return executeInstallerEnv(installerEnv({ ...options, plan: true }), hooks);
}

// A run with no message of its own for a code says why only on stderr.
function installerErrors(run) {
  return (run.installer?.stderr || [])
    .filter((line) => /^\[install-[^\]]*\] ERROR:/.test(line))
    .map((line) => line.replace(/^\[install-[^\]]*\] /, ''))
    .join(' ');
}

// Only the install lock gets a step here; other errors carry their own.
// `--recover` takes the Host from the lock, so it cannot clear a lock that names none.
function recoveryStep(error, projectRoot) {
  if (!/(stale|unreadable) install lock/.test(error)) return [];
  if (/unreadable install lock|held by the unknown installer/.test(error)) {
    return planBoundary.manualRemediation('Confirm that no dhpk installer is running, remove .agents/.dhpk-install.lock, then re-run.');
  }
  return planBoundary.recoverRemediation({ recoverCommand: `dhpk-install --recover --project-root ${planBoundary.shellWord(projectRoot)}` });
}

// The findings of a refused update: the first reason code of the run comes
// first, with its remediation. The blocked plan details follow, so that no
// specific code or next step is lost.
function refusalBlockers(detailBlockers, run, projectRoot) {
  const detail = Array.isArray(detailBlockers) ? detailBlockers : [];
  const code = run.reasonCodes[0] || 'UPDATE_FAILED';
  const matching = detail.filter((item) => item.reasonCode === code);
  const others = detail.filter((item) => item.reasonCode !== code && item.reasonCode !== 'INSTALLER_PRECONDITION_FAILED');
  if (matching.length) {
    const [first, ...rest] = matching;
    const remediation = planBoundary.uniqueRemediation([...run.remediation, ...first.remediation]);
    return [{ ...first, remediation }, ...rest, ...others];
  }
  const unnamed = detail.find((item) => item.reasonCode === 'INSTALLER_PRECONDITION_FAILED');
  const named = unnamed?.message || run.diagnostics?.find((item) => item.code === code && item.message !== code)?.message;
  const error = named ? '' : installerErrors(run);
  return [planBoundary.blocker({
    reasonCode: code,
    message: named || error || code,
    remediation: [...run.remediation, ...recoveryStep(error, projectRoot), ...(unnamed?.remediation || [])],
  }), ...others];
}

// Status takes its outcome from `previewUpdate`, the update on a project copy.
// The plan gives details only, without running a Host CLI or recording history.
// A retired surface takes its blockers and next steps from the uninstall run,
// which names files without their directory; the plan adds only those paths.
function retiredRefusalBlockers(plan, run, projectRoot) {
  return refusalBlockers(run.blockers, run, projectRoot).map((item) => {
    const planned = (plan?.blockers || []).find((entry) => entry.reasonCode === item.reasonCode);
    return planned?.affectedPaths?.length ? { ...item, affectedPaths: planned.affectedPaths } : item;
  });
}

// Status takes its outcome from `previewUpdate`, the run on a project copy: the
// update, or the uninstall of a retired surface. The plan gives details only,
// without running a Host CLI or recording history.
function inspectProjectSyncPlan({ host, hostDir, surface, projectRoot, sourceRoot, profiles, env, previewUpdate, retired = false }) {
  const evidence = inspectProjectSyncReceipts({ projectRoot, host, hostDir, profiles, sourceRoot });
  const skillIds = evidence.skillIds;
  const present = evidence.installed || evidence.interrupted;
  const { plan } = present ? planProjectSync({
    host,
    pluginRoot: sourceRoot,
    projectRoot,
    mode: evidence.mode === 'copy' ? 'copy' : 'symlink',
    modeExplicit: Boolean(evidence.mode),
    update: true,
    skillIds,
    baseEnv: { ...env, PATH: '' },
  }) : { plan: null };
  const collisions = !retired && Array.isArray(plan?.collisions) ? plan.collisions : [];
  // An interrupted first install is not one that an update brings up to date:
  // it is not run on a copy, and the plan details say why it is blocked.
  const run = evidence.installed ? previewUpdate({ mode: evidence.mode, skillIds }) : null;
  let blockers = [];
  if (run?.exitCode === 2 && retired) blockers = retiredRefusalBlockers(plan, run, projectRoot);
  else if (run?.exitCode === 2) blockers = refusalBlockers(plan?.blockers, run, projectRoot);
  else if (!run && plan?.verdict === 'BLOCKED') blockers = plan.blockers || [];
  return {
    plan: retired ? null : plan, collisions, blockers,
    pending: Boolean(run && run.exitCode !== 2 && run.reasonCodes.includes('RECONCILIATION_PENDING')),
    skillIds,
    project: {
      installed: evidence.installed,
      installedVersion: evidence.installedVersion,
      mode: evidence.mode,
      receipt: evidence.receipt ? {
        path: evidence.receipt.path,
        valid: evidence.receipt.valid,
        state: plan ? plan.state : (blockers.length > 0 ? 'blocked' : null),
        profileId: evidence.receipt.profileId,
      } : null,
      sharedProjectionReceipt: evidence.sharedProjectionReceipt,
    },
  };
}

function applyProjectSync(options, hooks) {
  return executeInstallerEnv(installerEnv(options), hooks);
}

const CLAUDE_PLUGIN_ID = 'dhpk@dhpk';
const DIRECTORY_ALIAS_TRADEOFF = 'A skill added later under .agents/skills no longer appears in Claude automatically.';
// A path whose lstat fails for any reason but ENOENT (for example ENOTDIR) is unreadable evidence.
function unreadableClaudePath(file) {
  try {
    fs.lstatSync(file);
    return null;
  } catch (error) {
    return error && error.code === 'ENOENT' ? null : ((error && error.code) || 'unreadable');
  }
}

// Filesystem evidence only. Codex sync must not spawn `claude` to decide this.
function claudePluginEnablement(projectRoot, env = process.env) {
  const home = env && typeof env.HOME === 'string' ? env.HOME : '';
  if (!home) return { state: 'unknown', reason: 'HOME_UNSET' };
  const chain = readClaudePluginSettingsChain({ home, projectRoot });
  const { registry, layers } = chain;
  const registryCode = unreadableClaudePath(path.join(home, '.claude', 'plugins', 'installed_plugins.json'));
  if (registryCode) return { state: 'unknown', reason: registryCode };
  if (registry.present && (!registry.valid || registry.unsafe)) {
    return { state: 'unknown', reason: registry.error || 'INVALID_CLAUDE_REGISTRY' };
  }
  if (layers.some((layer) => unreadableClaudePath(layer.path) || (layer.present && layer.valid === false))) {
    return { state: 'unknown', reason: 'INVALID_CLAUDE_SETTINGS' };
  }
  let records;
  try {
    records = resolveApplicableClaudePluginRecords(registry.present ? registry.data : null, {
      projectRoot,
      pluginIds: (id) => id === CLAUDE_PLUGIN_ID,
      settingsChain: layers,
    });
  } catch (error) {
    return { state: 'unknown', reason: (error && error.code) || 'PLUGIN_STATE_UNAVAILABLE' };
  }
  const enabled = records.some((record) => record.enabled !== false);
  return { state: enabled ? 'enabled' : 'disabled' };
}

function classifySkillsLink(projectRoot) {
  try {
    return boundedFilesystem.classifyClaudeSkillsLink(projectRoot);
  } catch (_) {
    return null;
  }
}

function trackingOfSkillsLink(projectRoot, env) {
  try {
    return skillsAlias.gitTrackingOfSkillsLink(projectRoot, env);
  } catch (_) {
    return { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
  }
}

// Link kind plus git tracking, with no plugin-state gate. Status uses this
// because duplicate evidence already implies a loaded plugin.
function inspectClaudeSkillsAliasTracking({ projectRoot, env = process.env, root } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') return null;
  const link = classifySkillsLink(projectRoot);
  if (!link || link.kind !== 'alias') return null;
  const tracking = trackingOfSkillsLink(projectRoot, env);
  const tracked = tracking.state === 'tracked';
  const result = { link, tracking, tracked };
  if (root) result.remediation = claudeSkillsDirectoryAliasRemediation({ projectRoot, root, tracked });
  return result;
}

function inspectClaudeSkillsDirectoryAlias({ projectRoot, env = process.env, root } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') return null;
  const link = classifySkillsLink(projectRoot);
  if (!link || link.kind !== 'alias') return null;
  let plugin;
  try {
    plugin = claudePluginEnablement(projectRoot, env);
  } catch (_) {
    plugin = { state: 'unknown', reason: 'PLUGIN_STATE_UNAVAILABLE' };
  }
  if (plugin.state === 'unknown') {
    return {
      code: 'CLAUDE_PLUGIN_STATE_UNKNOWN',
      message: `.claude/skills is a directory symlink to .agents/skills, but Claude plugin state could not be read (${plugin.reason}). The symlink was not changed.`,
      link,
      tracked: false,
      tracking: null,
      remediation: null,
    };
  }
  if (plugin.state !== 'enabled') return null;
  const tracking = trackingOfSkillsLink(projectRoot, env);
  const tracked = tracking.state === 'tracked';
  return {
    code: 'CLAUDE_SKILLS_DIRECTORY_ALIAS',
    message: `.claude/skills is a directory symlink to .agents/skills while ${CLAUDE_PLUGIN_ID} is enabled. Codex sync does not change that symlink. Preview the per-skill conversion, then apply it explicitly. A git-tracked symlink needs --replace-tracked-symlink. ${DIRECTORY_ALIAS_TRADEOFF}`,
    link,
    tracked,
    tracking,
    remediation: root ? claudeSkillsDirectoryAliasRemediation({ projectRoot, root, tracked }) : null,
  };
}

function noteSkillsAlias(reasonCodes, printErr, projectRoot, env, hooks) {
  const resolved = hooks && Object.prototype.hasOwnProperty.call(hooks, 'claudeSkillsDirectoryAlias')
    ? hooks.claudeSkillsDirectoryAlias
    : inspectClaudeSkillsDirectoryAlias({ projectRoot, env });
  if (!resolved) return null;
  reasonCodes.add(resolved.code);
  printErr(`${resolved.code}: ${resolved.message}`);
  return resolved;
}

function claudeSkillsDirectoryAliasRemediation({ projectRoot, root, tracked = false } = {}) {
  const script = path.join(root, 'scripts', 'claude-duplicate-remediation.js');
  const preview = ['node', script, '--project-root', projectRoot, '--preview', '--json'];
  const apply = ['node', script, '--project-root', projectRoot, '--apply', '--json'];
  if (tracked) apply.push('--replace-tracked-symlink');
  const command = (args) => args.map(planBoundary.shellWord).join(' ');
  const optIn = 'A git-tracked .claude/skills symlink is not replaced unless --replace-tracked-symlink is passed.';
  return [
    planBoundary.remediation('manual-inspection',
      `Preview converting the .claude/skills directory symlink into one symlink per retained skill. Preview does not write files. ${optIn} ${DIRECTORY_ALIAS_TRADEOFF}`,
      { command: command(preview) }),
    planBoundary.remediation('update',
      `Apply that conversion explicitly. Receipt-owned skills provided by the enabled dhpk@dhpk plugin are omitted; project-owned skills, other receipt-owned skills, and skill directories with unknown files are kept. ${optIn} ${DIRECTORY_ALIAS_TRADEOFF}`,
      { command: command(apply) }),
  ];
}

function recoverProjectSync(options, hooks) {
  return executeInstallerEnv(installerEnv({ ...options, recover: true }), hooks);
}

// Evidence that cannot be read names no uninstall: status reports that state.
function projectSyncInstalled(projectRoot, host) {
  try {
    return inspectProjectSyncReceipts({ projectRoot, host, hostDir: `.${host}`, sourceRoot: null }).installed;
  } catch (_) {
    return false;
  }
}

// The refusal of a retired action with the next steps for this project, or
// null. The entry points ask this; the runs above stay ungated.
function retiredProjectSync(surface, action, projectRoot) {
  const refusal = retiredRoute(surface, action);
  if (!refusal) return null;
  const installed = Boolean(projectRoot) && projectSyncInstalled(projectRoot, refusal.host);
  const remediation = retirementRemediation(surface, { projectRoot, installed });
  const blocker = planBoundary.blocker({ reasonCode: refusal.reasonCode, message: refusal.message, remediation });
  return { ...refusal, remediation, envelope: planBoundary.blockedEnvelope([blocker]) };
}

module.exports = {
  retiredProjectSync,
  planProjectSync,
  inspectProjectSyncPlan,
  refusalBlockers,
  applyProjectSync,
  recoverProjectSync,
  executeInstallerEnv,
  installerEnv,
  looksLikeProjectRoot,
  resolveInstallerAction,
  addCursorCacheDriftWarnings,
  inspectClaudeSkillsDirectoryAlias,
  inspectClaudeSkillsAliasTracking,
  noteSkillsAlias,
  claudeSkillsDirectoryAliasRemediation,
};
