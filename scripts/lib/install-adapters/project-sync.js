'use strict';

// In-process interface for Codex and Cursor project synchronization.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DELEGATED_ENV } = require('../install-history');
const fs = require('node:fs');
const { readBoundedJson } = require('../bounded-filesystem');
const { resolveApplicableClaudePluginRecords } = require('../host-registry-state');
const planBoundary = require('../plan-boundary-envelope');
const { inspectProjectionBlockers } = require('../shared-projection-bindings');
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

function hasHostPath(projectRoot, hostDir) {
  try {
    return Boolean(fs.lstatSync(path.join(projectRoot, hostDir), { throwIfNoEntry: false }));
  } catch (_) {
    return false;
  }
}

// Status uses the update plan without running a Host CLI or recording history.
function inspectProjectSyncPlan({ host, hostDir, surface, projectRoot, sourceRoot, profiles, env }) {
  const evidence = inspectProjectSyncReceipts({ projectRoot, host, hostDir, surface, profiles });
  const projectionBlockers = inspectProjectionBlockers({
    projectRoot,
    installerHosts: [hostDir],
    surface,
    copy: evidence.mode === 'copy',
  }).blockers;
  const blockers = [...projectionBlockers, ...evidence.blockers];
  const shouldPlan = blockers.length === 0 && (evidence.hasInstallEvidence || hasHostPath(projectRoot, hostDir));
  const { plan } = shouldPlan ? planProjectSync({
    host,
    pluginRoot: sourceRoot,
    projectRoot,
    mode: evidence.mode === 'copy' ? 'copy' : 'symlink',
    modeExplicit: Boolean(evidence.mode),
    update: true,
    skillIds: evidence.skillIds,
    baseEnv: { ...env, PATH: '' },
  }) : { plan: null };
  const collisions = Array.isArray(plan?.collisions) ? plan.collisions : [];
  const seenReasons = new Set();
  if (plan?.verdict === 'BLOCKED' && Array.isArray(plan.blockers)) {
    for (const blocker of plan.blockers) {
      // Each unowned path has its own adoption instruction.
      if (blocker.reasonCode === 'UNOWNED_COLLISION' || !seenReasons.has(blocker.reasonCode)) {
        blockers.push(blocker);
        seenReasons.add(blocker.reasonCode);
      }
    }
  }
  return {
    plan, collisions, blockers,
    project: {
      installed: evidence.hasInstallEvidence || blockers.length > 0,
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
const SETTINGS_LIMIT_BYTES = 4 * 1024 * 1024;

function insideDirectory(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function readJsonDocument(file, { follow = false } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { present: false, valid: true, unsafe: false, data: null, error: null };
    return { present: true, valid: false, unsafe: true, data: null, error: (error && error.code) || 'unreadable' };
  }
  if (!follow || !stat.isSymbolicLink()) return readBoundedJson(file);
  let target;
  try {
    target = fs.statSync(file);
  } catch (error) {
    return { present: true, valid: false, unsafe: true, data: null, error: (error && error.code) || 'unreadable' };
  }
  if (!target.isFile()) return { present: true, valid: false, unsafe: true, data: null, error: 'symlink target is not a regular file' };
  if (target.size > SETTINGS_LIMIT_BYTES) {
    return { present: true, valid: false, unsafe: false, data: null, error: `file exceeds ${SETTINGS_LIMIT_BYTES} bytes` };
  }
  try {
    return { present: true, valid: true, unsafe: false, data: JSON.parse(fs.readFileSync(file, 'utf8')), error: null };
  } catch (error) {
    return { present: true, valid: false, unsafe: false, data: null, error: error.message };
  }
}

function settingsLayer(file) {
  const parsed = readJsonDocument(file, { follow: true });
  if (!parsed.present) return { present: false, valid: true, enabledPlugins: {} };
  if (!parsed.valid || parsed.unsafe || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    return { present: true, valid: false, enabledPlugins: {} };
  }
  const enabled = parsed.data.enabledPlugins;
  if (enabled !== undefined && (!enabled || typeof enabled !== 'object' || Array.isArray(enabled))) {
    return { present: true, valid: false, enabledPlugins: {} };
  }
  return { present: true, valid: true, enabledPlugins: enabled || {} };
}

// Filesystem evidence only. Codex sync must not spawn `claude` to decide this.
function claudePluginEnablement(projectRoot, env = process.env) {
  const home = env && typeof env.HOME === 'string' ? env.HOME : '';
  if (!home) return { state: 'unknown', reason: 'HOME_UNSET' };
  const registryPath = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  const registry = readJsonDocument(registryPath);
  if (registry.present && (!registry.valid || registry.unsafe)) {
    return { state: 'unknown', reason: registry.error || 'INVALID_CLAUDE_REGISTRY' };
  }
  const layers = [
    settingsLayer(path.join(home, '.claude', 'settings.json')),
    settingsLayer(path.join(projectRoot, '.claude', 'settings.json')),
    settingsLayer(path.join(projectRoot, '.claude', 'settings.local.json')),
  ];
  if (layers.some((layer) => layer.present && layer.valid === false)) {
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

function classifyClaudeSkillsLink(projectRoot) {
  const linkPath = path.join(projectRoot, '.claude', 'skills');
  const agentsSkills = path.join(projectRoot, '.agents', 'skills');
  let stat;
  try {
    stat = fs.lstatSync(linkPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { kind: 'absent', path: linkPath };
    return { kind: 'unreadable', path: linkPath, reason: (error && error.code) || 'unreadable' };
  }
  if (!stat.isSymbolicLink()) return { kind: 'absent', path: linkPath };
  let readlink;
  try {
    readlink = fs.readlinkSync(linkPath);
  } catch (error) {
    return { kind: error && error.code === 'EACCES' ? 'unreadable' : 'broken', path: linkPath, reason: error && error.code };
  }
  let real;
  let agentsReal;
  try {
    real = fs.realpathSync(linkPath);
    agentsReal = fs.realpathSync(agentsSkills);
  } catch (error) {
    if (error && (error.code === 'EACCES' || error.code === 'EPERM')) {
      return { kind: 'unreadable', path: linkPath, reason: error.code };
    }
    return { kind: 'broken', path: linkPath, readlink, reason: error && error.code };
  }
  let projectReal;
  try {
    projectReal = fs.realpathSync(projectRoot);
  } catch (_) {
    projectReal = path.resolve(projectRoot);
  }
  if (!insideDirectory(projectReal, real) || !insideDirectory(projectReal, agentsReal)) {
    return { kind: 'outside', path: linkPath, readlink, real };
  }
  if (real === agentsReal) return { kind: 'alias', path: linkPath, readlink, real };
  return { kind: 'other', path: linkPath, readlink, real };
}

function gitTrackingOfSkillsLink(projectRoot, env = process.env) {
  // Git's "not a git repository" text is localized. Force the C locale so a
  // temp project outside any work tree is untracked, not GIT_TRACKING_UNKNOWN.
  const gitEnv = { ...env, LC_ALL: 'C', LANG: 'C', LC_MESSAGES: 'C' };
  const inside = spawnSync('git', ['-C', projectRoot, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', env: gitEnv });
  if (inside.error) return { state: 'unknown', reason: inside.error.code === 'ENOENT' ? 'GIT_UNAVAILABLE' : 'GIT_TRACKING_UNKNOWN' };
  if (inside.status !== 0) {
    const text = `${inside.stderr || ''}${inside.stdout || ''}`;
    if (/not a git repository/i.test(text)) return { state: 'untracked' };
    return { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
  }
  const listed = spawnSync('git', ['-C', projectRoot, 'ls-files', '--error-unmatch', '--', '.claude/skills'], { encoding: 'utf8', env: gitEnv });
  if (listed.error) return { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
  if (listed.status === 0) return { state: 'tracked' };
  if (listed.status === 1) return { state: 'untracked' };
  return { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
}

function inspectClaudeSkillsDirectoryAlias({ projectRoot, env = process.env } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') return null;
  let link;
  try {
    link = classifyClaudeSkillsLink(projectRoot);
  } catch (_) {
    return null;
  }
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
    };
  }
  if (plugin.state !== 'enabled') return null;
  let tracking;
  try {
    tracking = gitTrackingOfSkillsLink(projectRoot, env);
  } catch (_) {
    tracking = { state: 'unknown', reason: 'GIT_TRACKING_UNKNOWN' };
  }
  return {
    code: 'CLAUDE_SKILLS_DIRECTORY_ALIAS',
    message: `.claude/skills is a directory symlink to .agents/skills while ${CLAUDE_PLUGIN_ID} is enabled. Codex sync does not change that symlink. Preview the per-skill conversion, then apply it explicitly. A git-tracked symlink needs --replace-tracked-symlink. ${DIRECTORY_ALIAS_TRADEOFF}`,
    link,
    tracked: tracking.state === 'tracked',
    tracking,
  };
}

function noteSkillsAlias(reasonCodes, printErr, projectRoot, env) {
  const finding = inspectClaudeSkillsDirectoryAlias({ projectRoot, env });
  if (!finding) return null;
  reasonCodes.add(finding.code);
  printErr(`${finding.code}: ${finding.message}`);
  return finding;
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

module.exports = {
  planProjectSync,
  inspectProjectSyncPlan,
  applyProjectSync,
  recoverProjectSync,
  executeInstallerEnv,
  installerEnv,
  looksLikeProjectRoot,
  resolveInstallerAction,
  addCursorCacheDriftWarnings,
  DIRECTORY_ALIAS_TRADEOFF,
  classifyClaudeSkillsLink,
  gitTrackingOfSkillsLink,
  claudePluginEnablement,
  inspectClaudeSkillsDirectoryAlias,
  noteSkillsAlias,
  claudeSkillsDirectoryAliasRemediation,
};
